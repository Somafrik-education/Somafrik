const { applySystemActivePeriod } = require("../lib/academicPeriods");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { initializeVirginTenantSchema, readTenantIntegrity, TenantIntegrityNotReadyError } = require("./tenantIntegrityFinal");
const { hashSecret } = require("../services/credentialService");
const { requireSameTenantRow } = require("./tenantSeedGuard");
const {
  shouldWriteDemoSeedToPostgres,
  isStudentDemoAccount,
  resolveStudentDemoLoginIdentity,
} = require("../lib/demoSeedPolicy");
const {
  DEMO_DATABASE_IDENTITY_MISMATCH,
  insertOrReuseDemoSchool,
  openDemoSeedScope,
  recordSeedAccountProvenance,
  seedProvenanceScopeSql,
  upsertSeedUser,
} = require("./demoSeedProvenance");
const { resolveBootBootstrapApproval } = require("./demoBootApproval");
const { hashSeedUserSecrets } = require("../lib/superadminSeedSecret");
const { isPlatformScopePrincipal } = require("../lib/platformScopePrincipal");
const seedData = require("../data");
const { createTxAdapter } = require("./txAdapter");
const { SCHOOLS_WITH_COUNTRY_SQL, SUBSCRIPTIONS_WITH_SCHOOL_SQL } = require("./subscriptionAccessSql");
const { mapAssignment } = require("./teacherAssignmentsRepository");
const {
  sqlTeacherIdentityEquals,
  sqlTeacherIdentityEqualsAny,
  sqlTeacherPublicCodeEquals,
} = require("../lib/teacherCodeAllocation");
const { lockInt } = require("../services/idempotencyService");
const { getIdempotencyTx, runWithIdempotencyTx } = require("../lib/idempotencyTxContext");

const roleToDb = {
  "Super Administrateur Somafrik": "SUPER_ADMIN",
  "Super Administrateur OKAFRIK": "SUPER_ADMIN",
  "Admin Pays": "COUNTRY_ADMIN",
  "Admin School": "SCHOOL_ADMIN",
  Proviseur: "PROVISEUR",
  Directeur: "PRINCIPAL",
  "Préfet des études": "PREFET_ETUDES",
  Enseignant: "TEACHER",
  Secrétaire: "SECRETARY",
  Comptable: "ACCOUNTANT",
  Parent: "PARENT",
  "Élève / Étudiant": "STUDENT",
  Surveillant: "SUPERVISOR",
};

const roleFromDb = Object.fromEntries(
  Object.entries(roleToDb).map(([label, code]) => [code, label]),
);
roleFromDb.SUPER_ADMIN = "Super Administrateur Somafrik";
roleFromDb.SUPERVISOR = "Surveillant";

const CANONICAL_ROLE_KEYS = new Set([
  "SUPER_ADMIN",
  "COUNTRY_ADMIN",
  "SCHOOL_ADMIN",
  "PROVISEUR",
  "PRINCIPAL",
  "PREFET_ETUDES",
  "TEACHER",
  "SECRETARY",
  "ACCOUNTANT",
  "PARENT",
  "STUDENT",
  "SUPERVISOR",
]);

/**
 * Seul un rôle canonique est persisté dans users.role.
 * Un libellé démo sans correspondance reste NULL : pas de role_key inventé,
 * et le boot suivant ne tombe pas sur USER_ROLES_MIGRATION_AMBIGUOUS.
 */
// #1219 : résolution school_code → id limitée aux établissements marqués démo.
const DEMO_SCHOOLS_BY_CODE_SQL = `SELECT s.school_code, s.id
FROM schools s
JOIN demo_seed_schools dss ON dss.school_id = s.id`;

function canonicalPersistedRole(role) {
  const raw = String(role ?? "").trim();
  if (!raw) return null;
  if (roleToDb[raw]) return roleToDb[raw];
  const key = raw.toUpperCase().replace(/\s+/g, "_");
  return CANONICAL_ROLE_KEYS.has(key) ? key : null;
}

function normalizeUserLookup(value) {
  return String(value ?? "").trim();
}

function userMatchesLookup(account, lookups = []) {
  const keys = new Set(
    (Array.isArray(lookups) ? lookups : [lookups])
      .map((value) => String(value ?? "").trim().toLowerCase())
      .filter(Boolean),
  );
  if (!keys.size) {
    return false;
  }
  return [account?.id, account?.publicId, account?.identifier].some((value) =>
    keys.has(String(value ?? "").trim().toLowerCase()),
  );
}

function buildResetPasswordUser(account, secretHash, temporaryPassword) {
  const next = {
    ...account,
    passwordHash: secretHash,
    pinHash: secretHash,
    temporaryPassword,
    mustChangePassword: true,
    hasTemporaryPassword: true,
    history: [
      ...(Array.isArray(account.history) ? account.history : []),
      `Mot de passe temporaire régénéré le ${new Date().toLocaleDateString("fr-FR")}. Ancien mot de passe invalidé.`,
    ],
  };
  delete next.password;
  delete next.pin;
  return next;
}

/** Champs d'un corps d'évaluation qui désignent sa classe (MONO-FIX-A4). */
const EVALUATION_CLASS_FIELDS = Object.freeze(["className", "class_name", "classId", "class_id", "classCode", "class_code"]);

class PostgresRepository {
  constructor(databaseConfig) {
    const poolConfig =
      typeof databaseConfig === "string" ? { connectionString: databaseConfig } : databaseConfig;
    this.poolConfig = poolConfig;
    this.pool = new Pool(poolConfig);
    this.ready = false;
    this.tenantIntegrity = null;
    this.initPromise = null;
    this.cachedDataset = null;
  }

  async init() {
    if (this.tenantIntegrity?.ready === false) {
      throw new TenantIntegrityNotReadyError(this.tenantIntegrity);
    }
    if (this.ready) return;
    if (!this.initPromise) {
      this.initPromise = this.initializeCanonicalSchema().finally(() => { this.initPromise = null; });
    }
    return this.initPromise;
  }

  // Non-conformité mémorisée jusqu'au redémarrage (pas de réparation au runtime).
  async getTenantIntegrityReadiness() {
    if (this.tenantIntegrity?.ready === false) return this.tenantIntegrity;
    if (!this.ready) return { ready:false, code:"TENANT_INTEGRITY_NOT_READY", issues:[{state:"boot_incomplete"}] };
    try {
      const status = await readTenantIntegrity(this.pool);
      if (this.tenantIntegrity?.ready !== false) this.tenantIntegrity = status;
    } catch {
      this.tenantIntegrity = { ready:false, code:"TENANT_INTEGRITY_NOT_READY", issues:[{state:"catalog_unavailable"}] };
    }
    return this.tenantIntegrity;
  }

  assertTenantIntegrityNotBlocked() {
    if (this.tenantIntegrity?.ready === false) throw new TenantIntegrityNotReadyError(this.tenantIntegrity);
  }

  async initializeCanonicalSchema() {
    // Décision vierge et contraintes sous verrou AVANT le moindre DDL/seed.
    try {
      this.tenantIntegrity = await initializeVirginTenantSchema(this.pool);
    } catch (error) {
      if (error instanceof TenantIntegrityNotReadyError) this.tenantIntegrity = error.integrity;
      throw error;
    }
    this.assertTenantIntegrityNotBlocked();
    if (!this.tenantIntegrity.installed) {
      const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
      await this.query(schema);
    }
    await this.ensureStudentAccessCardsCanonicalSchema();
    await this.ensureStudentCardBatchesCanonicalSchema();
    await this.ensureIdempotencySchema();
    await this.ensureLoginLockoutsCanonicalSchema();
    this.attachLoginLockoutStore();
    await this.ensureSchoolsCanonicalColumns();
    await this.ensureAttendanceCanonicalUniqueness();
    await this.ensureAttendanceRollCallsSchema();
    await this.ensureNotesCanonicalPersistence();
    await this.ensureClassesDomainConstraints();
    await this.ensureClassHeadTeachersCanonicalSchema();
    await this.ensureTeachersDomainConstraints();
    await this.ensureTeacherAssignmentsActiveUniqueness();
    await this.ensureUsersLoginIdentityConstraints();
    await this.ensureFinanceCanonicalSchema();
    await this.ensureEnrollmentC18CanonicalSchema();
    await this.ensurePedagogyCanonicalSchema();
    await this.ensureSubjectHierarchyCanonicalSchema();
    await this.ensureTeacherCourseCanonicalReconcile();
    await this.ensurePlatformCanonicalSchema();
    await this.ensurePlatformRolePermissionsBootstrap();
    // Tables Clients PUIS inventaire fail-safe PUIS index parent-linking
    // (helper partagé avec les tests PG — jamais d'index dans CLIENTS_SCHEMA_SQL).
    await this.ensureClientsCanonicalSchema();
    await this.ensureUserRolesCanonicalSchema();
    await this.ensureResidualCanonicalSchema();
    await this.ensureEducationReferencePreflight();
    await this.ensureEducationReferenceConstraints();
    await this.ensureEducationReferenceCanonicalSchema();
    await this.ensureClassesStructuralOffering();
    await this.stripLegacyAcademicReferencePayloads();
    await this.ensureEstablishmentRolesPreflight();
    await this.ensureEstablishmentRolesConstraints();
    await this.ensureEstablishmentRolesCanonicalSchema();
    await this.stripLegacyUserRolesPayloads();
    await this.ensureEstablishmentRolesBootstrap();
    await this.ensureFunctionalRbacPreflight();
    await this.ensureFunctionalRbacCanonicalSchema();
    await this.ensureFunctionalRbacBootstrap();
    await this.ensureEvaluationTypesPreflight();
    await this.ensureEvaluationTypesConstraints();
    await this.ensureEvaluationTypesCanonicalSchema();
    await this.stripLegacyEvaluationTypesPayloads();
    await this.ensureEvaluationTypesBootstrap();
    await this.ensureAcademicRuleProfilesCanonicalSchema();
    await this.ensureReportCardSchemasCanonicalSchema();
    await this.ensureReportCardPublicationCanonicalSchema();
    await this.ensureReportCardConfigurationCanonicalSchema();
    await this.ensureReportCardSourceArtifactCanonicalSchema();
    await this.runSchoolSettingsCanonicalBoot();
    await this.ensureSchoolSetupGuidedSchema();
    await this.runDocumentsExamsCanonicalBoot();
    // PEDAGO-PROGRESSION-01 : après school_settings, school_courses et subjects ; aucune classe activée.
    await this.ensurePedagogicalProgressSchema();
    // SECURITY-TENANT-01 / #1219 (P0) : seed démo refusé par défaut. Il exige
    // SOMAFRIK_DEMO_SEED_AUTHORIZED=true et reste interdit en production ou avec
    // SOMAFRIK_SKIP_DEMO_SEED=true. Toutes ses écritures passent par une seule transaction,
    // sous verrou consultatif, bornées aux établissements et comptes dont il est la source.
    if (shouldWriteDemoSeedToPostgres()) {
      await this.runDemoSeedTransaction();
    }
    await this.ensurePlatformPersonalDataDeny();
    await this.ensureP1RgpdSchema();
    await this.ensureSupabaseDataApiLockdown();
    await this.ensureFunctionSearchPath();
    this.tenantIntegrity = await readTenantIntegrity(this.pool);
    this.assertTenantIntegrityNotBlocked();
    this.ready = true;
  }

  /**
   * D3.6b — Ordre : schéma déjà appliqué → dédup PG → UNIQUE → normalisation → contraintes.
   * J2A : plus aucun import evaluations/notes depuis backoffice_state au boot.
   * PostgreSQL canonique est la seule source de vérité runtime.
   */
  async ensureNotesCanonicalPersistence() {
    await this.ensureGradeCanonicalUniqueness();
    await this.normalizeLegacyGradeContractRows();
    await this.ensureGradeContractConstraints();
  }

  /**
   * Normalise les lignes legacy incohérentes avant application des CHECK.
   * Sans cette étape, ensureGradeContractConstraints doit échouer (fail-fast).
   */
  async normalizeLegacyGradeContractRows() {
    await this.query(
      `UPDATE grades
       SET version = 1
       WHERE version IS NULL OR version < 1`,
    );
    await this.query(
      `UPDATE grades
       SET grade_status = CASE
         WHEN score IS NOT NULL THEN 'graded'
         ELSE 'not_submitted'
       END
       WHERE grade_status IS NULL
          OR grade_status NOT IN ('graded', 'absent', 'excused', 'not_submitted', 'exempt')`,
    );
    await this.query(
      `UPDATE grades
       SET grade_status = 'not_submitted', score = NULL
       WHERE grade_status = 'graded' AND score IS NULL`,
    );
    await this.query(
      `UPDATE grades
       SET grade_status = 'graded'
       WHERE grade_status <> 'graded' AND score IS NOT NULL`,
    );
    await this.query(
      `UPDATE evaluations
       SET status = 'draft'
       WHERE status IS NULL
          OR status NOT IN ('draft', 'open', 'locked', 'published', 'archived')`,
    );
  }

  async ensureGradeContractConstraints() {
    // duplicate_object géré en SQL (idempotence). Toute autre erreur remonte et bloque init.
    const statements = [
      `DO $$ BEGIN
         ALTER TABLE evaluations
           ADD CONSTRAINT evaluations_status_check
           CHECK (status IN ('draft', 'open', 'locked', 'published', 'archived'));
       EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
      `DO $$ BEGIN
         ALTER TABLE grades
           ADD CONSTRAINT grades_version_positive CHECK (version >= 1);
       EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
      `DO $$ BEGIN
         ALTER TABLE grades
           ADD CONSTRAINT grades_status_check
           CHECK (grade_status IN ('graded', 'absent', 'excused', 'not_submitted', 'exempt'));
       EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
      `DO $$ BEGIN
         ALTER TABLE grades
           ADD CONSTRAINT grades_status_score_coherence
           CHECK (
             (grade_status = 'graded' AND score IS NOT NULL)
             OR (grade_status <> 'graded' AND score IS NULL)
           );
       EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    ];
    for (const sql of statements) {
      await this.query(sql);
    }
  }

  async ensureStudentAccessCardsCanonicalSchema() {
    const { STUDENT_ACCESS_CARDS_SCHEMA_SQL } = require("./studentAccessCardsSchema");
    await this.query(STUDENT_ACCESS_CARDS_SCHEMA_SQL);
    // CARTE-PR3-A1 : passages au portail, après les cartes (FK carte → élève → établissement).
    const { SCHOOL_ENTRY_EVENTS_SCHEMA_SQL } = require("./schoolEntryEventsSchema");
    await this.query(SCHOOL_ENTRY_EVENTS_SCHEMA_SQL);
  }

  /** BULLETIN-MODEL-01 — hiérarchie matière principale → sous-matières (additive). */
  async ensureSubjectHierarchyCanonicalSchema() {
    const { ensureSubjectHierarchySchema } = require("./subjectHierarchySchema");
    await ensureSubjectHierarchySchema(this);
  }

  async ensureStudentCardBatchesCanonicalSchema() {
    const { ensureStudentCardBatchesSchema } = require("./studentCardBatchesSchema");
    await ensureStudentCardBatchesSchema(this);
  }

  async ensureLoginLockoutsCanonicalSchema() {
    const { LOGIN_LOCKOUTS_SCHEMA_SQL } = require("./loginLockoutSchema");
    await this.query(LOGIN_LOCKOUTS_SCHEMA_SQL);
  }

  attachLoginLockoutStore() {
    const { attachPostgresLoginLockoutStore } = require("../lib/loginLockout");
    attachPostgresLoginLockoutStore(this);
  }

  async query(sql, params = []) {
    this.assertTenantIntegrityNotBlocked();
    const current = getIdempotencyTx();
    if (current?.tx) {
      return current.tx.query(sql, params);
    }
    return this.pool.query(sql, params);
  }

  /**
   * Proxy transactionnel : les méthodes du dépôt utilisent le client tx passé explicitement.
   * @param {ReturnType<typeof createTxAdapter>} tx
   */
  createTxScope(tx) {
    if (!tx || typeof tx.query !== "function") {
      return this;
    }
    const self = this;
    // Bind methods to the Proxy (receiver), not the raw repository: otherwise
    // internal this.query / this.one / this.all bypass tx and hit the pool.
    return new Proxy(self, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (sql, params) => tx.query(sql, params);
        }
        if (prop === "one") {
          return (sql, params) => tx.one(sql, params);
        }
        if (prop === "all") {
          return (sql, params) => tx.all(sql, params);
        }
        if (prop === "withTransaction") {
          return async (fn) => fn(tx);
        }
        if (prop === "withReadOnlyRepeatableRead") {
          return async (fn) => fn(receiver, tx);
        }
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === "function") {
          return value.bind(receiver);
        }
        return value;
      },
    });
  }

  async withTransaction(fn) {
    this.assertTenantIntegrityNotBlocked();
    const current = getIdempotencyTx();
    if (current?.tx) {
      return fn(current.tx);
    }
    const client = await this.pool.connect();
    const tx = createTxAdapter(client);
    try {
      await client.query("BEGIN");
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_rollbackError) {
        // conserve l'erreur métier d'origine
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Une seule transaction : claim/lock clé + mutation métier + audit + résultat idempotence.
   * Toute panne avant COMMIT rollback l'ensemble (y compris un paiement déjà INSERT).
   */
  async withIdempotencyTransaction(cacheId, fn) {
    await this.init();
    const client = await this.pool.connect();
    const tx = createTxAdapter(client);
    const lockKey = lockInt(cacheId);
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
      const result = await runWithIdempotencyTx({ tx, client }, fn);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_rollbackError) {
        // conserve l'erreur métier d'origine
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Snapshot lecture LOT 6 : une seule connexion, READ ONLY + REPEATABLE READ.
   * Toutes les lectures d'export doivent passer par le scoped repo (createTxScope).
   */
  async withReadOnlyRepeatableRead(fn) {
    const client = await this.pool.connect();
    const tx = createTxAdapter(client);
    try {
      await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
      const scoped = this.createTxScope(tx);
      const result = await fn(scoped, tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (_rollbackError) {
        // conserve l'erreur métier d'origine
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async ensureGradeCanonicalUniqueness() {
    const {
      COUNT_GRADE_DUPLICATE_GROUPS_SQL,
      DEDUP_GRADES_KEEP_LATEST_SQL,
      CREATE_GRADE_UNIQUE_INDEX_SQL,
      COUNT_GRADE_ANOMALIES_SQL,
    } = require("../lib/gradeUniqueness");

    const anomalies = await this.one(COUNT_GRADE_ANOMALIES_SQL);
    const anomalyCount = Number(anomalies?.anomaly_count ?? 0);
    if (anomalyCount > 0) {
      console.warn(
        `[D3.6b] Notes : ${anomalyCount} anomalie(s) sans evaluation_id résoluble — non fusionnées silencieusement`,
      );
    }

    const before = await this.one(COUNT_GRADE_DUPLICATE_GROUPS_SQL);
    const duplicateGroups = Number(before?.duplicate_groups ?? 0);
    if (duplicateGroups > 0) {
      console.warn(
        `[D3.6b] Notes : ${duplicateGroups} groupe(s) en doublon — conservation version/updated_at/created_at/id DESC`,
      );
      await this.query(DEDUP_GRADES_KEEP_LATEST_SQL);
    }

    const after = await this.one(COUNT_GRADE_DUPLICATE_GROUPS_SQL);
    if (Number(after?.duplicate_groups ?? 0) > 0) {
      throw new Error(
        "D3.6b : des doublons grades persistent après déduplication — index unique non créé.",
      );
    }

    await this.query(CREATE_GRADE_UNIQUE_INDEX_SQL);
  }

  /**
   * Tombstone J2A — plus de lecture/écriture depuis backoffice_state.
   * Les données historiques restent en table pour audit ; aucun backfill, aucune purge.
   */
  async migrateEvaluationsFromBackOffice() {
    const error = new Error(
      "LEGACY_BACKOFFICE_RUNTIME_MIGRATION_REMOVED: evaluations ne sont plus importées depuis backoffice_state. PostgreSQL canonique est la seule source.",
    );
    error.code = "LEGACY_BACKOFFICE_RUNTIME_MIGRATION_REMOVED";
    throw error;
  }

  /**
   * Tombstone J2A — plus de lecture/écriture depuis backoffice_state.
   * Les données historiques restent en table pour audit ; aucun backfill, aucune purge.
   */
  async migrateNotesFromBackOffice() {
    const error = new Error(
      "LEGACY_BACKOFFICE_RUNTIME_MIGRATION_REMOVED: notes ne sont plus importées depuis backoffice_state. PostgreSQL canonique est la seule source.",
    );
    error.code = "LEGACY_BACKOFFICE_RUNTIME_MIGRATION_REMOVED";
    throw error;
  }

  // PEDAGO-PROGRESSION-01 / PR 1 : schéma additif du module de progression pédagogique.
  async ensurePedagogicalProgressSchema() {
    const { PEDAGOGICAL_PROGRESS_SCHEMA_SQL } = require("./pedagogicalProgressSchema");
    // Après provisionnement opérateur, le runtime n'est plus propriétaire :
    // réappliquer le SQL (CREATE OR REPLACE / DROP TRIGGER) échouerait et
    // permettrait sinon de réécrire les protections. Superuser / propriétaire : apply.
    const gate = await this.query(`
      SELECT
        current_setting('is_superuser') = 'on' AS is_super,
        to_regclass('public.pedago_progress_events') IS NOT NULL AS events_exist,
        EXISTS (
          SELECT 1
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = 'pedago_progress_events'
             AND pg_get_userbyid(c.relowner) = current_user
        ) AS owns_events
    `);
    const row = gate.rows[0] || {};
    if (row.events_exist && !row.is_super && !row.owns_events) {
      return;
    }
    await this.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL);
  }

  // CARTE-PR3-B : journal des appels validés (après attendance, classes et teachers).
  async ensureAttendanceRollCallsSchema() {
    const { ATTENDANCE_ROLL_CALLS_SCHEMA_SQL } = require("./attendanceRollCallsSchema");
    await this.query(ATTENDANCE_ROLL_CALLS_SCHEMA_SQL);
  }

  /**
   * D3.5b — Pour bases legacy : compter → dédup déterministe → index unique.
   * L'index n'est PAS créé dans schema.sql (évite l'échec avant dédup).
   */
  async ensureAttendanceCanonicalUniqueness() {
    const {
      COUNT_ATTENDANCE_DUPLICATE_GROUPS_SQL,
      DEDUP_ATTENDANCE_KEEP_LATEST_SQL,
      CREATE_ATTENDANCE_UNIQUE_INDEX_SQL,
    } = require("../lib/attendanceUniqueness");

    const before = await this.one(COUNT_ATTENDANCE_DUPLICATE_GROUPS_SQL);
    const duplicateGroups = Number(before?.duplicate_groups ?? 0);
    if (duplicateGroups > 0) {
      console.warn(
        `[D3.5b] Présences : ${duplicateGroups} groupe(s) en doublon — conservation updated_at/created_at/id DESC`,
      );
      await this.query(DEDUP_ATTENDANCE_KEEP_LATEST_SQL);
    }

    const after = await this.one(COUNT_ATTENDANCE_DUPLICATE_GROUPS_SQL);
    if (Number(after?.duplicate_groups ?? 0) > 0) {
      throw new Error(
        "D3.5b : des doublons attendance persistent après déduplication — index unique non créé.",
      );
    }

    await this.query(CREATE_ATTENDANCE_UNIQUE_INDEX_SQL);
  }

  /**
   * Classes — unicité atomique (école + année + nom normalisé) + statut active|inactive.
   * Ordre : normaliser statuts → détecter doublons (fail-safe) → index unique → CHECK.
   * Interdit : suppression silencieuse des classes en doublon.
   */
  async ensureClassesDomainConstraints() {
    const {
      COUNT_CLASSES_NAME_DUPLICATE_GROUPS_SQL,
      LIST_CLASSES_NAME_DUPLICATE_GROUPS_SQL,
      CREATE_CLASSES_NAME_UNIQUE_INDEX_SQL,
      ENSURE_CLASSES_STATUS_CHECK_SQL,
      NORMALIZE_CLASSES_STATUS_SQL,
      formatClassesNameDuplicateDiagnostic,
    } = require("../lib/classesUniqueness");

    await this.query(NORMALIZE_CLASSES_STATUS_SQL);

    const before = await this.one(COUNT_CLASSES_NAME_DUPLICATE_GROUPS_SQL);
    const duplicateGroups = Number(before?.duplicate_groups ?? 0);
    if (duplicateGroups > 0) {
      const groups = await this.all(LIST_CLASSES_NAME_DUPLICATE_GROUPS_SQL);
      throw new Error(formatClassesNameDuplicateDiagnostic(groups, duplicateGroups));
    }

    await this.query(CREATE_CLASSES_NAME_UNIQUE_INDEX_SQL);
    await this.query(ENSURE_CLASSES_STATUS_CHECK_SQL);
  }

  async ensureClassHeadTeachersCanonicalSchema() {
    const { CLASS_HEAD_TEACHERS_SCHEMA_SQL } = require("../lib/classHeadTeachersManagement");
    await this.query(CLASS_HEAD_TEACHERS_SCHEMA_SQL);
  }

  /**
   * Colonnes structurelles classes (level_id / stream_id / group_code) + unicité d'offre.
   * Doit s'exécuter après education_levels / education_streams.
   */
  async ensureClassesStructuralOffering() {
    const {
      ADD_CLASSES_STRUCTURAL_COLUMNS_SQL,
      replaceClassesStructuralUniqueIndex,
    } = require("../lib/classesUniqueness");
    await this.query(ADD_CLASSES_STRUCTURAL_COLUMNS_SQL);
    await this.withTransaction((tx) => replaceClassesStructuralUniqueIndex(tx));
  }

  /**
   * Teachers — unicité atomique (school_id, user_id) pour fiche canonique liée.
   * Ordre : inventaire doublons read-only (fail-safe) → index unique partiel → re-vérification.
   * Interdit : suppression / fusion / choix automatique de canon.
   */
  async ensureFinanceCanonicalSchema() {
    const { FINANCE_SCHEMA_SQL } = require("./financeSchema");
    await this.query(FINANCE_SCHEMA_SQL);
  }

  async ensureEnrollmentC18CanonicalSchema() {
    const { ENROLLMENT_C18_SCHEMA_SQL } = require("./enrollmentC18Schema");
    await this.query(ENROLLMENT_C18_SCHEMA_SQL);
  }

  async ensurePedagogyCanonicalSchema() {
    const { PEDAGOGY_SCHEMA_SQL } = require("./pedagogySchema");
    await this.query(PEDAGOGY_SCHEMA_SQL);
    await this.ensurePlanningWeeklyPreflight();
  }

  /**
   * Réconciliation idempotente : teacher_code legacy ENS-#### + school_courses
   * manquants depuis teacher_assignments. Jamais de recréation d'enseignant/classe.
   */
  async ensureTeacherCourseCanonicalReconcile() {
    const { ensureTeacherCourseCanonicalReconcile } = require("../lib/teacherCourseCanonicalReconcile");
    this.teacherCourseCanonicalReconcile = await ensureTeacherCourseCanonicalReconcile(this, console);
    return this.teacherCourseCanonicalReconcile;
  }

  /**
   * Inventaire des lignes datées course_schedule_slots.
   * Aucun backfill vers course_schedule_weekly_slots.
   * STOP si SOMAFRIK_PLANNING_WEEKLY_BACKFILL est activé.
   */
  async ensurePlanningWeeklyPreflight() {
    const {
      inventoryPlanningWeeklyLegacy,
      assertPlanningWeeklyNoAutomaticBackfill,
      formatPlanningWeeklyPreflightLog,
    } = require("../lib/planningWeeklyMigrationPreflight");
    const report = await inventoryPlanningWeeklyLegacy(this);
    this.planningWeeklyPreflight = {
      skipped: report.skipped === true,
      legacyCount: report.legacyCount,
      summary: report.summary,
    };
    if (report.legacyCount > 0 || report.skipped) {
      console.info(formatPlanningWeeklyPreflightLog(report));
    }
    assertPlanningWeeklyNoAutomaticBackfill(report);
    return report;
  }

  async ensurePlatformCanonicalSchema() {
    const { PLATFORM_SCHEMA_SQL, assertPlatformSchemaPreflight } = require("./platformSchema");
    await assertPlatformSchemaPreflight(this);
    await this.query(PLATFORM_SCHEMA_SQL);
  }

  async ensurePlatformRolePermissionsBootstrap() {
    const seedData = require("../data");
    const platformRoles = [
      "Super Administrateur Somafrik",
      "Super Administrateur OKAFRIK",
      "Admin Pays",
      "Admin School",
    ];
    for (const roleName of platformRoles) {
      const existing = await this.one(`SELECT role_name FROM role_permissions WHERE role_name = $1`, [roleName]);
      if (existing) continue;
      await this.query(
        `INSERT INTO role_permissions (role_name, permissions, updated_at)
         VALUES ($1, $2::jsonb, NOW())`,
        [roleName, JSON.stringify(seedData.rolePermissions?.[roleName] ?? [])],
      );
    }
  }

  async ensureClientsCanonicalSchema() {
    const { ensureClientsCanonicalBootstrap } = require("./clientsCanonicalBootstrap");
    await ensureClientsCanonicalBootstrap(
      {
        query: (sql, params) => this.query(sql, params),
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
      },
      console,
    );
  }

  async ensureUserRolesCanonicalSchema() {
    const {
      USER_ROLES_PRELOCK_SCHEMA_SQL,
      STUDENT_ROLE_LOCK_TRIGGER_SQL,
      USER_ROLES_MIGRATION_AMBIGUOUS,
      NORMALIZE_ROLE_CODE_FUNCTION_SQL,
      USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL,
      inventoryUnknownUsersRoleSql,
      inventoryUnknownSecondaryRolesSql,
      backfillFromUsersRoleSql,
      backfillFromSecondaryRolesSql,
      ARCHIVED_NATIVE_ROLE_KEYS_SQL,
    } = require("./userRolesSchema");
    await this.query(NORMALIZE_ROLE_CODE_FUNCTION_SQL);
    // Boot : cette étape précède ensureEstablishmentRolesCanonicalSchema.
    // Si la table n'existe pas encore (base neuve), seul le référentiel statique
    // est reconnu ; un rôle dynamique reste fail-closed. Base existante : le
    // catalogue actif scope=school résout un role_code unique uniquement si
    // users.school_id IS NOT NULL (jamais de rôle établissement en scope plateforme).
    const catalogRel = await this.all(`SELECT to_regclass('public.establishment_roles') AS ref`);
    const catalogAvailable = Boolean(catalogRel[0]?.ref);
    const unknownRoles = await this.all(inventoryUnknownUsersRoleSql(catalogAvailable));
    const profilePayloadColumns = await this.all(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'users'
         AND column_name = 'profile_payload'`,
    );
    const hasProfilePayload = profilePayloadColumns.length > 0;
    const unknownSecondary = hasProfilePayload
      ? await this.all(inventoryUnknownSecondaryRolesSql(catalogAvailable))
      : [];
    if (unknownRoles.length || unknownSecondary.length) {
      const error = new Error(
        "USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.",
      );
      error.code = USER_ROLES_MIGRATION_AMBIGUOUS;
      error.details = { unknownRoles, unknownSecondary };
      throw error;
    }
    // 20260908 DROP le trigger ; le backfill tourne ensuite ; 20260909 le repose.
    // Sinon un INSERT staff héritée sur un élève lié abort le boot (STUDENT_ROLE_LOCKED)
    // avant ON CONFLICT DO NOTHING. Aucune suppression des lignes anomaliques existantes.
    await this.query(USER_ROLES_PRELOCK_SCHEMA_SQL);
    // RBAC-PROFILS-01 / S3 (S3-FIX-03) : rôles natifs archivés, lus une fois ; jamais recréés.
    const archivedNativeRoleKeys = catalogAvailable
      ? (await this.all(ARCHIVED_NATIVE_ROLE_KEYS_SQL)).map((row) => row.role_key)
      : [];
    await this.query(backfillFromUsersRoleSql(catalogAvailable, { archivedNativeRoleKeys }));
    if (hasProfilePayload) {
      await this.query(backfillFromSecondaryRolesSql(catalogAvailable, { archivedNativeRoleKeys }));
    }
    await this.query(STUDENT_ROLE_LOCK_TRIGGER_SQL);
    // RBAC-PROFILS-01 / S3 : fonction de normalisation et table présentes à ce stade.
    await this.query(USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL);
  }

  /**
   * Complète user_roles après le seed démo PostgreSQL.
   * Écrit le rôle canonique de chaque compte dont users.role est déterministe,
   * sur users.school_id. Idempotent. Aucun repli JWT.
   * Un libellé non résolu ne reçoit pas de ligne : s'il empêche un rôle
   * déterministe d'être écrit, le boot échoue explicitement.
   */
  /**
   * #1219 : seed démo atomique. Un échec (collision de user_code, établissement non démo…)
   * annule l'ensemble : aucune écriture partielle, aucun compte existant modifié.
   */
  async runDemoSeedTransaction() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let scope;
      try {
        // #1219 (arbitrage CTO, option 2) : aucune qualification automatique d'une base non
        // marquée. Approbation indépendante résolue en lecture seule, avant tout DDL.
        const boot = await resolveBootBootstrapApproval(client, { poolConfig: this.poolConfig });
        scope = await openDemoSeedScope(client, { mode: "seed", approval: boot.approval, source: "boot" });
        if (scope.status === "unqualified" && scope.reason === "bootstrap_not_approved" && boot.reason) {
          scope = { ...scope, reason: boot.reason };
        }
      } catch (error) {
        if (error?.code !== DEMO_DATABASE_IDENTITY_MISMATCH) throw error;
        // #1219 : marqueur d'une autre base (copie, restauration, base homonyme recréée) :
        // refus, aucune écriture, aucune GUC ; le démarrage continue sans seed.
        await client.query("ROLLBACK");
        console.warn(`[demo-seed] #1219 : seed démo refusé — ${DEMO_DATABASE_IDENTITY_MISMATCH} (aucune écriture).`);
        return;
      }
      if (scope.status === "unqualified") {
        // #1219 : base sans marqueur de propriété démo — non vierge (préprod, prod, base réelle
        // ou base de dev antérieure) ou vierge sans approbation indépendante du bootstrap :
        // aucun DDL, aucune écriture ; le démarrage continue.
        await client.query("ROLLBACK");
        console.warn(
          `[demo-seed] #1219 : seed démo ignoré — base sans marqueur de propriété démo (${scope.reason}, aucune écriture).`,
        );
        return;
      }
      await runWithIdempotencyTx({ tx: createTxAdapter(client) }, async () => {
        await this.seedIfEmpty(client);
        await this.ensurePlatformReferenceData();
        await this.ensureStudentUsers();
        await this.ensureDemoWebAccounts();
        await this.ensureV2Data();
        // Après les INSERT users du seed : le passage canonique du début de init()
        // a tourné sur une table encore vide. Sans cette écriture, Finance live
        // fail-closed en 403. Pas de fallback JWT, pas d'écriture à la requête.
        await this.ensureSeededUserRoles();
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    this.cachedDataset = null;
  }

  async ensureSeededUserRoles() {
    const {
      seedDeterministicUserRolesSql,
      missingMappedUserRolesSql,
      inventoryUnknownUsersRoleSql,
      inventoryUnknownSecondaryRolesSql,
      ARCHIVED_NATIVE_ROLE_KEYS_SQL,
    } = require("./userRolesSchema");
    // #1219 : user_roles n'est écrit que pour les comptes créés par le seed (provenance).
    // Sans table de provenance, aucun compte n'est un compte du seed : rien à écrire.
    const provenanceRel = await this.all(`SELECT to_regclass('public.seed_account_provenance') AS ref`);
    if (!provenanceRel[0]?.ref) return;
    const catalogRel = await this.all(`SELECT to_regclass('public.establishment_roles') AS ref`);
    const catalogAvailable = Boolean(catalogRel[0]?.ref);
    // RBAC-PROFILS-01 / S3 (S3-FIX-03) : périmètre #1219 inchangé ; rôles natifs archivés exclus.
    const archivedNativeRoleKeys = catalogAvailable
      ? (await this.all(ARCHIVED_NATIVE_ROLE_KEYS_SQL)).map((row) => row.role_key)
      : [];
    const scope = { scopeSql: seedProvenanceScopeSql("u"), archivedNativeRoleKeys };
    await this.query(seedDeterministicUserRolesSql(catalogAvailable, scope));
    const missing = await this.all(missingMappedUserRolesSql(catalogAvailable, scope));
    const unknownRoles = await this.all(inventoryUnknownUsersRoleSql(catalogAvailable));
    const profilePayloadColumns = await this.all(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'users'
         AND column_name = 'profile_payload'`,
    );
    const unknownSecondary = profilePayloadColumns.length
      ? await this.all(inventoryUnknownSecondaryRolesSql(catalogAvailable))
      : [];
    if (missing.length || unknownRoles.length || unknownSecondary.length) {
      const error = new Error(
        "SEED_USER_ROLES_INCONSISTENT: le seed PostgreSQL n'a pas produit les user_roles canoniques.",
      );
      error.code = "SEED_USER_ROLES_INCONSISTENT";
      error.details = { missing, unknownRoles, unknownSecondary };
      throw error;
    }
  }

  async ensureResidualCanonicalSchema() {
    const { RESIDUAL_STATE_SCHEMA_SQL } = require("./residualStateSchema");
    await this.query(RESIDUAL_STATE_SCHEMA_SQL);
  }

  async ensureEducationReferencePreflight() {
    const { assertEducationReferenceSchemaPreflight } = require("./educationReferenceSchema");
    await assertEducationReferenceSchemaPreflight(this);
  }

  async ensureEducationReferenceCanonicalSchema() {
    const { EDUCATION_REFERENCE_SCHEMA_SQL } = require("./educationReferenceSchema");
    await this.query(EDUCATION_REFERENCE_SCHEMA_SQL);
  }

  async stripLegacyAcademicReferencePayloads() {
    const { stripLegacyAcademicReferencePayloads } = require("../lib/educationReferenceService");
    await stripLegacyAcademicReferencePayloads(this);
  }

  async ensureEducationReferenceConstraints() {
    const { ensureEducationReferenceConstraints } = require("../lib/educationReferenceService");
    await ensureEducationReferenceConstraints(this, console);
  }

  getEducationReferenceStore() {
    if (!this._educationReferenceStore) {
      const { createEducationReferencePgStore } = require("./educationReferencePgStore");
      this._educationReferenceStore = createEducationReferencePgStore(this);
    }
    return this._educationReferenceStore;
  }

  getSchoolEducationActiveLists(schoolCode) {
    return this.getEducationReferenceStore().getSchoolActiveLists(schoolCode);
  }

  listEducationLevelsByCountry(countryCode, options) {
    return this.getEducationReferenceStore().listLevelsByCountry(countryCode, options);
  }

  listEducationStreamsByCountry(countryCode, options) {
    return this.getEducationReferenceStore().listStreamsByCountry(countryCode, options);
  }

  listEducationClassGroupsByCountry(countryCode, options) {
    return this.getEducationReferenceStore().listGroupsByCountry(countryCode, options);
  }

  getEducationSchoolCatalog(schoolCode) {
    return this.getEducationReferenceStore().getSchoolCatalog(schoolCode);
  }

  createEducationLevel(payload, principal, auditMeta) {
    const { createLevel } = require("../lib/educationReferenceService");
    return createLevel(this, payload, principal, auditMeta);
  }

  updateEducationLevel(levelId, patch, principal, auditMeta) {
    const { updateLevel } = require("../lib/educationReferenceService");
    return updateLevel(this, levelId, patch, principal, auditMeta);
  }

  archiveEducationLevel(levelId, principal, auditMeta) {
    const { archiveLevel } = require("../lib/educationReferenceService");
    return archiveLevel(this, levelId, principal, auditMeta);
  }

  createEducationStream(payload, principal, auditMeta) {
    const { createStream } = require("../lib/educationReferenceService");
    return createStream(this, payload, principal, auditMeta);
  }

  updateEducationStream(streamId, patch, principal, auditMeta) {
    const { updateStream } = require("../lib/educationReferenceService");
    return updateStream(this, streamId, patch, principal, auditMeta);
  }

  archiveEducationStream(streamId, principal, auditMeta) {
    const { archiveStream } = require("../lib/educationReferenceService");
    return archiveStream(this, streamId, principal, auditMeta);
  }

  createEducationClassGroup(payload, principal, auditMeta) {
    const { createGroup } = require("../lib/educationReferenceService");
    return createGroup(this, payload, principal, auditMeta);
  }

  updateEducationClassGroup(groupId, patch, principal, auditMeta) {
    const { updateGroup } = require("../lib/educationReferenceService");
    return updateGroup(this, groupId, patch, principal, auditMeta);
  }

  archiveEducationClassGroup(groupId, principal, auditMeta) {
    const { archiveGroup } = require("../lib/educationReferenceService");
    return archiveGroup(this, groupId, principal, auditMeta);
  }

  saveSchoolEducationActivation(schoolCode, activation, principal, auditMeta) {
    const { saveSchoolActivation } = require("../lib/educationReferenceService");
    return saveSchoolActivation(this, schoolCode, activation, principal, auditMeta);
  }

  updateCountryPedagogicalLabels(payload, principal, auditMeta) {
    const { updateCountryPedagogicalLabels } = require("../lib/educationReferenceService");
    return updateCountryPedagogicalLabels(this, payload, principal, auditMeta);
  }

  async ensureEstablishmentRolesPreflight() {
    const { assertEstablishmentRolesSchemaPreflight } = require("./establishmentRolesSchema");
    await assertEstablishmentRolesSchemaPreflight(this);
  }

  async ensureEstablishmentRolesCanonicalSchema() {
    const { ESTABLISHMENT_ROLES_SCHEMA_SQL } = require("./establishmentRolesSchema");
    await this.query(ESTABLISHMENT_ROLES_SCHEMA_SQL);
  }

  async stripLegacyUserRolesPayloads() {
    const { stripLegacyUserRolesPayloads } = require("../lib/establishmentRolesService");
    await stripLegacyUserRolesPayloads(this);
  }

  async ensureEstablishmentRolesConstraints() {
    const { ensureEstablishmentRolesConstraints } = require("../lib/establishmentRolesService");
    await ensureEstablishmentRolesConstraints(this, console);
  }

  async ensureEstablishmentRolesBootstrap() {
    const { ensureEstablishmentRolesBootstrap } = require("../lib/establishmentRolesService");
    await ensureEstablishmentRolesBootstrap(this);
  }

  async ensureFunctionalRbacPreflight() {
    const { assertFunctionalRbacSchemaPreflight } = require("./functionalRbacSchema");
    await assertFunctionalRbacSchemaPreflight(this);
  }

  async ensureFunctionalRbacCanonicalSchema() {
    const { FUNCTIONAL_RBAC_SCHEMA_SQL } = require("./functionalRbacSchema");
    await this.query(FUNCTIONAL_RBAC_SCHEMA_SQL);
  }

  async ensureFunctionalRbacBootstrap() {
    const { ensureFunctionalRbacBootstrap } = require("../lib/functionalRbacService");
    await ensureFunctionalRbacBootstrap(this);
  }

  async ensurePlatformPersonalDataDeny() {
    const { applyPlatformPersonalDataDeny } = require("./platformPersonalDataDeny");
    await applyPlatformPersonalDataDeny(this);
  }

  async ensureP1RgpdSchema() {
    const { applyP1RgpdSchema } = require("./p1RgpdSchema");
    await applyP1RgpdSchema(this);
  }

  async ensureSupabaseDataApiLockdown() {
    const { applySupabaseDataApiLockdown } = require("./supabaseDataApiLockdown");
    await applySupabaseDataApiLockdown(this);
  }

  async ensureFunctionSearchPath() {
    const { applyFunctionSearchPath } = require("./functionSearchPath");
    await applyFunctionSearchPath(this);
  }

  getFunctionalRbacStore() {
    const { createFunctionalRbacPgStore } = require("./functionalRbacPgStore");
    return createFunctionalRbacPgStore(this);
  }

  resolveEffectivePermissions(principal) {
    const { resolveEffectivePermissionsForPrincipal } = require("../lib/functionalRbacService");
    return resolveEffectivePermissionsForPrincipal(this, principal);
  }

  listRbacCatalog(principal) {
    const { listRbacCatalog } = require("../lib/functionalRbacService");
    return listRbacCatalog(this, principal);
  }

  getConfiguredRolePermissions(query, principal) {
    const { getConfiguredPermissions } = require("../lib/functionalRbacService");
    return getConfiguredPermissions(this, query, principal);
  }

  getEffectiveRolePermissions(query, principal) {
    const { getEffectivePermissionsConfigured } = require("../lib/functionalRbacService");
    return getEffectivePermissionsConfigured(this, query, principal);
  }

  patchConfiguredRolePermissions(payload, principal, auditMeta) {
    const { patchConfiguredPermissions } = require("../lib/functionalRbacService");
    return patchConfiguredPermissions(this, payload, principal, auditMeta);
  }

  getEstablishmentRolesStore() {
    if (!this._establishmentRolesStore) {
      const { createEstablishmentRolesPgStore } = require("./establishmentRolesPgStore");
      this._establishmentRolesStore = createEstablishmentRolesPgStore(this);
    }
    return this._establishmentRolesStore;
  }

  listEstablishmentRoles(options) {
    return this.getEstablishmentRolesStore().listRoles(options);
  }

  createEstablishmentRole(payload, principal, auditMeta) {
    const { createRole } = require("../lib/establishmentRolesService");
    return createRole(this, payload, principal, auditMeta);
  }

  updateEstablishmentRole(roleId, patch, principal, auditMeta) {
    const { updateRole } = require("../lib/establishmentRolesService");
    return updateRole(this, roleId, patch, principal, auditMeta);
  }

  updateEstablishmentRoleDisplayLabel(roleId, patch, principal, auditMeta) {
    const { updateRoleDisplayLabel } = require("../lib/establishmentRolesService");
    return updateRoleDisplayLabel(this, roleId, patch, principal, auditMeta);
  }

  resetEstablishmentRoleDisplayLabel(roleId, principal, auditMeta) {
    const { resetRoleDisplayLabel } = require("../lib/establishmentRolesService");
    return resetRoleDisplayLabel(this, roleId, principal, auditMeta);
  }

  listEstablishmentRoleDisplayLabels(principal) {
    const { listRoleDisplayLabels } = require("../lib/establishmentRolesService");
    return listRoleDisplayLabels(this, principal);
  }

  archiveEstablishmentRole(roleId, principal, auditMeta) {
    const { archiveRole } = require("../lib/establishmentRolesService");
    return archiveRole(this, roleId, principal, auditMeta);
  }

  assertEstablishmentRoleAssignable(roleLabel, principal) {
    const { assertEstablishmentRoleAssignable } = require("../lib/establishmentRolesService");
    return assertEstablishmentRoleAssignable(this, roleLabel, principal);
  }

  async ensureEvaluationTypesPreflight() {
    const { assertEvaluationTypesSchemaPreflight } = require("./evaluationTypesSchema");
    await assertEvaluationTypesSchemaPreflight(this);
  }

  async ensureEvaluationTypesCanonicalSchema() {
    const { EVALUATION_TYPES_SCHEMA_SQL } = require("./evaluationTypesSchema");
    await this.query(EVALUATION_TYPES_SCHEMA_SQL);
  }

  async stripLegacyEvaluationTypesPayloads() {
    const { stripLegacyEvaluationTypesPayloads } = require("../lib/evaluationTypesService");
    await stripLegacyEvaluationTypesPayloads(this);
  }

  async ensureEvaluationTypesConstraints() {
    const { ensureEvaluationTypesConstraints } = require("../lib/evaluationTypesService");
    await ensureEvaluationTypesConstraints(this, console);
  }

  async ensureEvaluationTypesBootstrap() {
    const { ensureEvaluationTypesBootstrap } = require("../lib/evaluationTypesService");
    await ensureEvaluationTypesBootstrap(this);
  }

  async ensureAcademicRuleProfilesCanonicalSchema() {
    const { ACADEMIC_RULE_PROFILE_SCHEMA_SQL } = require("./academicRuleProfileSchema");
    await this.query(ACADEMIC_RULE_PROFILE_SCHEMA_SQL);
  }

  async ensureReportCardSchemasCanonicalSchema() {
    const { REPORT_CARD_SCHEMA_SQL } = require("./reportCardSchemaSql");
    await this.query(REPORT_CARD_SCHEMA_SQL);
  }

  async ensureReportCardPublicationCanonicalSchema() {
    const { REPORT_CARD_PUBLICATION_SQL } = require("./reportCardPublicationSql");
    await this.query(REPORT_CARD_PUBLICATION_SQL);
  }

  async ensureReportCardConfigurationCanonicalSchema() {
    const { REPORT_CARD_CONFIGURATION_SQL } = require("./reportCardConfigurationSql");
    await this.query(REPORT_CARD_CONFIGURATION_SQL);
  }

  async ensureReportCardSourceArtifactCanonicalSchema() {
    const { REPORT_CARD_SOURCE_ARTIFACT_SQL } = require("./reportCardSourceArtifactSql");
    await this.query(REPORT_CARD_SOURCE_ARTIFACT_SQL);
  }

  getEvaluationTypesStore() {
    const { createEvaluationTypesPgStore } = require("./evaluationTypesPgStore");
    return createEvaluationTypesPgStore(this);
  }

  async runSchoolSettingsCanonicalBoot() {
    const { runSchoolSettingsCanonicalBoot } = require("../lib/schoolSettingsService");
    return runSchoolSettingsCanonicalBoot(this, console);
  }

  async ensureSchoolSetupGuidedSchema() {
    const { ensureSchoolSetupGuidedSchema } = require("./schoolSetupGuidedSchema");
    return ensureSchoolSetupGuidedSchema(this);
  }

  async ensureSchoolSettingsPreflight() {
    const { assertSchoolSettingsSchemaPreflight } = require("./schoolSettingsSchema");
    await assertSchoolSettingsSchemaPreflight(this);
  }

  async ensureSchoolSettingsCanonicalSchema() {
    const { SCHOOL_SETTINGS_SCHEMA_SQL } = require("./schoolSettingsSchema");
    await this.query(SCHOOL_SETTINGS_SCHEMA_SQL);
  }

  async stripLegacySchoolSettingsPayloads() {
    const { stripLegacySchoolSettingsPayloads } = require("../lib/schoolSettingsService");
    await stripLegacySchoolSettingsPayloads(this);
  }

  async ensureSchoolSettingsConstraints() {
    const { ensureSchoolSettingsConstraints } = require("../lib/schoolSettingsService");
    return ensureSchoolSettingsConstraints(this, console);
  }

  async ensureSchoolSettingsBootstrap(captured) {
    const { ensureSchoolSettingsBootstrap } = require("../lib/schoolSettingsService");
    await ensureSchoolSettingsBootstrap(this, captured);
  }

  async verifySchoolSettingsMaterialized(captured) {
    const { verifySchoolSettingsMaterialized } = require("../lib/schoolSettingsService");
    await verifySchoolSettingsMaterialized(this, captured);
  }

  getSchoolSettingsStore() {
    const { createSchoolSettingsPgStore } = require("./schoolSettingsPgStore");
    return createSchoolSettingsPgStore(this);
  }

  getStudentAccessCardsStore() {
    const { createStudentAccessCardsPgStore } = require("./studentAccessCardsPgStore");
    return createStudentAccessCardsPgStore(this);
  }

  getSchoolSettings(principal, schoolCode) {
    const { getSchoolSettings } = require("../lib/schoolSettingsService");
    return getSchoolSettings(this, principal, schoolCode);
  }

  patchSchoolSettings(payload, principal, auditMeta, schoolCode) {
    const { patchSchoolSettings } = require("../lib/schoolSettingsService");
    return patchSchoolSettings(this, payload, principal, auditMeta, schoolCode);
  }

  replaceAcademicPeriods(payload, principal, auditMeta, schoolCode) {
    const { replaceAcademicPeriods } = require("../lib/schoolSettingsService");
    return replaceAcademicPeriods(this, payload, principal, auditMeta, schoolCode);
  }

  async runDocumentsExamsCanonicalBoot() {
    const { runDocumentsExamsCanonicalBoot } = require("../lib/documentsExamsService");
    return runDocumentsExamsCanonicalBoot(this, console);
  }

  getDocumentsExamsStore() {
    const { createDocumentsExamsPgStore } = require("./documentsExamsPgStore");
    return createDocumentsExamsPgStore(this);
  }

  async listDocumentsExamsProjection() {
    const schools = await this.all(`SELECT id, school_code FROM schools`);
    const exams = [];
    const bulletins = [];
    const documents = [];
    const store = this.getDocumentsExamsStore();
    for (const school of schools) {
      exams.push(...(await store.listExams(school.id)));
      bulletins.push(...(await store.listReportCards(school.id)));
      documents.push(...(await store.listSchoolDocuments(school.id)));
    }
    return { exams, bulletins, documents };
  }

  listExams(principal, schoolCode) {
    const { listExams } = require("../lib/documentsExamsService");
    return listExams(this, principal, schoolCode);
  }

  getExam(examId, principal, schoolCode) {
    const { getExam } = require("../lib/documentsExamsService");
    return getExam(this, principal, examId, schoolCode);
  }

  createExam(payload, principal, auditMeta, schoolCode) {
    const { createExam } = require("../lib/documentsExamsService");
    return createExam(this, payload, principal, auditMeta, schoolCode);
  }

  patchExam(examId, payload, principal, auditMeta, schoolCode) {
    const { patchExam } = require("../lib/documentsExamsService");
    return patchExam(this, examId, payload, principal, auditMeta, schoolCode);
  }

  validateExam(examId, principal, auditMeta, schoolCode) {
    const { validateExam } = require("../lib/documentsExamsService");
    return validateExam(this, examId, principal, auditMeta, schoolCode);
  }

  cancelExam(examId, principal, auditMeta, schoolCode) {
    const { cancelExam } = require("../lib/documentsExamsService");
    return cancelExam(this, examId, principal, auditMeta, schoolCode);
  }

  archiveExam(examId, principal, auditMeta, schoolCode) {
    const { archiveExam } = require("../lib/documentsExamsService");
    return archiveExam(this, examId, principal, auditMeta, schoolCode);
  }

  listReportCards(principal, schoolCode) {
    const { listReportCards } = require("../lib/documentsExamsService");
    return listReportCards(this, principal, schoolCode);
  }

  generateReportCard(payload, principal, auditMeta, schoolCode) {
    const { generateReportCard } = require("../lib/documentsExamsService");
    return generateReportCard(this, payload, principal, auditMeta, schoolCode);
  }

  publishReportCard(cardId, principal, auditMeta, schoolCode) {
    const { publishReportCard } = require("../lib/documentsExamsService");
    return publishReportCard(this, cardId, principal, auditMeta, schoolCode);
  }

  archiveReportCard(cardId, principal, auditMeta, schoolCode) {
    const { archiveReportCard } = require("../lib/documentsExamsService");
    return archiveReportCard(this, cardId, principal, auditMeta, schoolCode);
  }

  listReportCardTemplates(principal, schoolCode) {
    const { listTemplates } = require("../lib/documentsExamsService");
    return listTemplates(this, principal, schoolCode);
  }

  upsertReportCardTemplate(payload, principal, auditMeta, schoolCode) {
    const { upsertTemplate } = require("../lib/documentsExamsService");
    return upsertTemplate(this, payload, principal, auditMeta, schoolCode);
  }

  archiveReportCardTemplate(templateId, principal, auditMeta, schoolCode) {
    const { archiveTemplate } = require("../lib/documentsExamsService");
    return archiveTemplate(this, templateId, principal, auditMeta, schoolCode);
  }

  listSchoolDocuments(principal, schoolCode) {
    const { listSchoolDocuments } = require("../lib/documentsExamsService");
    return listSchoolDocuments(this, principal, schoolCode);
  }

  createSchoolDocument(payload, principal, auditMeta, schoolCode) {
    const { createSchoolDocument } = require("../lib/documentsExamsService");
    return createSchoolDocument(this, payload, principal, auditMeta, schoolCode);
  }

  patchSchoolDocument(documentId, payload, principal, auditMeta, schoolCode) {
    const { patchSchoolDocument } = require("../lib/documentsExamsService");
    return patchSchoolDocument(this, documentId, payload, principal, auditMeta, schoolCode);
  }

  archiveSchoolDocument(documentId, principal, auditMeta, schoolCode) {
    const { archiveSchoolDocument } = require("../lib/documentsExamsService");
    return archiveSchoolDocument(this, documentId, principal, auditMeta, schoolCode);
  }

  listEvaluationTypes(schoolCode, options) {
    return this.getEvaluationTypesStore().listBySchool(schoolCode, options);
  }

  listEvaluationTypeNames(schoolCode) {
    return this.getEvaluationTypesStore().listActiveNames(schoolCode);
  }

  createEvaluationType(payload, principal, auditMeta, schoolCode) {
    const { createEvaluationType } = require("../lib/evaluationTypesService");
    return createEvaluationType(this, payload, principal, auditMeta, schoolCode);
  }

  updateEvaluationType(typeId, patch, principal, auditMeta, schoolCode) {
    const { updateEvaluationType } = require("../lib/evaluationTypesService");
    return updateEvaluationType(this, typeId, patch, principal, auditMeta, schoolCode);
  }

  archiveEvaluationType(typeId, principal, auditMeta, schoolCode) {
    const { archiveEvaluationType } = require("../lib/evaluationTypesService");
    return archiveEvaluationType(this, typeId, principal, auditMeta, schoolCode);
  }

  getResidualStore() {
    if (!this._residualStore) {
      const { createResidualPgStore } = require("./residualPgStore");
      this._residualStore = createResidualPgStore(this);
    }
    return this._residualStore;
  }

  listResidualProjection() {
    return this.getResidualStore().listProjection();
  }

  replaceResidualExams() {
    const { assertLegacyResidualWriteForbidden } = require("../lib/documentsExamsManagement");
    assertLegacyResidualWriteForbidden("exam");
  }

  replaceResidualBulletins() {
    const { assertLegacyResidualWriteForbidden } = require("../lib/documentsExamsManagement");
    assertLegacyResidualWriteForbidden("bulletin");
  }

  replaceResidualDocuments() {
    const { assertLegacyResidualWriteForbidden } = require("../lib/documentsExamsManagement");
    assertLegacyResidualWriteForbidden("document");
  }

  async withResidualReplace(domain, schoolCode, items, principal, auditMeta) {
    const { recordResidualReplace } = require("../lib/residualStateManagement");
    return recordResidualReplace(this, domain, schoolCode, items, principal, auditMeta);
  }

  getPlatformStore() {
    if (!this._platformStore) {
      const { createPlatformPgStore } = require("./platformPgStore");
      this._platformStore = createPlatformPgStore(this);
    }
    return this._platformStore;
  }

  listPlatformProjection() {
    return this.getPlatformStore().listProjection();
  }

  /**
   * P0-WEB-01 — écoles et abonnements, lus en direct, pour le contrôle d'abonnement de
   * chaque requête. Mêmes requêtes et mêmes transformations que `getDataset().platformSchools`
   * et `listPlatformProjection().subscriptions` ; aucune donnée élève, présence, note ou paiement.
   */
  async listSubscriptionAccessState() {
    await this.init();
    const [schoolRows, subscriptions] = await Promise.all([
      this.all(SCHOOLS_WITH_COUNTRY_SQL),
      this.getPlatformStore().listSubscriptionsWithRows(),
    ]);
    return {
      schools: schoolRows.map((row) =>
        this.mapSchool(row, subscriptions.rows.find((sub) => sub.school_code === row.school_code)),
      ),
      subscriptions: subscriptions.subscriptions,
    };
  }

  getPlatformSchoolByCode(code) {
    return this.getPlatformStore().getSchoolByCode(code);
  }

  async getRolePermissionsMap() {
    const { mergeRolePermissionMaps } = require("../lib/functionalRbacService");
    const seedMap = require("../data").rolePermissions ?? {};
    const platformMap = (await this.getPlatformStore().getRolePermissionsMap()) ?? {};
    const establishmentMap = await this.getEstablishmentRolesStore().getPermissionsMap();
    return mergeRolePermissionMaps(seedMap, platformMap, establishmentMap);
  }

  createPlatformCountry(payload, principal, auditMeta) {
    return this.getPlatformStore().createCountry(payload, principal, auditMeta);
  }

  updatePlatformCountry(code, patch, principal, auditMeta) {
    return this.getPlatformStore().updateCountry(code, patch, principal, auditMeta);
  }

  async upsertPlatformSubscription(payload, principal, auditMeta) {
    const saved = await this.getPlatformStore().upsertSubscription(payload, principal, auditMeta);
    // MONO-FIX-O9 : la connexion lit les abonnements du jeu de données en cache ;
    // une suspension doit s'appliquer immédiatement, pas au prochain rechargement.
    this.cachedDataset = null;
    return saved;
  }

  createPlatformNotification(payload, principal, auditMeta) {
    return this.getPlatformStore().createNotification(payload, principal, auditMeta);
  }

  updatePlatformNotification(id, patch, principal, auditMeta) {
    return this.getPlatformStore().updateNotification(id, patch, principal, auditMeta);
  }

  replacePlatformRolePermissions(map, principal, auditMeta) {
    return this.getPlatformStore().replaceRolePermissions(map, principal, auditMeta);
  }

  savePlatformDashboardChartConfig(config, principal, auditMeta) {
    return this.getPlatformStore().saveDashboardChartConfig(config, principal, auditMeta);
  }

  upsertPlatformSubscriptionOffer(payload, principal, auditMeta) {
    return this.getPlatformStore().upsertSubscriptionOffer(payload, principal, auditMeta);
  }

  createPlatformSubscriptionPayment(payload, principal, auditMeta) {
    return this.getPlatformStore().createSubscriptionPayment(payload, principal, auditMeta);
  }

  updatePlatformSubscriptionPayment(id, patch, principal, auditMeta) {
    return this.getPlatformStore().updateSubscriptionPayment(id, patch, principal, auditMeta);
  }

  createPlatformSubscriptionDiscount(payload, principal, auditMeta) {
    return this.getPlatformStore().createSubscriptionDiscount(payload, principal, auditMeta);
  }

  updatePlatformSubscriptionDiscount(id, patch, principal, auditMeta) {
    return this.getPlatformStore().updateSubscriptionDiscount(id, patch, principal, auditMeta);
  }

  getClientsStore() {
    if (!this._clientsStore) {
      const { createClientsPgStore } = require("./clientsPgStore");
      this._clientsStore = createClientsPgStore(this);
    }
    return this._clientsStore;
  }

  getMobilePushStore() {
    if (!this._mobilePushStore) {
      const { createMobilePushDevicesStore } = require("./mobilePushDevicesStore");
      this._mobilePushStore = createMobilePushDevicesStore(this);
    }
    return this._mobilePushStore;
  }

  getCommunicationPreferencesStore() {
    return this;
  }

  getSchoolNotificationSettingsStore() {
    return this;
  }

  upsertMobilePushDevice(principal, payload) {
    const service = require("../lib/mobilePushDevicesService");
    return service.upsertFromSession(this.getMobilePushStore(), principal, payload);
  }

  revokeCurrentMobilePushDevice(principal, payload) {
    const service = require("../lib/mobilePushDevicesService");
    return service.revokeCurrentFromSession(this.getMobilePushStore(), principal, payload);
  }

  sendMobilePushSelfTest(principal, payload) {
    const { createExpoPushService } = require("../lib/expoPushService");
    const service = require("../lib/mobilePushDevicesService");
    const store = this.getMobilePushStore();
    const pushClient = createExpoPushService({ store });
    return service.sendSelfTest(store, principal, payload, pushClient);
  }

  /**
   * Store clients lié au client PostgreSQL de la transaction courante.
   * withTransaction du store rejoint ce scope (pas de second BEGIN/COMMIT).
   */
  createTransactionalClientsStore(tx) {
    const { createClientsPgStore } = require("./clientsPgStore");
    return createClientsPgStore(this.createTxScope(tx));
  }

  listClientsProjection() {
    return this.getClientsStore().listProjection();
  }

  listClientsUsers(scope) {
    return this.getClientsStore().listUsers(scope);
  }

  async listClientsAuthAccounts() {
    await this.init();
    const rows = await this.all(
      `SELECT u.*, s.school_code, c.iso_code AS country_code, c.name AS country_name
       FROM users u
       LEFT JOIN schools s ON s.id = u.school_id
       LEFT JOIN countries c ON c.id = s.country_id
       WHERE COALESCE(u.status, 'active') NOT IN ('deleted', 'archived')`,
    );
    const roleRows = rows.length
      ? await this.all(
          `SELECT user_id, role_key FROM user_roles
           WHERE status = 'active' AND revoked_at IS NULL AND user_id = ANY($1::uuid[])`,
          [rows.map((row) => row.id)],
        ).catch(() => [])
      : [];
    const rolesByUser = new Map();
    for (const row of roleRows) {
      const list = rolesByUser.get(String(row.user_id)) ?? [];
      list.push(row.role_key);
      rolesByUser.set(String(row.user_id), list);
    }
    const teacherRows = rows.length
      ? await this.all(
          `SELECT user_id, teacher_code FROM teachers
           WHERE user_id = ANY($1::uuid[])
             AND COALESCE(status, 'active') NOT IN ('deleted', 'archived')`,
          [rows.map((row) => row.id)],
        ).catch(() => [])
      : [];
    const teacherLoginByUserId = new Map(
      teacherRows
        .filter((row) => row.user_id)
        .map((row) => [row.user_id, this.extractTeacherLoginId(row.teacher_code)]),
    );
    const schoolRows = await this.all(`
      SELECT s.*, c.name AS country_name, c.iso_code
      FROM schools s
      LEFT JOIN countries c ON c.id = s.country_id
    `);
    const schoolByCode = new Map(schoolRows.map((school) => [school.school_code, school]));
    const { decorateUserWithRoleDisplay, loadRoleDisplayIndexFromRepo } = require("../lib/roleDisplayLabels");
    const displayIndex = await loadRoleDisplayIndexFromRepo(this);
    return rows.map((row) =>
      decorateUserWithRoleDisplay(
        this.mapUser(row, schoolByCode, teacherLoginByUserId, rolesByUser.get(String(row.id)) ?? []),
        displayIndex,
      ),
    );
  }

  createClientsUser(payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().createUser(payload, principal, auditMeta);
  }

  provisionClientsUser(payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().provisionUser(payload, principal, auditMeta);
  }

  updateClientsUser(id, patch, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().updateUser(id, patch, principal, auditMeta);
  }

  reassignClientsUserSchool(id, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().reassignUserSchool(id, payload, principal, auditMeta);
  }

  grantClientsUserRole(userId, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().grantUserRole(userId, payload, principal, auditMeta);
  }

  revokeClientsUserRole(userId, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().revokeUserRole(userId, payload, principal, auditMeta);
  }

  listAssignableClientsUserRoles(principal) {
    return this.getClientsStore().listAssignableUserRoles(principal);
  }

  /** SEC-AUTH-05 — historique user_roles (voir lib/liveRoleState.js). */
  userHasRoleHistory(userId) {
    const store = this.getClientsStore();
    const bound = typeof store.bind === "function" ? store.bind({}) : store;
    // Pas de réponse « aucun historique » par défaut : l'absence doit être établie (fail-closed).
    if (typeof bound?.userHasRoleHistory !== "function") return Promise.reject(new Error("userHasRoleHistory indisponible"));
    return bound.userHasRoleHistory(userId);
  }

  listActiveUserRoleKeys(userId) {
    const store = this.getClientsStore();
    if (typeof store.bind === "function") {
      return store.bind({}).listActiveUserRoleKeys(userId);
    }
    if (typeof store.listActiveUserRoleKeys === "function") {
      return store.listActiveUserRoleKeys(userId);
    }
    return Promise.resolve([]);
  }

  listActiveUserRoleKeysForSchool(userId, schoolId) {
    const uid = String(userId ?? "").trim();
    const sid = String(schoolId ?? "").trim();
    if (!uid || !sid) return Promise.resolve([]);
    const store = this.getClientsStore();
    const bound = typeof store.bind === "function" ? store.bind({}) : store;
    if (typeof bound?.listActiveUserRoleKeysForSchool !== "function") {
      return Promise.resolve([]);
    }
    return bound.listActiveUserRoleKeysForSchool(uid, sid);
  }

  createClientsContact(payload, principal, auditMeta) {
    return this.getClientsStore().createContact(payload, principal, auditMeta);
  }

  updateClientsContact(id, patch, principal, auditMeta) {
    return this.getClientsStore().updateContact(id, patch, principal, auditMeta);
  }

  provisionClientsContactAccount(contactId, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().provisionContactAccount(contactId, payload, principal, auditMeta);
  }

  createClientsRelation(payload, principal, auditMeta) {
    return this.getClientsStore().createRelation(payload, principal, auditMeta);
  }

  updateClientsRelation(relationId, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().updateRelation(relationId, payload, principal, auditMeta);
  }

  archiveClientsRelation(relationId, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().archiveRelation(relationId, principal, auditMeta);
  }

  linkParent(payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().linkParent(payload, principal, auditMeta);
  }

  lookupParentIdentity(query, principal) {
    return this.getClientsStore().lookupParentIdentity(query, principal);
  }

  listParentRelations(query, principal) {
    return this.getClientsStore().listParentRelations(query, principal);
  }

  archiveParentRelation(relationId, payload, principal, auditMeta) {
    this.cachedDataset = null;
    return this.getClientsStore().archiveParentRelation(relationId, payload, principal, auditMeta);
  }

  sendClientsMessage(payload, principal, auditMeta) {
    return this.getClientsStore().sendMessage(payload, principal, auditMeta);
  }

  markClientsMessageRead(messageId, principal, auditMeta, query) {
    return this.getClientsStore().markMessageRead(messageId, principal, auditMeta, query);
  }

  listClientsMessages(principal, query) {
    return this.getClientsStore().listMessagesForPrincipal(principal, query);
  }

  listClientConversations(principal, query) {
    return this.getClientsStore().listConversationsForPrincipal(principal, query);
  }

  getClientConversation(conversationId, principal, query) {
    return this.getClientsStore().getConversationForPrincipal(conversationId, principal, query);
  }

  listClientConversationMessages(conversationId, principal, query) {
    return this.getClientsStore().listConversationMessagesForPrincipal(conversationId, principal, query);
  }

  getClientMessage(messageId, principal, query) {
    return this.getClientsStore().getMessageForPrincipal(messageId, principal, query);
  }

  createClientConversation(payload, principal, auditMeta) {
    return this.getClientsStore().createConversationForPrincipal(payload, principal, auditMeta);
  }

  replyClientConversationMessage(conversationId, payload, principal, auditMeta) {
    return this.getClientsStore().replyToConversationForPrincipal(conversationId, payload, principal, auditMeta);
  }

  getClientMessagesUnreadCount(principal, query) {
    return this.getClientsStore().unreadCountForPrincipal(principal, query);
  }

  listClientMessageRecipients(principal, query) {
    return this.getClientsStore().listMessageRecipientsForPrincipal(principal, query);
  }

  uploadCommunicationAttachment(principal, file, query) {
    return this.getClientsStore().uploadCommunicationAttachment(principal, file, query);
  }

  downloadCommunicationAttachment(attachmentId, principal, query) {
    return this.getClientsStore().downloadCommunicationAttachment(attachmentId, principal, query);
  }

  createClientsAnnouncement(payload, principal, auditMeta) {
    return this.getClientsStore().createAnnouncement(payload, principal, auditMeta);
  }

  updateClientsAnnouncement(id, patch, principal, auditMeta) {
    return this.getClientsStore().updateAnnouncement(id, patch, principal, auditMeta);
  }

  archiveClientsAnnouncement(id, principal, auditMeta, query) {
    return this.getClientsStore().archiveAnnouncement(id, principal, auditMeta, query);
  }

  listClientsAnnouncements(principal, query) {
    return this.getClientsStore().listAnnouncementsForPrincipal(principal, query);
  }

  getClientsAnnouncement(id, principal, query) {
    return this.getClientsStore().getAnnouncementForPrincipal(id, principal, query);
  }

  markClientsAnnouncementRead(id, principal, auditMeta, query) {
    return this.getClientsStore().markAnnouncementRead(id, principal, auditMeta, query);
  }

  getClientsAnnouncementsUnreadCount(principal, query) {
    return this.getClientsStore().unreadAnnouncementCountForPrincipal(principal, query);
  }

  listAnnouncementAudienceOptions(principal, query) {
    return this.getClientsStore().announcementAudienceOptionsForPrincipal(principal, query);
  }

  uploadAnnouncementAttachment(principal, file, query) {
    return this.getClientsStore().uploadAnnouncementAttachment(principal, file, query);
  }

  createPlatformAnnouncement(payload, principal, auditMeta) {
    return this.getClientsStore().createPlatformAnnouncement(payload, principal, auditMeta);
  }

  listPlatformAnnouncements(principal, query) {
    return this.getClientsStore().listPlatformAnnouncementsForPrincipal(principal, query);
  }

  getPlatformAnnouncement(id, principal) {
    return this.getClientsStore().getPlatformAnnouncementForPrincipal(id, principal);
  }

  markPlatformAnnouncementRead(id, principal, auditMeta) {
    return this.getClientsStore().markPlatformAnnouncementRead(id, principal, auditMeta);
  }

  archivePlatformAnnouncement(id, principal, auditMeta) {
    return this.getClientsStore().archivePlatformAnnouncementForPrincipal(id, principal, auditMeta);
  }

  getPlatformAnnouncementsUnreadCount(principal) {
    return this.getClientsStore().unreadPlatformAnnouncementCountForPrincipal(principal);
  }

  uploadPlatformAnnouncementAttachment(principal, file) {
    return this.getClientsStore().uploadPlatformAnnouncementAttachment(principal, file);
  }

  downloadPlatformAnnouncementAttachment(attachmentId, principal) {
    return this.getClientsStore().downloadPlatformAnnouncementAttachment(attachmentId, principal);
  }

  getPedagogyStore() {
    if (!this._pedagogyStore) {
      const { createPedagogyPgStore } = require("./pedagogyPgStore");
      this._pedagogyStore = createPedagogyPgStore(this);
    }
    return this._pedagogyStore;
  }

  listPedagogyProjection(scope) {
    return this.getPedagogyStore().listProjection(scope);
  }

  createSchoolCourse(payload, principal, auditMeta) {
    return this.getPedagogyStore().createSchoolCourse(payload, principal, auditMeta);
  }

  updateSchoolCourse(id, patch, principal, auditMeta) {
    return this.getPedagogyStore().updateSchoolCourse(id, patch, principal, auditMeta);
  }

  deleteSchoolCourse(id, principal, auditMeta) {
    return this.getPedagogyStore().deleteSchoolCourse(id, principal, auditMeta);
  }

  getSchoolCourse(id, principal) {
    return this.getPedagogyStore().getSchoolCourse(id, principal);
  }

  createCourseSchedule(payload, principal, auditMeta) {
    return this.getPedagogyStore().createCourseSchedule(payload, principal, auditMeta);
  }

  updateCourseSchedule(id, patch, principal, auditMeta) {
    return this.getPedagogyStore().updateCourseSchedule(id, patch, principal, auditMeta);
  }

  deleteCourseSchedule(id, principal, auditMeta) {
    return this.getPedagogyStore().deleteCourseSchedule(id, principal, auditMeta);
  }

  getCourseSchedule(id, principal) {
    return this.getPedagogyStore().getCourseSchedule(id, principal);
  }

  listCourseSchedules(principal, query) {
    return this.getPedagogyStore().listCourseSchedules(principal, query);
  }

  listSchoolRooms(principal, query) {
    return this.getPedagogyStore().listSchoolRooms(principal, query);
  }

  createSchoolRoom(payload, principal, auditMeta) {
    return this.getPedagogyStore().createSchoolRoom(payload, principal, auditMeta);
  }

  updateSchoolRoom(id, patch, principal, auditMeta) {
    return this.getPedagogyStore().updateSchoolRoom(id, patch, principal, auditMeta);
  }

  archiveSchoolRoom(id, principal, auditMeta) {
    return this.getPedagogyStore().archiveSchoolRoom(id, principal, auditMeta);
  }

  listCourseScheduleReplacements(principal, query) {
    return this.getPedagogyStore().listCourseScheduleReplacements(principal, query);
  }

  listReplacementTeacherOptions(principal, query) {
    return this.getPedagogyStore().listReplacementTeacherOptions(principal, query);
  }

  createCourseScheduleReplacement(payload, principal, auditMeta) {
    return this.getPedagogyStore().createCourseScheduleReplacement(payload, principal, auditMeta);
  }

  updateCourseScheduleReplacement(id, patch, principal, auditMeta) {
    return this.getPedagogyStore().updateCourseScheduleReplacement(id, patch, principal, auditMeta);
  }

  cancelCourseScheduleReplacement(id, principal, auditMeta) {
    return this.getPedagogyStore().cancelCourseScheduleReplacement(id, principal, auditMeta);
  }

  createSchoolEvaluation(payload, principal, auditMeta) {
    return this.getPedagogyStore().createEvaluation(payload, principal, auditMeta);
  }

  updateSchoolEvaluation(id, patch, principal, auditMeta) {
    return this.getPedagogyStore().updateEvaluation(id, patch, principal, auditMeta);
  }

  async listSchoolEvaluations(schoolCode, principal = {}) {
    const code = String(schoolCode ?? "").trim().toUpperCase();
    if (!code || code === "*") return [];
    const school = await this.getSchoolByCode(code);
    if (!school?.id) return [];

    const role = String(principal?.role ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLowerCase();
    let isTeacher = role === "enseignant" || role === "teacher" || role.includes("prof");
    let isParentOrStudent =
      role.includes("parent") || role.includes("eleve") || role.includes("etudiant");
    // RBAC-PROFILS-01 / S2 (D5) : portée des seuls rôles porteurs de la permission.
    const { operationScopeOf } = require("../lib/operationScope");
    const operationScope = operationScopeOf(principal);
    if (operationScope) {
      if (!operationScope.resolved) return [];
      isTeacher = !operationScope.establishment && operationScope.teacher;
      isParentOrStudent =
        !operationScope.establishment && !operationScope.teacher && (operationScope.family || operationScope.self);
      if (!operationScope.establishment && !isTeacher && !isParentOrStudent) return [];
    }

    const sql = [
      `SELECT e.*, s.school_code,
              c.name AS class_name, c.class_code,
              sub.name AS subject_name,
              t.teacher_code,
              NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), '') AS teacher_name,
              tm.name AS term_name, tm.academic_year_id,
              ay.name AS academic_year_name,
              et.name AS evaluation_type_name, et.code AS evaluation_type_code
       FROM evaluations e
       JOIN schools s ON s.id = e.school_id
       JOIN classes c ON c.id = e.class_id
       JOIN subjects sub ON sub.id = e.subject_id
       JOIN terms tm ON tm.id = e.term_id
       LEFT JOIN academic_years ay ON ay.id = tm.academic_year_id
       LEFT JOIN teachers t ON t.id = e.teacher_id
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN evaluation_types et ON et.id = e.evaluation_type_id
       WHERE e.school_id = $1`,
    ];
    const params = [school.id];

    if (isTeacher) {
      const lookupKeys = await this.collectTeacherLookupKeysForPrincipal(principal, school.id);
      if (!lookupKeys.length) return [];
      params.push(lookupKeys);
      sql.push(`AND EXISTS (
        SELECT 1
        FROM teacher_assignments ta
        JOIN teachers te ON te.id = ta.teacher_id
        LEFT JOIN users tu ON tu.id = te.user_id
        WHERE ta.school_id = e.school_id
          AND ta.class_id = e.class_id
          AND ta.subject_id = e.subject_id
          AND ta.status = 'active'
          AND (
            te.user_id::text = ANY($${params.length}::text[])
            OR ${sqlTeacherIdentityEqualsAny("te", "tu", `$${params.length}::text[]`)}
          )
      )`);
    } else if (isParentOrStudent) {
      sql.push(`AND e.active = TRUE AND e.status = 'published'`);
    }

    sql.push("ORDER BY e.created_at DESC");
    const rows = await this.all(sql.join("\n"), params);
    return rows.map((row) => this.mapEvaluation(row));
  }

  upsertSchoolGrade(payload, principal, auditMeta) {
    return this.getPedagogyStore().upsertSchoolGrade(payload, principal, auditMeta);
  }

  upsertSchoolAttendanceBatch(payload, principal, auditMeta, options) {
    return this.getPedagogyStore().upsertSchoolAttendanceBatch(payload, principal, auditMeta, options);
  }

  getFinanceStore() {
    if (!this._financeStore) {
      const { createFinancePgStore } = require("./financePgStore");
      this._financeStore = createFinancePgStore(this);
    }
    return this._financeStore;
  }

  listFinanceProjection(scope) {
    return this.getFinanceStore().listProjection(scope);
  }

  createSchoolPayment(payload, principal, auditMeta) {
    return this.getFinanceStore().createSchoolPayment(payload, principal, auditMeta);
  }

  getSchoolPayment(id, principal) {
    return this.getFinanceStore().getSchoolPayment(id, principal);
  }

  cancelSchoolPayment(id, reason, principal, auditMeta) {
    return this.getFinanceStore().cancelSchoolPayment(id, reason, principal, auditMeta);
  }

  listFinancePaymentStatuses(principal) {
    return this.getFinanceStore().listFinancePaymentStatuses(principal);
  }

  upsertFinancePaymentStatus(payload, principal) {
    return this.getFinanceStore().upsertFinancePaymentStatus(payload, principal);
  }
  updateFinancePaymentStatus(statusCode, patch, principal) {
    return this.getFinanceStore().updateFinancePaymentStatus(statusCode, patch, principal);
  }

  listFinanceFeeGrids(principal) {
    return this.getFinanceStore().listFinanceFeeGrids(principal);
  }

  getFinanceFeeGrid(id, principal) {
    return this.getFinanceStore().getFinanceFeeGrid(id, principal);
  }

  upsertFinanceFeeGrid(payload, principal) {
    return this.getFinanceStore().upsertFinanceFeeGrid(payload, principal);
  }

  setFinanceFeeGridStatus(id, status, principal) {
    return this.getFinanceStore().setFinanceFeeGridStatus(id, status, principal);
  }

  applyFinanceFeeGrid(id, principal, options) {
    return this.getFinanceStore().applyFinanceFeeGrid(id, principal, options);
  }

  ensureEnrollmentObligations(input, principal, auditMeta) {
    return this.getFinanceStore().ensureEnrollmentObligations(input, principal, auditMeta);
  }

  ensureEnrollmentObligationsInTx(tx, input, principal, auditMeta) {
    return this.getFinanceStore().ensureEnrollmentObligationsInTx(tx, input, principal, auditMeta);
  }

  async syncEnrollmentFinanceObligations(input = {}, principal) {
    const {
      isUnswallowableFinanceSyncError,
      FINANCE_OBLIGATION_SYNC_FAILED,
    } = require("../lib/financeObligationLifecycle");
    const actor = principal || {
      role: "system",
      schoolCode: input.schoolCode || "*",
      financeLoginCode: String(input.schoolCode || "").trim(),
      sub: "finance-obligation-lifecycle",
    };
    try {
      return await this.ensureEnrollmentObligations(input, actor);
    } catch (error) {
      const failure = {
        created: 0,
        skipped: 0,
        superseded: 0,
        reason: FINANCE_OBLIGATION_SYNC_FAILED,
        error: error?.code || error?.message,
        enrollmentId: input.enrollmentId || null,
      };
      if (isUnswallowableFinanceSyncError(error)) {
        error.financeSync = failure;
        throw error;
      }
      return failure;
    }
  }

  listFinanceStudentFees(principal, options) {
    return this.getFinanceStore().listFinanceStudentFees(principal, options);
  }

  listFinanceStudentPayments(principal, options) {
    return this.getFinanceStore().listFinanceStudentPayments(principal, options);
  }

  hasApplicableActiveFeeGrid(principal, options) {
    return this.getFinanceStore().hasApplicableActiveFeeGrid(principal, options);
  }

  reconcileFinancePaymentAllocations(principal, options, auditMeta) {
    return this.getFinanceStore().reconcileFinancePaymentAllocations(principal, options, auditMeta);
  }

  getFinanceStudentFee(id, principal) {
    return this.getFinanceStore().getFinanceStudentFee(id, principal);
  }

  adjustFinanceStudentFee(id, patch, principal) {
    return this.getFinanceStore().adjustFinanceStudentFee(id, patch, principal);
  }

  createFinanceReminder(studentId, payload, principal, options) {
    return this.getFinanceStore().createFinanceReminder(studentId, payload, principal, options);
  }

  listPaymentStudentOptions(principal) {
    return this.getFinanceStore().listPaymentStudentOptions(principal);
  }

  listSchoolPaymentMethods(principal) {
    return this.getFinanceStore().listSchoolPaymentMethods(principal);
  }

  replaceSchoolPaymentMethods(methods, principal) {
    return this.getFinanceStore().replaceSchoolPaymentMethods(methods, principal);
  }

  listCatalogFeeTypes(principal) {
    return this.getFinanceStore().listCatalogFeeTypes(principal);
  }

  getFinanceCatalog(principal) {
    return this.getFinanceStore().getFinanceCatalog(principal);
  }

  async ensureUsersLoginIdentityConstraints() {
    const { ensureUsersLoginIdentityConstraints } = require("../lib/usersLoginIdentity");
    await ensureUsersLoginIdentityConstraints(
      {
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
      },
      console,
    );
  }

  async ensureParentLinkingConstraints() {
    const { ensureParentLinkingConstraints } = require("../lib/parentLinkingConstraints");
    await ensureParentLinkingConstraints(
      {
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
      },
      console,
    );
  }

  async ensureTeachersDomainConstraints() {
    const { ensureTeachersDomainConstraints } = require("../lib/teachersUniqueness");
    await ensureTeachersDomainConstraints(
      {
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
      },
      console,
    );
  }

  async ensureTeacherAssignmentsActiveUniqueness() {
    const { ensureTeacherAssignmentsActiveUniqueness } = require("../lib/teacherAssignmentsUniqueness");
    await ensureTeacherAssignmentsActiveUniqueness(
      {
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
      },
      console,
    );
  }

  /**
   * LOT 1 — colonnes canoniques établissements (idempotent pour bases déjà créées).
   */
  async ensureSchoolsCanonicalColumns() {
    await this.query(
      `ALTER TABLE schools ADD COLUMN IF NOT EXISTS profile_payload JSONB NOT NULL DEFAULT '{}'::jsonb`,
    );
    await this.query(`ALTER TABLE schools ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);
    await this.query(`ALTER TABLE schools ADD COLUMN IF NOT EXISTS trial_used BOOLEAN NOT NULL DEFAULT FALSE`);
  }

  async getDataset() {
    await this.init();

    if (this.cachedDataset) {
      return this.cachedDataset;
    }

    const [
      countryRows,
      schoolRows,
      subscriptionRows,
      userRows,
      classRows,
      subjectRows,
      teacherRows,
      teacherAssignmentRows,
      studentRows,
      evaluationRows,
      gradeRows,
      attendanceRows,
      paymentRows,
      announcementRows,
      notificationRows,
    ] = await Promise.all([
      this.all("SELECT * FROM countries ORDER BY created_at, iso_code"),
      this.all(SCHOOLS_WITH_COUNTRY_SQL),
      this.all(SUBSCRIPTIONS_WITH_SCHOOL_SQL),
      this.all(`
        SELECT u.*, s.school_code, c.name AS country_name
        FROM users u
        LEFT JOIN schools s ON s.id = u.school_id
        LEFT JOIN countries c ON c.id = s.country_id
        ORDER BY u.created_at, u.user_code
      `),
      this.all(`
        SELECT cl.*, ay.name AS academic_year_name, u.first_name AS teacher_first_name, u.last_name AS teacher_last_name
        FROM classes cl
        JOIN academic_years ay ON ay.id = cl.academic_year_id
        LEFT JOIN teacher_assignments ta ON ta.class_id = cl.id
        LEFT JOIN teachers t ON t.id = ta.teacher_id
        LEFT JOIN users u ON u.id = t.user_id
        ORDER BY cl.created_at, cl.class_code
      `),
      this.all("SELECT * FROM subjects ORDER BY created_at, subject_code"),
      this.all(`
        SELECT t.*, s.school_code, u.first_name, u.last_name, u.email, u.phone,
               u.password_hash, u.pin_hash, u.birth_date, u.gender, u.must_change_password
        FROM teachers t
        JOIN schools s ON s.id = t.school_id
        LEFT JOIN users u ON u.id = t.user_id
        ORDER BY t.created_at, t.teacher_code
      `),
      this.all(`
        SELECT ta.id, ta.school_id, ta.teacher_id, ta.class_id, ta.subject_id,
               ta.academic_year_id, ta.assignment_role, ta.status,
               ta.created_at, ta.updated_at,
               s.school_code, t.teacher_code, u.first_name, u.last_name,
               cl.class_code, cl.name AS class_name,
               sub.subject_code, sub.name AS subject_name,
               ay.name AS academic_year_name
        FROM teacher_assignments ta
        JOIN schools s ON s.id = ta.school_id
        JOIN teachers t ON t.id = ta.teacher_id
        LEFT JOIN users u ON u.id = t.user_id
        JOIN classes cl ON cl.id = ta.class_id
        JOIN subjects sub ON sub.id = ta.subject_id
        JOIN academic_years ay ON ay.id = ta.academic_year_id
        WHERE ta.status = 'active'
        ORDER BY t.teacher_code, cl.name, sub.name
      `),
      this.all(`
        SELECT st.*, s.school_code, e.class_id, cl.name AS class_name, u.pin_hash AS student_pin_hash
        FROM students st
        JOIN schools s ON s.id = st.school_id
        LEFT JOIN users u ON u.school_id = st.school_id
         AND (
           st.user_id = u.id
           OR (st.user_id IS NULL AND u.user_code = st.student_code)
         )
        LEFT JOIN enrollments e ON e.student_id = st.id AND lower(btrim(e.status)) IN ('active', 'enrolled')
        LEFT JOIN classes cl ON cl.id = e.class_id
        ORDER BY st.created_at, st.student_code
      `),
      this.all(`
        SELECT ev.*, s.school_code, cl.name AS class_name, cl.class_code, sub.name AS subject_name,
               t.teacher_code, term.name AS term_name, term.academic_year_id,
               ay.name AS academic_year_name,
               NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), '') AS teacher_name,
               et.name AS evaluation_type_name, et.code AS evaluation_type_code
        FROM evaluations ev
        JOIN schools s ON s.id = ev.school_id
        JOIN classes cl ON cl.id = ev.class_id
        JOIN subjects sub ON sub.id = ev.subject_id
        JOIN terms term ON term.id = ev.term_id
        LEFT JOIN academic_years ay ON ay.id = term.academic_year_id
        LEFT JOIN teachers t ON t.id = ev.teacher_id
        LEFT JOIN users u ON u.id = t.user_id
        LEFT JOIN evaluation_types et ON et.id = ev.evaluation_type_id
        ORDER BY ev.created_at
      `),
      this.all(`
        SELECT g.*, st.student_code, s.school_code, cl.class_code, cl.name AS class_name, sub.name AS subject_name,
               COALESCE(
                 (
                   SELECT sc.coefficient
                   FROM school_courses sc
                   WHERE sc.school_id = g.school_id
                     AND sc.class_id = g.class_id
                     AND sc.subject_id = g.subject_id
                     AND sc.status = 'active'
                   ORDER BY sc.created_at ASC, sc.id ASC
                   LIMIT 1
                 ),
                 sub.coefficient
               ) AS subject_coefficient, t.teacher_code, term.name AS term_name,
               ev.id AS evaluation_uuid, ev.legacy_json_id AS evaluation_legacy_id,
               ev.title AS evaluation_title, ev.status AS evaluation_status,
               ev.max_score AS evaluation_max_score, ev.coefficient AS evaluation_coefficient,
               ev.evaluation_type AS evaluation_type_pg,
               et.name AS evaluation_type_name, et.code AS evaluation_type_code
        FROM grades g
        JOIN schools s ON s.id = g.school_id
        JOIN students st ON st.id = g.student_id
        JOIN classes cl ON cl.id = g.class_id
        JOIN subjects sub ON sub.id = g.subject_id
        JOIN teachers t ON t.id = g.teacher_id
        JOIN terms term ON term.id = g.term_id
        LEFT JOIN evaluations ev ON ev.id = g.evaluation_id
        LEFT JOIN evaluation_types et ON et.id = ev.evaluation_type_id
        ORDER BY g.created_at
      `),
      this.all(`
        SELECT a.*, st.student_code, s.login_code, cl.name AS class_name, cl.class_code
        FROM attendance a
        JOIN schools s ON s.id = a.school_id
        JOIN students st ON st.id = a.student_id
        LEFT JOIN classes cl ON cl.id = a.class_id
        ORDER BY a.attendance_date, a.created_at
      `),
      this.all(`
        SELECT p.*, st.student_code, s.school_code
        FROM payments p
        JOIN schools s ON s.id = p.school_id
        JOIN students st ON st.id = p.student_id
        ORDER BY p.payment_date, p.created_at
      `),
      this.all(`
        SELECT a.*, s.school_code
        FROM announcements a
        LEFT JOIN schools s ON s.id = a.school_id
        ORDER BY a.published_at DESC NULLS LAST, a.created_at DESC
      `),
      this.all(`
        SELECT n.*, s.school_code
        FROM notifications n
        LEFT JOIN schools s ON s.id = n.school_id
        ORDER BY n.created_at DESC
      `),
    ]);

    const rolesByUser = new Map();
    if (userRows.length) {
      try {
        const roleRows = await this.all(
          `SELECT user_id, role_key FROM user_roles
           WHERE status = 'active' AND revoked_at IS NULL AND user_id = ANY($1::uuid[])`,
          [userRows.map((row) => row.id)],
        );
        for (const row of roleRows) {
          const list = rolesByUser.get(String(row.user_id)) ?? [];
          list.push(row.role_key);
          rolesByUser.set(String(row.user_id), list);
        }
      } catch {
        /* user_roles peut être absent au tout premier boot */
      }
    }

    const schoolByCode = new Map(schoolRows.map((school) => [school.school_code, school]));
    const students = studentRows.map((student) => this.mapStudent(student));
    const classes = this.uniqueBy(
      classRows.map((schoolClass) => ({
      id: schoolClass.class_code,
      publicId: schoolClass.class_code,
      schoolId: schoolClass.school_id,
      schoolCode: schoolRows.find((school) => school.id === schoolClass.school_id)?.school_code ?? "",
      name: schoolClass.name,
      level: schoolClass.level,
      track: schoolClass.section,
        teacherId: teacherRows.find((teacher) => teacher.school_id === schoolClass.school_id)?.teacher_code ?? "",
      })),
      "id"
    );
    const courses = this.buildCourses(classRows, subjectRows, gradeRows);
    const teacherLoginByUserId = new Map(
      teacherRows
        .filter((teacher) => teacher.user_id)
        .map((teacher) => [teacher.user_id, this.extractTeacherLoginId(teacher.teacher_code)])
    );
    const teachers = teacherRows.map((teacher) => this.mapTeacher(teacher, gradeRows, teacherAssignmentRows));
    const evaluations = evaluationRows.map((evaluation) => this.mapEvaluation(evaluation));
    const notes = gradeRows.map((grade) => this.mapGrade(grade));
    const payments = paymentRows.map((payment) => this.mapPayment(payment));
    const primarySchoolRow = schoolRows.find((row) => row.school_code === seedData.school.code) ?? schoolRows[0];
    const school = primarySchoolRow
      ? this.mapSchool(
          primarySchoolRow,
          subscriptionRows.find((sub) => sub.school_code === primarySchoolRow.school_code)
        )
      : null;

    this.cachedDataset = {
      school,
      platformSchools: schoolRows.map((row) => this.mapSchool(row, subscriptionRows.find((sub) => sub.school_code === row.school_code))),
      countries: countryRows.map((country) => this.mapCountry(country)),
      subscriptions: subscriptionRows.map((subscription) => this.mapSubscription(subscription)),
      userAccounts: userRows.map((user) =>
        this.mapUser(user, schoolByCode, teacherLoginByUserId, rolesByUser.get(String(user.id)) ?? []),
      ),
      teachers,
      teacherAssignments: teacherAssignmentRows.map(mapAssignment),
      classes,
      courses,
      students,
      evaluations,
      notes,
      presences: attendanceRows.map((attendance) => this.mapAttendance(attendance)),
      payments,
      announcements: announcementRows.map((announcement) => this.mapAnnouncement(announcement)),
      platformNotifications: notificationRows.map((notification) => this.mapNotification(notification)),
    };

    return this.cachedDataset;
  }

  async all(sql, params = []) {
    const result = await this.query(sql, params);
    return result.rows;
  }

  async one(sql, params = []) {
    const result = await this.query(sql, params);
    return result.rows[0];
  }

  async close() {
    await this.pool.end();
  }

  async createSession({ sessionId, refreshTokenHash, userId, schoolCode, role, expiresAt, ipAddress, userAgent }) {
    await this.init();
    const school = schoolCode && schoolCode !== "*" ? await this.getSchoolByCode(schoolCode) : null;
    const dbUserId = await this.resolveDbUserId(userId);
    await this.query(
      `INSERT INTO sessions (session_code, refresh_token_hash, user_id, school_id, role, expires_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [sessionId, refreshTokenHash, dbUserId, school?.id ?? null, role, expiresAt, ipAddress ?? "", userAgent ?? ""]
    );
  }

  async resolveDbUserId(userId) {
    const normalized = String(userId ?? "").trim();
    if (!normalized) {
      return null;
    }

    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized)) {
      const row = await this.one("SELECT id FROM users WHERE id = $1::uuid", [normalized]);
      return row?.id ?? null;
    }

    const byCode = await this.one("SELECT id FROM users WHERE user_code = $1", [normalized]);
    return byCode?.id ?? null;
  }

  async findActiveSession(sessionId, refreshTokenHash) {
    await this.init();
    return this.one(
      `SELECT sess.*, u.user_code, u.role, s.school_code, c.iso_code AS country_code
       FROM sessions sess
       LEFT JOIN users u ON u.id = sess.user_id
       LEFT JOIN schools s ON s.id = sess.school_id
       LEFT JOIN countries c ON c.id = s.country_id
       WHERE sess.session_code = $1
         AND sess.refresh_token_hash = $2
         AND sess.revoked_at IS NULL
         AND sess.expires_at > NOW()`,
      [sessionId, refreshTokenHash]
    );
  }

  async findActiveAccessSession(sessionId) {
    await this.init();
    const code = String(sessionId ?? "").trim();
    if (!code) return null;
    // SEC-TENANT-01 : même requête, état courant du compte (statut et établissement
    // canonique users.school_id) pour refuser une session devenue non autorisée.
    return this.one(
      `SELECT sess.session_code, sess.user_id, sess.school_id, sess.revoked_at, sess.expires_at,
              u.status AS user_status,
              u.user_code AS user_code,
              u.school_id AS user_school_id,
              us.school_code AS user_school_code,
              us.login_code AS user_school_login_code
       FROM sessions sess
       LEFT JOIN users u ON u.id = sess.user_id
       LEFT JOIN schools us ON us.id = u.school_id AND us.deleted_at IS NULL
       WHERE sess.session_code = $1
         AND sess.revoked_at IS NULL
         AND sess.expires_at > NOW()`,
      [code],
    );
  }

  async revokeSession(sessionId, reason = "logout") {
    await this.init();
    await this.query(
      "UPDATE sessions SET revoked_at = NOW(), revoke_reason = $2 WHERE session_code = $1 AND revoked_at IS NULL",
      [sessionId, reason]
    );
  }

  /**
   * SEC-TENANT-01 — rattachement canonique GP-003 : users.id → users.school_id → schools.id.
   * Aucun repli vers user_roles. null si l'utilisateur n'a pas d'établissement actif.
   */
  async findUserCanonicalSchool(userId) {
    await this.init();
    if (!isUuid(userId)) return null;
    const row = await this.one(
      `SELECT u.school_id::text AS school_id, s.school_code, s.login_code
       FROM users u
       JOIN schools s ON s.id = u.school_id
       WHERE u.id = $1::uuid
         AND s.deleted_at IS NULL`,
      [userId],
    );
    if (!row?.school_id || !row.school_code) return null;
    return { schoolId: row.school_id, schoolCode: row.school_code, loginCode: row.login_code ?? "" };
  }

  /**
   * SEC-TENANT-01 — refresh : l'établissement de la session doit rester
   * l'établissement canonique de l'utilisateur (users.school_id).
   */
  async isUserAttachedToSessionSchool(session = {}) {
    await this.init();
    if (!isUuid(session.user_id) || !isUuid(session.school_id)) return false;
    const row = await this.one(
      `SELECT EXISTS (
         SELECT 1 FROM users WHERE id = $1::uuid AND school_id = $2::uuid
       ) AS attached`,
      [session.user_id, session.school_id],
    );
    return row?.attached === true;
  }

  async findSessionByCode(sessionId) {
    await this.init();
    const code = String(sessionId ?? "").trim();
    if (!code) return null;
    return this.one(
      `SELECT sess.*, u.user_code, u.role, u.status AS user_status,
              -- sess.role (rôle choisi à la connexion) est masqué par u.role : exposé à part.
              sess.role AS session_role,
              s.school_code, s.login_code AS school_login_code,
              c.iso_code AS country_code
       FROM sessions sess
       LEFT JOIN users u ON u.id = sess.user_id
       LEFT JOIN schools s ON s.id = sess.school_id
       LEFT JOIN countries c ON c.id = s.country_id
       WHERE sess.session_code = $1`,
      [code],
    );
  }

  async rotateSessionRefresh({
    sessionId,
    newHash,
    previousHash,
    expiresAt,
    refreshTokenGrace,
    expectedCurrentHash,
  }) {
    await this.init();
    const expected = String(expectedCurrentHash ?? "").trim();
    if (!expected) return false;
    const result = await this.query(
      `UPDATE sessions
       SET previous_refresh_token_hash = $2,
           refresh_token_hash = $3,
           refresh_token_grace = $4,
           refresh_rotated_at = NOW(),
           expires_at = $5
       WHERE session_code = $1
         AND refresh_token_hash = $6
         AND revoked_at IS NULL`,
      [sessionId, previousHash, newHash, refreshTokenGrace ?? null, expiresAt, expected],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async revokeAllSessionsForUser(userId, reason = "revoke_all") {
    await this.init();
    const dbUserId = await this.resolveDbUserId(userId);
    if (!dbUserId) return 0;
    const result = await this.query(
      `UPDATE sessions SET revoked_at = NOW(), revoke_reason = $2
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [dbUserId, reason],
    );
    return result.rowCount ?? 0;
  }

  /** SEC-AUTH-03 — révoque les sessions actives de l'utilisateur, sauf `keepSessionId`. */
  async revokeOtherSessionsForUser(userId, keepSessionId, reason = "password_change") {
    await this.init();
    const dbUserId = await this.resolveDbUserId(userId);
    if (!dbUserId) return 0;
    const keep = String(keepSessionId ?? "").trim() || null;
    const result = await this.query(
      `UPDATE sessions SET revoked_at = NOW(), revoke_reason = $3
       WHERE user_id = $1 AND revoked_at IS NULL
         AND ($2::text IS NULL OR session_code::text <> $2::text)`,
      [dbUserId, keep, reason],
    );
    return result.rowCount ?? 0;
  }

  async createPrivacyRequest(row) {
    await this.init();
    const school = row.schoolCode ? await this.getSchoolByCode(row.schoolCode) : null;
    const dbUserId = row.userId ? await this.resolveDbUserId(row.userId) : null;
    const inserted = await this.one(
      `INSERT INTO privacy_requests (
         id, request_code, school_id, user_id, school_code, identifier, contact_email,
         role_label, request_type, status, reason
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        row.id,
        row.requestCode,
        school?.id ?? null,
        dbUserId,
        row.schoolCode || null,
        row.identifier || null,
        row.contactEmail || null,
        row.roleLabel || null,
        row.requestType || "erasure",
        row.status || "pending",
        row.reason || null,
      ],
    );
    return inserted;
  }

  async getPrivacyRequest(requestId) {
    await this.init();
    const key = String(requestId ?? "").trim();
    if (!key) return null;
    // id est uuid : comparer en texte évite l'erreur PG « uuid = text » (500)
    // quand le client passe un request_code (PRV-…) ou un identifiant mixte.
    return this.one(
      "SELECT * FROM privacy_requests WHERE id::text = $1 OR request_code = $1",
      [key],
    );
  }

  async listPrivacyRequests({ schoolCode, status } = {}) {
    await this.init();
    const school = schoolCode ? await this.getSchoolByCode(schoolCode) : null;
    if (schoolCode && !school) return [];
    const params = [];
    const clauses = [];
    if (school) {
      params.push(school.id);
      clauses.push(`school_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.all(
      `SELECT * FROM privacy_requests ${where} ORDER BY created_at DESC LIMIT 200`,
      params,
    );
  }

  async getPlatformPrivacyRequestCounts() {
    await this.init();
    const row = await this.one(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'processed')::int AS processed,
         COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
       FROM privacy_requests`,
    );
    return {
      total: Number(row?.total) || 0,
      pending: Number(row?.pending) || 0,
      processed: Number(row?.processed) || 0,
      rejected: Number(row?.rejected) || 0,
    };
  }

  async createTrialAccessRequest(row) {
    await this.init();
    const { randomUUID } = require("node:crypto");
    const publicRef = row.publicRef || `TRIAL-${randomUUID().slice(0, 8).toUpperCase()}`;
    const inserted = await this.one(
      `INSERT INTO trial_access_requests (
         public_ref, requester_name, role, school_name, country_iso, city, phone, email,
         student_band, status, consent_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        publicRef,
        row.requesterName || "",
        row.role || "",
        row.schoolName || "",
        row.countryIso || "",
        row.city || null,
        row.phone || null,
        row.email || "",
        row.studentBand || null,
        row.status || "nouvelle",
        row.consentAt || new Date().toISOString(),
      ],
    );
    return mapTrialAccessRequest(inserted);
  }

  async findOpenTrialRequest(email, schoolName) {
    await this.init();
    const row = await this.one(
      `SELECT * FROM trial_access_requests
       WHERE lower(email) = lower($1)
         AND lower(school_name) = lower($2)
         AND status IN ('nouvelle', 'contactee', 'qualifiee', 'essai_active')
       ORDER BY created_at DESC
       LIMIT 1`,
      [String(email ?? "").trim(), String(schoolName ?? "").trim()],
    );
    return mapTrialAccessRequest(row);
  }

  async listTrialAccessRequests() {
    await this.init();
    const rows = await this.all(
      `SELECT * FROM trial_access_requests ORDER BY created_at DESC LIMIT 500`,
    );
    return rows.map(mapTrialAccessRequest);
  }

  async executePrivacyErasure({ requestId, actorUserId, userId, identifier, schoolCode }) {
    await this.init();
    let dbUserId = await this.resolveDbUserId(userId);
    if (!dbUserId && identifier) {
      dbUserId = await this.resolveDbUserId(identifier);
    }
    if (!dbUserId && identifier) {
      const ident = String(identifier).trim();
      const school = schoolCode ? await this.getSchoolByCode(schoolCode) : null;
      const row = await this.one(
        `SELECT id FROM users
         WHERE (user_code = $1 OR LOWER(TRIM(COALESCE(email, ''))) = LOWER($1) OR phone = $1)
           AND ($2::uuid IS NULL OR school_id = $2)
         LIMIT 1`,
        [ident, school?.id ?? null],
      );
      dbUserId = row?.id ?? null;
    }
    let sessionsRevoked = 0;
    if (dbUserId) {
      sessionsRevoked = await this.revokeAllSessionsForUser(dbUserId, "privacy_erasure");
      await this.query(
        `UPDATE users
         SET status = 'deleted',
             email = NULL,
             phone = NULL,
             password_hash = NULL,
             pin_hash = NULL,
             first_name = 'Anonymisé',
             last_name = 'Anonymisé',
             must_change_password = TRUE,
             updated_at = NOW()
         WHERE id = $1`,
        [dbUserId],
      );
      try {
        await this.query(
          `UPDATE mobile_push_devices SET revoked_at = NOW(), updated_at = NOW()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [dbUserId],
        );
      } catch {
        /* table optionnelle selon le boot */
      }
      try {
        const { deletePreferencesForUser } = require("../lib/communicationsPreferences");
        await deletePreferencesForUser(this, dbUserId);
      } catch {
        /* table optionnelle selon le boot */
      }
    }
    const actorId = actorUserId ? await this.resolveDbUserId(actorUserId) : null;
    const request = await this.one(
      `UPDATE privacy_requests
       SET status = 'processed', actor_user_id = $2, processed_at = NOW(), updated_at = NOW(),
           user_id = COALESCE(user_id, $3)
       WHERE id = $1
       RETURNING *`,
      [requestId, actorId, dbUserId],
    );
    await this.recordAudit({
      schoolCode,
      userId: actorUserId,
      action: "privacy_erasure",
      entityType: "user",
      entityId: String(dbUserId ?? identifier ?? requestId),
      newValue: { requestId, sessionsRevoked, schoolRecordsRetained: true },
    });
    return { request, sessionsRevoked, accountAnonymized: Boolean(dbUserId) };
  }

  async purgeRetention({ now, sessionsCutoff, pushDevicesCutoff, pushReceiptsCutoff }) {
    await this.init();
    let sessionsDeleted = 0;
    let pushDevicesRevoked = 0;
    let pushReceiptsDeleted = 0;
    if (sessionsCutoff) {
      const sessions = await this.query(
        `DELETE FROM sessions
         WHERE expires_at < $1
           AND (revoked_at IS NOT NULL OR expires_at < $2)`,
        [sessionsCutoff, now],
      );
      sessionsDeleted = sessions.rowCount ?? 0;
    }
    if (pushDevicesCutoff) {
      try {
        const devices = await this.query(
          `UPDATE mobile_push_devices
           SET revoked_at = COALESCE(revoked_at, $1), updated_at = $1
           WHERE revoked_at IS NULL AND last_seen_at < $2`,
          [now, pushDevicesCutoff],
        );
        pushDevicesRevoked = devices.rowCount ?? 0;
      } catch {
        pushDevicesRevoked = 0;
      }
    }
    if (pushReceiptsCutoff) {
      try {
        const receipts = await this.query(
          `DELETE FROM mobile_push_receipts WHERE expires_at < $1 OR created_at < $1`,
          [pushReceiptsCutoff],
        );
        pushReceiptsDeleted = receipts.rowCount ?? 0;
      } catch {
        pushReceiptsDeleted = 0;
      }
    }
    return { sessionsDeleted, pushDevicesRevoked, pushReceiptsDeleted };
  }

  async recordAudit(
    { schoolCode, userId, action, entityType, entityId, oldValue, newValue, ipAddress, userAgent },
    tx = null,
  ) {
    await this.init();
    if (!String(action ?? "").trim()) {
      const error = new Error("audit_logs.action is required");
      error.code = "AUDIT_ACTION_REQUIRED";
      error.statusCode = 500;
      throw error;
    }
    const executor = tx && typeof tx.query === "function" ? tx : this;
    const school = schoolCode && schoolCode !== "*" ? await this.getSchoolByCode(schoolCode) : null;
    const dbUserId = await this.resolveDbUserId(userId);
    await executor.query(
      `INSERT INTO audit_logs (school_id, user_id, action, entity_type, entity_id, old_value, new_value, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        school?.id ?? null,
        dbUserId,
        action,
        entityType,
        entityId ?? null,
        oldValue ? JSON.stringify(oldValue) : null,
        newValue ? JSON.stringify(newValue) : null,
        ipAddress ?? "",
        userAgent ?? "",
      ],
    );
  }

  async listSchoolAuditSummaries({ schoolCode, action, entityType, from, to, limit = 50, offset = 0 } = {}) {
    await this.init();
    const jwtSchool = String(schoolCode ?? "").trim().toUpperCase();
    if (!jwtSchool || jwtSchool === "*") return [];
    const school = await this.getSchoolByCode(jwtSchool);
    if (!school?.id) return [];

    const filters = ["a.school_id = $1"];
    const params = [school.id];
    if (action) {
      params.push(action);
      filters.push(`a.action = $${params.length}`);
    }
    if (entityType) {
      params.push(entityType);
      filters.push(`a.entity_type = $${params.length}`);
    }
    if (from) {
      params.push(from);
      filters.push(`a.created_at >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      filters.push(`a.created_at <= $${params.length}`);
    }
    params.push(Math.min(Math.max(Number(limit) || 50, 1), 100));
    const limitIdx = params.length;
    params.push(Math.max(0, Number(offset) || 0));
    const offsetIdx = params.length;

    const rows = await this.all(
      `SELECT a.id, a.action, a.entity_type, a.entity_id, a.created_at,
              u.first_name, u.last_name
       FROM audit_logs a
       INNER JOIN schools s ON s.id = a.school_id
       LEFT JOIN users u ON u.id = a.user_id
       WHERE ${filters.join(" AND ")}
       ORDER BY a.created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params,
    );

    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      actor: [row.first_name, row.last_name].filter(Boolean).join(" ") || "Système",
      createdAt: row.created_at,
    }));
  }

  async getAuditLogs({ schoolCode, userId, action, actions, from, to, limit = 100, offset = 0 } = {}) {
    await this.init();
    const filters = [];
    const params = [];
    const addFilter = (sql, value) => {
      params.push(value);
      filters.push(sql.replace("?", `$${params.length}`));
    };

    if (schoolCode) addFilter("s.school_code = ?", schoolCode);
    if (userId) addFilter("a.user_id = ?", userId);
    if (action) addFilter("a.action = ?", action);
    if (Array.isArray(actions) && actions.length) {
      params.push(actions);
      filters.push(`a.action = ANY($${params.length}::text[])`);
    }
    if (from) addFilter("a.created_at >= ?", from);
    if (to) addFilter("a.created_at <= ?", to);

    params.push(Math.min(Number(limit) || 100, 500));
    const limitIdx = params.length;
    params.push(Math.max(0, Number(offset) || 0));
    const offsetIdx = params.length;
    const rows = await this.all(
      `SELECT a.*, s.school_code, u.user_code, u.first_name, u.last_name
       FROM audit_logs a
       LEFT JOIN schools s ON s.id = a.school_id
       LEFT JOIN users u ON u.id = a.user_id
       ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
       ORDER BY a.created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params
    );

    return rows.map((row) => ({
      id: row.id,
      schoolCode: row.school_code,
      userId: row.user_id,
      userCode: row.user_code,
      actor: [row.first_name, row.last_name].filter(Boolean).join(" ") || row.user_code || "system",
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      oldValue: row.old_value,
      newValue: row.new_value,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      createdAt: row.created_at,
      date: this.formatDate(row.created_at),
    }));
  }

  async getBackOfficeState() {
    // LOT 8 — plus de lecture du snapshot JSON global.
    return null;
  }

  async saveBackOfficeState(_payload) {
    // LOT 8 — écriture snapshot interdite ; compatibilité tests internes uniquement.
    const { createBackOfficeStateWriteRemovedError } = require("../lib/backofficeStateRemoval");
    throw createBackOfficeStateWriteRemovedError();
  }

  async getAcademicConfig(schoolCode) {
    await this.init();
    return this.getResidualStore().getAcademicConfig(schoolCode);
  }

  async saveAcademicConfig(schoolCode, config, tx = null) {
    await this.init();
    return this.getResidualStore().saveAcademicConfig(schoolCode, config, tx);
  }

  async touchUserLastLogin(lookupKeys = []) {
    await this.init();
    const keys = (Array.isArray(lookupKeys) ? lookupKeys : [lookupKeys])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean);
    for (const key of keys) {
      await this.query(
        `UPDATE users
         SET last_login_at = NOW(), updated_at = NOW()
         WHERE id::text = $1 OR user_code = $1`,
        [key],
      );
    }
    this.cachedDataset = null;
  }

  async resetUserPassword(userRef, temporaryPassword) {
    await this.init();
    const secretHash = hashSecret(temporaryPassword);
    const lookupKeys = (Array.isArray(userRef) ? userRef : [userRef])
      .map(normalizeUserLookup)
      .filter(Boolean);

    for (const key of lookupKeys) {
      const updated = await this.one(
        `UPDATE users
         SET password_hash = $1, pin_hash = $1, must_change_password = TRUE, updated_at = NOW()
         WHERE id::text = $2 OR user_code = $2
         RETURNING *`,
        [secretHash, key],
      );
      if (updated) {
        this.cachedDataset = null;
        const schoolRows = await this.all(`
          SELECT s.*, c.name AS country_name, c.iso_code
          FROM schools s
          LEFT JOIN countries c ON c.id = s.country_id
        `);
        const schoolByCode = new Map(schoolRows.map((school) => [school.school_code, school]));
        const row = await this.one(
          `SELECT u.*, s.school_code
           FROM users u
           LEFT JOIN schools s ON s.id = u.school_id
           WHERE u.id = $1`,
          [updated.id],
        );
        return this.mapUser(row, schoolByCode);
      }
    }

    const error = new Error("Utilisateur introuvable");
    error.statusCode = 404;
    throw error;
  }

  async changeUserPassword(userRef, newPassword) {
    await this.init();
    const secretHash = hashSecret(newPassword);
    const lookupKeys = (Array.isArray(userRef) ? userRef : [userRef])
      .map(normalizeUserLookup)
      .filter(Boolean);

    for (const key of lookupKeys) {
      const updated = await this.one(
        `UPDATE users
         SET password_hash = $1, pin_hash = $1, must_change_password = FALSE, updated_at = NOW()
         WHERE id::text = $2 OR user_code = $2
         RETURNING *`,
        [secretHash, key],
      );
      if (updated) {
        this.cachedDataset = null;
        const row = await this.one(
          `SELECT u.*, s.school_code
           FROM users u
           LEFT JOIN schools s ON s.id = u.school_id
           WHERE u.id = $1`,
          [updated.id],
        );
        return this.mapUser(row, new Map());
      }
    }

    const error = new Error("Utilisateur introuvable");
    error.statusCode = 404;
    throw error;
  }

  /**
   * D3.6b — Upsert note canonique : clé (school_id, evaluation_id, student_id) + version.
   */
  async upsertGrade(payload, principal = {}, options = {}) {
    // RBAC-PROFILS-01 / S2 : droits et portée relus sous verrou dans la transaction
    // d'écriture (retrait de rôle, de permission ou d'affectation concurrent sérialisé).
    const { revalidateOperationScopeInTransaction } = require("../lib/operationScope");
    principal = await revalidateOperationScopeInTransaction(this, principal);
    const {
      toGradeStatus,
      validateGradeContract,
      fromGradeStatus,
    } = require("../lib/gradesCanonical");
    const { assertNoteOptimisticLock, noteVersion } = require("../lib/noteConcurrency");

    const evaluationKey = String(payload.evaluationId ?? "").trim();
    if (!evaluationKey) {
      const error = new Error("evaluation_id obligatoire pour une note");
      error.statusCode = 400;
      throw error;
    }

    const evaluationLookupSchool =
      String(payload.schoolCode ?? "").trim() || String(principal?.schoolCode ?? "").trim();
    const evaluation = await this.resolveEvaluationRow(evaluationKey, evaluationLookupSchool);
    if (!evaluation) {
      const scopedSchool =
        evaluationLookupSchool && evaluationLookupSchool !== "*"
          ? await this.getSchoolByCode(evaluationLookupSchool)
          : null;
      if (scopedSchool) {
        const foreign = await this.findForeignEvaluationRow(evaluationKey, scopedSchool.id);
        if (foreign) {
          const denied = new Error("Accès refusé: établissement hors périmètre.");
          denied.statusCode = 403;
          throw denied;
        }
      }
      const error = new Error("Evaluation introuvable");
      error.statusCode = 404;
      throw error;
    }

    const { assertEvaluationAllowsGradeEntry, assertStudentEnrolledInEvaluationClass, gradeActionAuthority, assertGradeActionScope, assertTeacherGradeMutationPermission, teacherRoleCarriesGradeWrite, isTeacherPrincipal } = require("../lib/evaluationGradeEntry");
    if (!options.allowUnvalidatedEvaluation) {
      assertEvaluationAllowsGradeEntry(evaluation);
    }

    const gradeStatus = toGradeStatus(
      payload.gradeStatus ?? payload.status,
      payload.value != null && payload.value !== "",
    );
    const maxScore = Number(payload.scale ?? evaluation.max_score ?? 20);
    const coefficient = Number(
      payload.evaluationCoefficient ?? evaluation.coefficient ?? payload.coefficient ?? 1,
    );
    const scoreRaw = gradeStatus === "graded" ? payload.value ?? payload.score : null;
    const contractError = validateGradeContract({
      status: gradeStatus,
      score: scoreRaw,
      maxScore,
      coefficient,
    });
    if (contractError) {
      const error = new Error(contractError);
      error.statusCode = 400;
      throw error;
    }
    const score = gradeStatus === "graded" ? Number(scoreRaw) : null;

    // HOTFIX-PRE-E1-01 : résolution par identifiants stables (+ matérialisation BO), jamais par nom.
    const evaluationSchool = await this.one(`SELECT school_code FROM schools WHERE id = $1`, [
      evaluation.school_id,
    ]);
    const principalSchool = String(principal?.schoolCode ?? "")
      .trim()
      .toUpperCase();
    const lookupSchoolCode =
      principalSchool && principalSchool !== "*"
        ? principalSchool
        : String(evaluationSchool?.school_code ?? "").trim().toUpperCase();
    const student = await this.resolveStudentForGrade(payload.studentId, lookupSchoolCode);
    if (!student) {
      const error = new Error("Eleve introuvable");
      error.statusCode = 404;
      throw error;
    }
    if (String(student.school_id) !== String(evaluation.school_id)) {
      const error = new Error("L'élève et l'évaluation doivent appartenir au même établissement.");
      error.statusCode = 400;
      throw error;
    }
    assertStudentEnrolledInEvaluationClass(student, evaluation);

    // HOTFIX-PRE-E1-02 : gardes enseignant — établissement + classe + matière/affectation.
    // Ne pas affaiblir le RBAC.
    // Audit causalité (SOMAFRIK_AUTHZ_TRACE=1) : tracer la source réelle d'autorisation.
    const {
      isEnabled: authzTraceEnabled,
      createNotesAuthzTrace,
      pushStep,
      finalizeTrace,
      persistTrace,
    } = require("../lib/notesAuthzTrace");
    const authzTrace = authzTraceEnabled()
      ? createNotesAuthzTrace({ principal, payload })
      : null;
    this._activeNotesAuthzTrace = authzTrace;
    let classAccessVia = null;
    let evaluationAccessVia = null;
    // S2-FIX-01 : préparer les gardes Enseignant sans décider l'autorisation.
    // Les lectures FOR SHARE des affectations précèdent le verrou de la note
    // (comptes → RBAC → affectations → note). Un échec n'est opposable que si
    // l'action réelle, déterminée sous verrou, relève de la portée Enseignant.
    const { operationScopeOf } = require("../lib/operationScope");
    const hasOperationScope = Boolean(operationScopeOf(principal));
    const teacherCandidate = hasOperationScope
      ? teacherRoleCarriesGradeWrite(principal)
      : isTeacherPrincipal(principal);
    let classAccess = false;
    let evaluationAccess = false;
    if (teacherCandidate) {
      if (!options.allowMissingTeacher) {
        classAccess = await this.teacherCanAccessStudentClass(principal, student, { force: true });
        classAccessVia = this._lastTeacherClassAccessVia ?? (classAccess ? "unknown" : null);
      }
      // L'attribution de l'auteur sur le parcours établissement peut aussi
      // nécessiter de prouver l'affectation, mais ne confère aucun droit.
      if (classAccess || (hasOperationScope && !this.extractExplicitTeacherKey(payload))) {
        evaluationAccess = await this.teacherCanAccessEvaluation(principal, evaluation, student, { force: true });
        evaluationAccessVia = this._lastTeacherEvaluationAccessVia ?? (evaluationAccess ? "unknown" : null);
      }
    }

    // Verrou optimiste atomique : la note existante est verrouillée jusqu'à la fin de la
    // transaction (pedagogyService.upsertGrade) ; un upsert concurrent attend, relit la version
    // à jour et reçoit 409 au lieu d'écraser silencieusement (perte de mise à jour).
    // RBAC-PROFILS-01 / S2 : verrou pris après les affectations et avant
    // la décision d'autorisation pour connaître l'action réelle.
    const existing = await this.one(
      `SELECT * FROM grades
       WHERE school_id = $1 AND evaluation_id = $2 AND student_id = $3
       LIMIT 1
       FOR UPDATE`,
      [evaluation.school_id, evaluation.id, student.id],
    );
    if (!existing && isUuid(payload.id)) {
      // S2-FIX-03 : identifiant fourni par le client, jamais une autorité. La recherche est
      // bornée à l'établissement de l'évaluation ; une note de cet établissement qui n'est pas
      // celle de l'élève et de l'évaluation ciblés (sinon trouvée ci-dessus) est refusée,
      // sans écriture. Hors établissement : identifiant ignoré (aucune fuite d'existence).
      const foreignTarget = await this.one(
        "SELECT id FROM grades WHERE id = $1 AND school_id = $2 FOR UPDATE",
        [payload.id, evaluation.school_id],
      );
      if (foreignTarget) {
        const error = new Error("La note désignée n'appartient pas à cet élève et à cette évaluation.");
        error.statusCode = 409;
        error.code = "GRADE_TARGET_MISMATCH";
        throw error;
      }
    }

    // S2 (D5, revue CTO S2-FIX-01) : gardes d'affectation décidées par les seuls rôles qui
    // détiennent l'action réelle (CREATE : première saisie ; UPDATE : modification). Sans
    // détenteur ("denied") : refus par assertGradeActionScope ci-dessous, avant toute écriture.
    const teacherGates = gradeActionAuthority(principal, existing) === "assigned";
    if (teacherGates && !options.allowMissingTeacher) {
      const principalSchool = String(principal.schoolCode ?? "")
        .trim()
        .toUpperCase();
      pushStep(authzTrace, {
        gate: "school_scope",
        principalSchool,
        lookupSchoolCode,
      });
      if (
        principalSchool &&
        principalSchool !== "*" &&
        lookupSchoolCode &&
        principalSchool !== lookupSchoolCode
      ) {
        const denied = finalizeTrace(authzTrace, {
          allowed: false,
          denyReason: "school_mismatch",
        });
        this.lastNotesAuthzTrace = denied;
        persistTrace(denied);
        this._activeNotesAuthzTrace = null;
        const error = new Error("Accès refusé: établissement hors périmètre.");
        error.statusCode = 403;
        throw error;
      }
      pushStep(authzTrace, { gate: "school_scope", result: "pass" });
      pushStep(authzTrace, {
        gate: "student_class",
        result: classAccess ? "allow" : "deny",
        via: classAccessVia,
      });
      if (!classAccess) {
        const denied = finalizeTrace(authzTrace, {
          allowed: false,
          denyReason: "student_class",
        });
        this.lastNotesAuthzTrace = denied;
        persistTrace(denied);
        this._activeNotesAuthzTrace = null;
        const error = new Error("Accès refusé: élève hors classe affectée.");
        error.statusCode = 403;
        throw error;
      }
      pushStep(authzTrace, {
        gate: "evaluation_subject",
        result: evaluationAccess ? "allow" : "deny",
        via: evaluationAccessVia,
      });
      if (!evaluationAccess) {
        const denied = finalizeTrace(authzTrace, {
          allowed: false,
          denyReason: "evaluation_subject",
        });
        this.lastNotesAuthzTrace = denied;
        persistTrace(denied);
        this._activeNotesAuthzTrace = null;
        const error = new Error("Accès refusé: cours non affecté.");
        error.statusCode = 403;
        throw error;
      }
      const grantedBy = `class:${classAccessVia}+evaluation:${evaluationAccessVia}`;
      const allowed = finalizeTrace(authzTrace, { allowed: true, grantedBy });
      this.lastNotesAuthzTrace = allowed;
      persistTrace(allowed);
      this._activeNotesAuthzTrace = null;
    } else if (authzTrace) {
      const skipped = finalizeTrace(authzTrace, {
        allowed: true,
        grantedBy: "non_teacher_or_allowMissingTeacher",
      });
      this.lastNotesAuthzTrace = skipped;
      persistTrace(skipped);
      this._activeNotesAuthzTrace = null;
    }

    // Lot 2 — auteur pédagogique déterministe (jamais inventé via created_at / premier de l'école).
    // Rôle d'abord : admin/direction exige TOUJOURS une clé explicite (même si evaluation.teacher_id).
    // Enseignant : résolution par affectation ; evaluation.teacher_id reste source déterministe si déjà présent.
    const teacherSession = teacherGates;
    let teacherId = null;
    if (!teacherSession) {
      const explicitKey = this.extractExplicitTeacherKey(payload);
      // RBAC-PROFILS-01 / S2 : autorisation déjà acquise par un rôle de portée établissement.
      // Auteur seulement : sans clé explicite, l'acteur est l'auteur si son propre rôle
      // Enseignant porte l'écriture des notes et l'affecte à ce cours (indépendant de l'ordre
      // des rôles ; n'élargit aucune autorisation).
      const selfTeacherId =
        !explicitKey &&
        hasOperationScope &&
        teacherCandidate &&
        evaluationAccess
          ? await this.resolveTeacherPgIdForPrincipal(principal, evaluation.school_id)
          : null;
      if (!explicitKey && !selfTeacherId) {
        throw this.teacherUnresolvedError(
          "GRADE_TEACHER_UNRESOLVED",
          "Clé enseignant explicite requise pour attribuer une note (admin/direction).",
        );
      }
      const explicitTeacher = selfTeacherId
        ? { id: selfTeacherId }
        : await this.resolveUniqueTeacherInSchool(evaluation.school_id, explicitKey);
      if (!explicitTeacher) {
        throw this.teacherUnresolvedError(
          "GRADE_TEACHER_UNRESOLVED",
          "Enseignant introuvable ou ambigu pour la note.",
        );
      }
      if (
        evaluation.teacher_id &&
        String(evaluation.teacher_id) !== String(explicitTeacher.id)
      ) {
        throw this.teacherUnresolvedError(
          "GRADE_TEACHER_UNRESOLVED",
          "Clé enseignant divergente de l'enseignant de l'évaluation.",
        );
      }
      teacherId = explicitTeacher.id;
    } else {
      const sessionTeacherId = await this.resolveTeacherPgIdForPrincipal(principal, evaluation.school_id);
      if (!sessionTeacherId) {
        throw this.teacherUnresolvedError(
          "GRADE_TEACHER_UNRESOLVED",
          "Enseignant introuvable ou ambigu pour la note.",
        );
      }
      teacherId = sessionTeacherId;
    }

    assertTeacherGradeMutationPermission(principal, existing);
    assertGradeActionScope(principal, existing, {
      teacherGatesPassed: teacherGates && !options.allowMissingTeacher,
    });

    if (existing) {
      assertNoteOptimisticLock(
        { version: existing.version ?? 1 },
        payload.version ?? payload.expectedVersion,
      );
      const nextVersion = noteVersion(existing) + 1;
      await this.query(
        `UPDATE grades
         SET score = $1,
             max_score = $2,
             coefficient = $3,
             teacher_id = $4,
             grade_type = $5,
             comment = $6,
             grade_status = $7,
             evaluation_id = $8,
             class_id = $9,
             subject_id = $10,
             term_id = $11,
             version = $12,
             updated_by = $13,
             updated_at = NOW()
         WHERE id = $14`,
        [
          score,
          maxScore,
          coefficient,
          teacherId,
          toDbEvaluationType(payload.evaluationType ?? evaluation.evaluation_type),
          payload.comment ?? "",
          gradeStatus,
          evaluation.id,
          evaluation.class_id,
          evaluation.subject_id,
          evaluation.term_id,
          nextVersion,
          isUuid(principal.sub) ? principal.sub : null,
          existing.id,
        ],
      );
      if (!options.skipCacheClear) this.cachedDataset = null;
      return this.getGradeById(existing.id);
    }

    const inserted = await this.one(
      `INSERT INTO grades (
         school_id, student_id, class_id, subject_id, teacher_id, term_id, evaluation_id,
         grade_type, score, max_score, coefficient, comment, grade_status, version, created_by, updated_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$14)
       RETURNING id`,
      [
        evaluation.school_id,
        student.id,
        evaluation.class_id,
        evaluation.subject_id,
        teacherId,
        evaluation.term_id,
        evaluation.id,
        toDbEvaluationType(payload.evaluationType ?? evaluation.evaluation_type),
        score,
        maxScore,
        coefficient,
        payload.comment ?? "",
        gradeStatus,
        isUuid(principal.sub) ? principal.sub : null,
      ],
    );
    if (!options.skipCacheClear) this.cachedDataset = null;
    const mapped = await this.getGradeById(inserted.id);
    return mapped ?? {
      id: inserted.id,
      evaluationId: evaluation.legacy_json_id || evaluation.id,
      studentId: student.student_code,
      gradeStatus: fromGradeStatus(gradeStatus),
      value: score,
      scale: maxScore,
      version: 1,
    };
  }

  async resolveEvaluationRow(evaluationKey, schoolCode, options = {}) {
    const key = String(evaluationKey ?? "").trim();
    if (!key) return null;

    const scoped = Boolean(schoolCode && schoolCode !== "*");
    let schoolId = null;
    if (scoped) {
      const school = await this.getSchoolByCode(schoolCode);
      if (!school) return null;
      schoolId = school.id;
    }

    if (isUuid(key)) {
      if (schoolId) {
        return this.one("SELECT * FROM evaluations WHERE id = $1 AND school_id = $2", [key, schoolId]);
      }
      return this.one("SELECT * FROM evaluations WHERE id = $1", [key]);
    }

    if (schoolId) {
      return this.one(
        `SELECT * FROM evaluations WHERE school_id = $1 AND legacy_json_id = $2 LIMIT 1`,
        [schoolId, key],
      );
    }

    if (options.allowGlobalLegacyFallback === true) {
      return this.one(`SELECT * FROM evaluations WHERE legacy_json_id = $1 LIMIT 1`, [key]);
    }

    return null;
  }

  async findForeignEvaluationRow(evaluationKey, schoolId) {
    const key = String(evaluationKey ?? "").trim();
    if (!key || !schoolId) return null;
    if (isUuid(key)) {
      return this.one("SELECT * FROM evaluations WHERE id = $1 AND school_id <> $2 LIMIT 1", [
        key,
        schoolId,
      ]);
    }
    return this.one(
      `SELECT * FROM evaluations WHERE legacy_json_id = $1 AND school_id <> $2 LIMIT 1`,
      [key, schoolId],
    );
  }

  async findSubjectByNormalizedName(schoolId, subjectName) {
    const { normalizeText } = require("../lib/evaluationAttachment");
    const target = normalizeText(subjectName);
    if (!target) return null;
    const exact = await this.one(
      `SELECT *
       FROM subjects
       WHERE school_id = $1
         AND (
           LOWER(TRIM(name)) = LOWER(TRIM($2))
           OR LOWER(TRIM(subject_code)) = LOWER(TRIM($2))
         )
       ORDER BY created_at DESC
       LIMIT 1`,
      [schoolId, String(subjectName ?? "").trim()],
    );
    if (exact) return exact;
    const rows = await this.all(`SELECT * FROM subjects WHERE school_id = $1`, [schoolId]);
    return (
      rows.find(
        (row) =>
          normalizeText(row.name) === target || normalizeText(row.subject_code) === target,
      ) ?? null
    );
  }

  async findClassByNormalizedName(schoolId, className) {
    const { normalizeText } = require("../lib/evaluationAttachment");
    const target = normalizeText(className);
    if (!target) return null;
    const exact = await this.one(
      `SELECT *
       FROM classes
       WHERE school_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))
       ORDER BY created_at DESC
       LIMIT 1`,
      [schoolId, String(className ?? "").trim()],
    );
    if (exact) return exact;
    const rows = await this.all(`SELECT * FROM classes WHERE school_id = $1`, [schoolId]);
    return rows.find((row) => normalizeText(row.name) === target) ?? null;
  }

  async ensureSubjectForSchool(schoolId, subjectName, context = {}) {
    const normalizedName = String(subjectName ?? "").trim();
    if (!normalizedName) return null;

    const existing = await this.findSubjectByNormalizedName(schoolId, normalizedName);
    if (existing) return existing;

    const { matchByNormalizedName } = require("../lib/evaluationAttachment");
    const state = (await this.getBackOfficeState()) ?? {};
    const fromContext =
      matchByNormalizedName(context.subjects, normalizedName) ||
      matchByNormalizedName(context.courses, normalizedName) ||
      matchByNormalizedName(state.subjects, normalizedName) ||
      matchByNormalizedName(state.courses, normalizedName);

    const school = await this.one(`SELECT school_code FROM schools WHERE id = $1`, [schoolId]);
    const subjectCode = String(
      fromContext?.code ??
        fromContext?.subjectCode ??
        fromContext?.publicId ??
        fromContext?.id ??
        `${String(school?.school_code ?? schoolId).trim().toUpperCase()}-SUB-${normalizedName
          .replace(/\s+/g, "-")
          .toUpperCase()
          .slice(0, 24)}`,
    )
      .trim()
      .toUpperCase();

    return this.one(
      `INSERT INTO subjects (school_id, subject_code, name, coefficient, level, description, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       ON CONFLICT (school_id, subject_code) DO UPDATE SET
         name = EXCLUDED.name,
         coefficient = EXCLUDED.coefficient,
         updated_at = NOW()
       RETURNING *`,
      [
        schoolId,
        subjectCode,
        String(fromContext?.name ?? normalizedName).trim(),
        Number(fromContext?.coefficient ?? 1),
        String(fromContext?.level ?? "Tous niveaux").trim(),
        String(fromContext?.description ?? "").trim(),
      ],
    );
  }

  async upsertEvaluationFromLegacy(evaluation = {}, options = {}) {
    const {
      toEvaluationStatus,
      validateEvaluationContract,
    } = require("../lib/gradesCanonical");
    const { resolveEvaluationAttachments } = require("../lib/evaluationAttachment");
    const { asTrimmed, createPedagogyError, PEDAGOGY_ERROR } = require("../lib/pedagogyManagement");

    // RBAC-PROFILS-01 / S2 : droits et portée relus sous verrou dans la transaction d'écriture.
    const { revalidateOperationScopeInTransaction } = require("../lib/operationScope");
    const principal = options.principal
      ? await revalidateOperationScopeInTransaction(this, options.principal)
      : options.principal;
    if (principal) {
      const tenantCode = asTrimmed(principal.schoolCode).toUpperCase();
      if (!tenantCode || tenantCode === "*") {
        throw createPedagogyError(400, "Établissement requis.", PEDAGOGY_ERROR.TENANT_MISMATCH);
      }
      evaluation = { ...evaluation, schoolCode: tenantCode };
    }

    const legacyId = String(evaluation.id ?? evaluation.legacy_json_id ?? "").trim();
    const context = options.context ?? {};
    const ensure = options.ensure !== false;
    const scopedSchoolCode = asTrimmed(evaluation.schoolCode).toUpperCase();
    const schoolRecord = scopedSchoolCode ? await this.getSchoolByCode(scopedSchoolCode) : null;
    if (principal && !schoolRecord) {
      throw createPedagogyError(404, "Établissement introuvable.", PEDAGOGY_ERROR.TENANT_MISMATCH);
    }

    let existing = null;
    if (legacyId && scopedSchoolCode) {
      existing = await this.resolveEvaluationRow(legacyId, scopedSchoolCode);
      if (!existing && principal && schoolRecord) {
        const foreign = await this.findForeignEvaluationRow(legacyId, schoolRecord.id);
        if (foreign) {
          throw createPedagogyError(404, "Évaluation introuvable.", PEDAGOGY_ERROR.EVALUATION_NOT_FOUND);
        }
      }
    }
    if (!existing && isUuid(evaluation.id) && schoolRecord) {
      existing = await this.one("SELECT * FROM evaluations WHERE id = $1 AND school_id = $2", [
        evaluation.id,
        schoolRecord.id,
      ]);
      if (!existing && principal) {
        const foreign = await this.findForeignEvaluationRow(evaluation.id, schoolRecord.id);
        if (foreign) {
          throw createPedagogyError(404, "Évaluation introuvable.", PEDAGOGY_ERROR.EVALUATION_NOT_FOUND);
        }
      }
    }

    if (options.requireExisting && !existing) {
      throw createPedagogyError(404, "Évaluation introuvable.", PEDAGOGY_ERROR.EVALUATION_NOT_FOUND);
    }

    if (existing && principal && schoolRecord && String(existing.school_id) !== String(schoolRecord.id)) {
      throw createPedagogyError(403, "Accès refusé : évaluation hors périmètre.", PEDAGOGY_ERROR.TENANT_MISMATCH);
    }

    let attachmentEvaluation = { ...evaluation };
    if (existing) {
      const refs = await this.one(
        `SELECT c.name AS class_name, sub.name AS subject_name, tm.name AS term_name, t.teacher_code
         FROM evaluations e
         JOIN classes c ON c.id = e.class_id
         JOIN subjects sub ON sub.id = e.subject_id
         JOIN terms tm ON tm.id = e.term_id
         LEFT JOIN teachers t ON t.id = e.teacher_id
         WHERE e.id = $1`,
        [existing.id],
      );
      // MONO-FIX-A4 : sans changement de classe demandé, l'évaluation garde son
      // class_id exact ; jamais de ré-identification par nom (homonymes).
      const classTouched = evaluationPatchTouches(evaluation, EVALUATION_CLASS_FIELDS);
      attachmentEvaluation = {
        ...attachmentEvaluation,
        ...(classTouched ? {} : { classId: existing.class_id, className: undefined, class_name: undefined }),
        subject:
          attachmentEvaluation.subject ??
          attachmentEvaluation.subjectName ??
          refs?.subject_name,
        period: attachmentEvaluation.period ?? refs?.term_name,
        teacherId: attachmentEvaluation.teacherId ?? refs?.teacher_code,
      };
    }

    const attachmentDeps = {
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        ensureSchool: ensure ? (code) => this.ensureSchoolFromBackOfficeRecord(code) : undefined,
        findClassById: (schoolId, id) =>
          this.one(`SELECT * FROM classes WHERE school_id = $1 AND (id::text = $2 OR class_code = $2) LIMIT 1`, [
            schoolId,
            id,
          ]),
        findClassByCode: (schoolId, code) =>
          this.one(
            `SELECT * FROM classes WHERE school_id = $1 AND LOWER(TRIM(class_code)) = LOWER(TRIM($2)) LIMIT 1`,
            [schoolId, code],
          ),
        // MONO-FIX-A4 : TOUS les homonymes (aucun « premier résultat » implicite).
        findClassesByName: async (schoolId, name) => {
          const { normalizeText } = require("../lib/evaluationAttachment");
          const target = normalizeText(name);
          if (!target) return [];
          const rows = await this.all(`SELECT * FROM classes WHERE school_id = $1 ORDER BY id`, [schoolId]);
          return rows.filter((row) => normalizeText(row.name) === target);
        },
        ensureClass: ensure
          ? async (schoolId, name) => {
              const classId = await this.ensureClassForSchool(schoolId, name);
              return classId
                ? this.one(`SELECT * FROM classes WHERE id = $1`, [classId])
                : null;
            }
          : undefined,
        findSubjectById: (schoolId, id) =>
          this.one(
            `SELECT * FROM subjects WHERE school_id = $1 AND (id::text = $2 OR subject_code = $2) LIMIT 1`,
            [schoolId, id],
          ),
        findSubjectByCode: (schoolId, code) =>
          this.one(
            `SELECT * FROM subjects WHERE school_id = $1 AND LOWER(TRIM(subject_code)) = LOWER(TRIM($2)) LIMIT 1`,
            [schoolId, code],
          ),
        findSubjectByName: (schoolId, name) => this.findSubjectByNormalizedName(schoolId, name),
        ensureSubject: ensure ? (schoolId, name) => this.ensureSubjectForSchool(schoolId, name, context) : undefined,
        getCurrentAcademicYear: ensure
          ? (schoolId) => this.getCurrentAcademicYear(schoolId)
          : (schoolId) => this.findOpenAcademicYear(schoolId),
        ensureAcademicYear: ensure ? (schoolId) => this.ensureCurrentAcademicYearForSchool(schoolId) : undefined,
        findTermByName: (academicYearId, name) =>
          this.one(
            `SELECT * FROM terms WHERE academic_year_id = $1 AND lower(btrim(name)) = lower(btrim($2)) LIMIT 1`,
            [academicYearId, name],
          ),
        ensureTerm: ensure
          ? async (academicYearId, name) =>
              (await this.one(
                `SELECT * FROM terms WHERE academic_year_id = $1 AND name = $2 LIMIT 1`,
                [academicYearId, name],
              )) ??
              (await this.one(
                `INSERT INTO terms (academic_year_id, name, status)
                 VALUES ($1, $2, 'open')
                 ON CONFLICT (academic_year_id, name) DO UPDATE SET name = EXCLUDED.name
                 RETURNING *`,
                [academicYearId, name],
              ))
          : undefined,
        findTeacherByCode: (schoolId, code) =>
          this.one(
            `SELECT * FROM teachers WHERE school_id = $1 AND (${sqlTeacherPublicCodeEquals("teachers", "$2")} OR id::text = $2) LIMIT 1`,
            [schoolId, code],
          ),
        ensureTeacher: ensure
          ? async (schoolId, code, ctx) => {
              const teachers = Array.isArray(ctx?.teachers) ? ctx.teachers : [];
              const state = (await this.getBackOfficeState()) ?? {};
              const boTeacher =
                teachers.find(
                  (row) =>
                    String(row.id ?? "").trim() === String(code) ||
                    String(row.publicId ?? "").trim() === String(code),
                ) ??
                (state.teachers ?? []).find(
                  (row) =>
                    String(row.id ?? "").trim() === String(code) ||
                    String(row.publicId ?? "").trim() === String(code),
                );
              if (!boTeacher) return null;
              if (
                String(boTeacher.id ?? "").trim() !== String(code) &&
                String(boTeacher.publicId ?? "").trim() !== String(code)
              ) {
                return null;
              }
              const schoolRow = await this.one(`SELECT school_code FROM schools WHERE id = $1`, [schoolId]);
              const materialized = await this.materializeBackOfficeTeacher(
                {
                  ...boTeacher,
                  schoolCode: boTeacher.schoolCode ?? schoolRow?.school_code,
                },
                ctx,
              );
              return materialized?.teacherId
                ? this.one(`SELECT * FROM teachers WHERE id = $1`, [materialized.teacherId])
                : null;
            }
          : undefined,
        findTeacherByExactAssignment: ensure
          ? (schoolId, classId, subjectId, preferredTeacherCode) => {
              if (!preferredTeacherCode) return null;
              return this.one(
                `SELECT t.*
                 FROM teachers t
                 JOIN teacher_assignments ta ON ta.teacher_id = t.id
                 WHERE t.school_id = $1
                   AND ${sqlTeacherPublicCodeEquals("t", "$2")}
                   AND ta.class_id = $3
                   AND ta.subject_id = $4
                   AND ta.status = 'active'
                 LIMIT 1`,
                [schoolId, preferredTeacherCode, classId, subjectId],
              );
            }
          : undefined,
    };

    const {
      school,
      schoolClass,
      subject,
      academicYear,
      term,
      teacher,
      periodName,
      schoolCode,
    } = await resolveEvaluationAttachments(attachmentEvaluation, attachmentDeps, {
        ensure,
        context,
        requireTeacher: options.requireTeacher === true,
      },
    );

    // academicYear / periodName reserved for term resolution side-effects above
    void academicYear;
    void periodName;

    const patchTouches = (keys) => evaluationPatchTouches(evaluation, keys);

    let maxScore;
    let coefficient;
    let status;
    let evaluationType;
    let evaluationTypeId;
    let evaluationDate;
    let active;
    let title;
    let classId;
    let subjectId;
    let termId;
    let teacherId;

    const typeFieldsTouched = patchTouches([
      "evaluationType",
      "type",
      "evaluation_type",
      "evaluationTypeId",
      "evaluation_type_id",
      "evaluationTypeCode",
    ]);

    const { resolveEvaluationTypeForWrite } = require("../lib/evaluationTypesService");
    const requireCanonicalType = Boolean(principal) && (!existing || typeFieldsTouched);
    const hasExplicitType = Boolean(
      asTrimmed(evaluation.evaluationTypeId) ||
        asTrimmed(evaluation.evaluation_type_id) ||
        asTrimmed(evaluation.evaluationType) ||
        asTrimmed(evaluation.type) ||
        asTrimmed(evaluation.evaluation_type) ||
        asTrimmed(evaluation.evaluationTypeCode),
    );
    let resolvedType = null;
    if (requireCanonicalType || typeFieldsTouched || !existing) {
      const lookupPayload = { ...evaluation };
      if (hasExplicitType || requireCanonicalType) {
        if (requireCanonicalType) {
          resolvedType = await resolveEvaluationTypeForWrite(this, school.id, lookupPayload, {
            required: true,
          });
        } else {
          try {
            resolvedType = await resolveEvaluationTypeForWrite(this, school.id, lookupPayload, {
              required: false,
            });
          } catch (_error) {
            resolvedType = null;
          }
        }
      }
    }

    if (existing) {
      maxScore = patchTouches(["scale", "max_score", "maxScore"])
        ? Number(evaluation.scale ?? evaluation.max_score ?? evaluation.maxScore ?? 20)
        : Number(existing.max_score ?? 20);
      coefficient = patchTouches(["coefficient"])
        ? Number(evaluation.coefficient ?? 1)
        : Number(existing.coefficient ?? 1);
      status = patchTouches(["status"])
        ? toEvaluationStatus(evaluation.status, String(existing.status ?? "draft"))
        : String(existing.status ?? "draft");
      evaluationType = resolvedType
        ? resolvedType.code
        : typeFieldsTouched
          ? toDbEvaluationType(evaluation.evaluationType ?? evaluation.type)
          : String(existing.evaluation_type ?? "devoir");
      evaluationTypeId = resolvedType
        ? resolvedType.id
        : typeFieldsTouched
          ? null
          : existing.evaluation_type_id ?? null;
      evaluationDate = patchTouches(["date", "evaluation_date"])
        ? this.parseDate(evaluation.date ?? evaluation.evaluation_date)
        : existing.evaluation_date ?? null;
      active = patchTouches(["active"]) ? evaluation.active !== false : existing.active !== false;
      title = patchTouches(["title"])
        ? String(evaluation.title ?? "Évaluation").trim() || "Évaluation"
        : String(existing.title ?? "Évaluation").trim() || "Évaluation";
      classId = patchTouches(EVALUATION_CLASS_FIELDS)
        ? schoolClass.id
        : existing.class_id;
      subjectId = patchTouches(["subject", "subjectName", "subjectCode", "subjectId", "subject_id"])
        ? subject.id
        : existing.subject_id;
      termId = patchTouches(["period", "termName", "term_id"])
        ? term.id
        : existing.term_id;
      teacherId = patchTouches(["teacherId", "teacher_code"])
        ? teacher?.id ?? null
        : existing.teacher_id ?? null;
    } else {
      maxScore = Number(evaluation.scale ?? evaluation.max_score ?? evaluation.maxScore ?? 20);
      coefficient = Number(evaluation.coefficient ?? 1);
      status = toEvaluationStatus(evaluation.status, "draft");
      evaluationType = resolvedType ? resolvedType.code : toDbEvaluationType(evaluation.evaluationType ?? evaluation.type);
      evaluationTypeId = resolvedType ? resolvedType.id : null;
      evaluationDate = this.parseDate(evaluation.date ?? evaluation.evaluation_date);
      active = evaluation.active !== false;
      title = String(evaluation.title ?? "Évaluation").trim() || "Évaluation";
      classId = schoolClass.id;
      subjectId = subject.id;
      termId = term.id;
      teacherId = teacher?.id ?? null;
    }

    if (principal) {
      const { isTeacherPrincipal } = require("../lib/evaluationGradeEntry");
      if (isTeacherPrincipal(principal)) {
        const teacherPgId = await this.resolveTeacherPgIdForPrincipal(principal, school.id);
        if (!teacherPgId) {
          const error = new Error("Enseignant introuvable pour cette session.");
          error.statusCode = 403;
          error.code = "GRADE_TEACHER_UNRESOLVED";
          throw error;
        }
        const yearId = schoolClass.academic_year_id ?? academicYear?.id ?? null;
        const assignment = await this.findActiveTeacherAssignmentRow({
          teacherId: teacherPgId,
          classId,
          subjectId,
          academicYearId: yearId,
        });
        if (!assignment) {
          const { createPedagogyError, PEDAGOGY_ERROR } = require("../lib/pedagogyManagement");
          throw createPedagogyError(
            403,
            "Affectation enseignant active requise pour cette classe et ce cours.",
            PEDAGOGY_ERROR.TEACHER_ASSIGNMENT_REQUIRED,
          );
        }
        if (!existing) teacherId = teacherPgId;
      }
    }

    if (principal && !existing) {
      const { assertTeacherCannotValidateEvaluation } = require("../lib/evaluationGradeEntry");
      assertTeacherCannotValidateEvaluation(principal, status);
    }

    if (existing && patchTouches(["status"])) {
      const previousStatus = toEvaluationStatus(existing.status, "draft");
      if (previousStatus !== status) {
        const { assertTeacherCannotValidateEvaluation } = require("../lib/evaluationGradeEntry");
        assertTeacherCannotValidateEvaluation(principal, status);
      }
    }

    if (principal && !existing && !evaluationTypeId) {
      const { createEvaluationTypesError, EVALUATION_TYPES_ERROR } = require("../lib/evaluationTypesManagement");
      if (!hasExplicitType) {
        throw createEvaluationTypesError(
          400,
          "Type d'évaluation canonique obligatoire (evaluationTypeId).",
          EVALUATION_TYPES_ERROR.EVALUATION_TYPE_REQUIRED,
        );
      }
      throw createEvaluationTypesError(404, "Type d'évaluation introuvable.", EVALUATION_TYPES_ERROR.TYPE_NOT_FOUND);
    }

    const contractError = validateEvaluationContract({ maxScore, coefficient, status });
    if (contractError) {
      const error = new Error(contractError);
      error.statusCode = 400;
      throw error;
    }

    if (existing) {
      await this.query(
        `UPDATE evaluations
         SET class_id = $1, subject_id = $2, teacher_id = $3, term_id = $4,
             title = $5, evaluation_type = $6, evaluation_type_id = $7, evaluation_date = $8,
             max_score = $9, coefficient = $10, status = $11,
             active = $12, legacy_json_id = COALESCE(legacy_json_id, $13),
             updated_at = NOW()
         WHERE id = $14`,
        [
          classId,
          subjectId,
          teacherId,
          termId,
          title,
          evaluationType,
          evaluationTypeId,
          evaluationDate,
          maxScore,
          coefficient,
          status,
          active,
          legacyId || null,
          existing.id,
        ],
      );
      if (!options.skipCacheClear) this.cachedDataset = null;
      return this.one("SELECT * FROM evaluations WHERE id = $1", [existing.id]);
    }

    const inserted = await this.one(
      `INSERT INTO evaluations (
         school_id, class_id, subject_id, teacher_id, term_id,
         title, evaluation_type, evaluation_type_id, evaluation_date, max_score, coefficient,
         status, active, legacy_json_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        school.id,
        schoolClass.id,
        subject.id,
        teacherId,
        term.id,
        title,
        evaluationType,
        evaluationTypeId,
        evaluationDate,
        maxScore,
        coefficient,
        status,
        evaluation.active !== false,
        legacyId || null,
      ],
    );
    if (!options.skipCacheClear) this.cachedDataset = null;
    return inserted;
  }

  /**
   * Sync BO → PG par enregistrement (HOTFIX-SYNC-01).
   * Acceptés → PG ; rejetés métier → ACK failed (pas de throw global, pas de perte silencieuse).
   * Les erreurs infra inattendues remontent toujours (rollback txn).
   */
  async syncNotesDomainFromBackOffice(payload = {}) {
    const evaluations = Array.isArray(payload.evaluations) ? payload.evaluations : null;
    const notes = Array.isArray(payload.notes) ? payload.notes : null;
    const accepted = { evaluations: [], notes: [] };
    const rejected = [];
    if (!evaluations && !notes) {
      return { synced: true, accepted, rejected, evaluationCount: 0, noteCount: 0 };
    }

    if (evaluations) {
      const attachmentContext = {
        schools: Array.isArray(payload.schools) ? payload.schools : [],
        classes: Array.isArray(payload.classes) ? payload.classes : [],
        courses: Array.isArray(payload.courses) ? payload.courses : [],
        subjects: Array.isArray(payload.subjects) ? payload.subjects : [],
        teachers: Array.isArray(payload.teachers) ? payload.teachers : [],
      };
      for (const evaluation of evaluations) {
        const id = String(evaluation.id ?? evaluation.legacy_json_id ?? "").trim();
        const clientMutationId = String(evaluation.clientMutationId ?? "").trim() || undefined;
        try {
          await this.upsertEvaluationFromLegacy(evaluation, {
            skipCacheClear: true,
            context: attachmentContext,
            ensure: true,
          });
          if (id) accepted.evaluations.push(id);
        } catch (error) {
          if (error?.statusCode && Number(error.statusCode) >= 500) throw error;
          rejected.push({
            entity: "evaluations",
            id: id || undefined,
            clientMutationId,
            code: error?.code,
            error: error?.message ?? "Échec de synchronisation de l'évaluation",
          });
        }
      }
    }
    if (notes) {
      const { toGradeStatus } = require("../lib/gradesCanonical");
      for (const note of notes) {
        const id = String(note.id ?? "").trim();
        const clientMutationId = String(note.clientMutationId ?? "").trim() || undefined;
        try {
          if (!String(note.evaluationId ?? "").trim()) {
            const error = new Error(
              `D3.6b: note sans evaluation_id refusée (${note.id ?? note.studentId ?? "?"})`,
            );
            error.statusCode = 400;
            throw error;
          }
          await this.upsertGrade(
            {
              ...note,
              gradeStatus: toGradeStatus(note.gradeStatus ?? note.status, note.value != null),
            },
            { role: "Admin School", sub: note.authorId ?? note.updatedBy },
            { skipCacheClear: true, allowMissingTeacher: true },
          );
          if (id) accepted.notes.push(id);
        } catch (error) {
          if (error?.statusCode && Number(error.statusCode) >= 500) throw error;
          rejected.push({
            entity: "notes",
            id: id || undefined,
            clientMutationId,
            error: error?.message ?? "Échec de synchronisation de la note",
          });
        }
      }
    }
    this.cachedDataset = null;
    return {
      synced: rejected.length === 0,
      accepted,
      rejected,
      evaluationCount: accepted.evaluations.length,
      noteCount: accepted.notes.length,
    };
  }

  normalizeComparableText(value) {
    return String(value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLowerCase();
  }

  classNamesInclude(classNames, className) {
    const target = this.normalizeComparableText(className);
    if (!target) return false;
    return (classNames ?? []).some((name) => this.normalizeComparableText(name) === target);
  }

  async findBackOfficeStudentRecord(studentKey) {
    const state = (await this.getBackOfficeState()) ?? {};
    const students = Array.isArray(state.students) ? state.students : [];
    const key = String(studentKey ?? "").trim();
    if (!key) return null;
    return (
      students.find((student) =>
        [student.id, student.publicId, student.matricule].some(
          (candidate) => String(candidate ?? "").trim() === key,
        ),
      ) ?? null
    );
  }

  collectStudentLookupKeys(studentKey, backOfficeStudent) {
    const keys = new Set();
    const add = (value) => {
      const text = String(value ?? "").trim();
      if (text) keys.add(text);
    };
    add(studentKey);
    if (backOfficeStudent) {
      add(backOfficeStudent.id);
      add(backOfficeStudent.publicId);
      add(backOfficeStudent.matricule);
    }
    return [...keys];
  }

  async queryStudentWithClass(studentKey, schoolCode, options = {}) {
    const backOfficeStudent = await this.findBackOfficeStudentRecord(studentKey);
    const lookupKeys = this.collectStudentLookupKeys(studentKey, backOfficeStudent);
    const schoolId = String(options.schoolId ?? "").trim();

    for (const key of lookupKeys) {
      const params = [key];
      let sql = `
        SELECT st.*, s.school_code, e.class_id, cl.name AS class_name, cl.class_code
        FROM students st
        JOIN schools s ON s.id = st.school_id
        LEFT JOIN enrollments e ON e.student_id = st.id AND lower(btrim(e.status)) IN ('active', 'enrolled')
        LEFT JOIN classes cl ON cl.id = e.class_id
        WHERE (st.student_code = $1 OR st.id::text = $1)`;
      if (schoolId) {
        sql += ` AND st.school_id = $2::uuid`;
        params.push(schoolId);
      } else if (schoolCode && schoolCode !== "*") {
        sql += ` AND s.school_code = $2`;
        params.push(String(schoolCode).trim().toUpperCase());
      }
      sql += ` LIMIT 1`;
      const row = await this.one(sql, params);
      if (row) return { row, backOfficeStudent };
    }

    return { row: null, backOfficeStudent };
  }

  async findOpenAcademicYear(schoolId) {
    return this.one(
      `SELECT *
       FROM academic_years
       WHERE school_id = $1 AND status IN ('active', 'open')
       ORDER BY is_current DESC, created_at DESC
       LIMIT 1`,
      [schoolId],
    );
  }

  async getCurrentAcademicYear(schoolId) {
    return this.findOpenAcademicYear(schoolId);
  }

  /**
   * Lookup-only : année ouverte/active existante, ou null.
   * N'invente jamais de millésime ni de dates 01/09–31/08.
   * Une école sans année configurée reste explicitement non configurée.
   */
  async ensureCurrentAcademicYearForSchool(schoolId) {
    return this.findOpenAcademicYear(schoolId);
  }

  async ensureClassForSchool(schoolId, className, _context = {}) {
    const normalizedClassName = String(className ?? "").trim();
    if (!normalizedClassName) return null;

    const existing = await this.findClassByNormalizedName(schoolId, normalizedClassName);
    return existing?.id ?? null;
  }

  async ensureActiveEnrollment(schoolId, studentDbId, classId, options = {}) {
    if (!studentDbId || !classId) return;
    const academicYear = await this.getCurrentAcademicYear(schoolId);
    if (!academicYear) return;
    const requestedEffectiveDate = String(options.effectiveDate ?? "").trim() || null;
    const school = await this.one("SELECT login_code FROM schools WHERE id = $1", [schoolId]);
    const student = await this.one(
      `SELECT st.student_code, st.first_name, st.last_name, st.id
       FROM students st WHERE st.id = $1`,
      [studentDbId],
    );
    const klass = await this.one(
      `SELECT id, class_code, name FROM classes WHERE id = $1`,
      [classId],
    );
    if (!school || !student || !klass) return;
    const financeLoginCode = String(school.login_code ?? "").trim();
    const { createFinanceError, FINANCE_ERROR } = require("../lib/financeManagement");
    const {
      persistObligationSyncFailure,
      FINANCE_OBLIGATION_SYNC_FAILED,
    } = require("../lib/financeObligationLifecycle");
    const actor = options.principal || {
      role: "system",
      schoolCode: financeLoginCode,
      financeLoginCode,
      sub: "finance-obligation-lifecycle",
    };
    let financeInput = {
      reason: "enrollment_active",
      schoolCode: financeLoginCode,
      studentKey: student.student_code,
      student: {
        id: student.student_code,
        dbId: student.id,
        publicId: student.student_code,
        studentCode: student.student_code,
        firstName: student.first_name,
        lastName: student.last_name,
        schoolCode: financeLoginCode,
        classId: klass.id,
        classCode: klass.class_code,
        className: klass.name,
        academicYear: academicYear.name,
      },
      academicYear: academicYear.name,
      classId: klass.id,
      previousClass: null,
      effectiveDate: requestedEffectiveDate,
    };
    try {
      const outcome = await this.withTransaction(async (tx) => {
        const scoped = this.createTxScope(tx);
        const lockSql = `SELECT class_id, class_effective_date, enrollment_date
           FROM enrollments
           WHERE student_id = $1 AND academic_year_id = $2
           FOR UPDATE`;
        let previous = await scoped.one(lockSql, [studentDbId, academicYear.id]);
        if (!previous) {
          await scoped.query(
            `INSERT INTO enrollments (
               school_id, student_id, class_id, academic_year_id, enrollment_date, class_effective_date, status
             )
             VALUES ($1, $2, $3, $4, CURRENT_DATE, COALESCE($5::date, CURRENT_DATE), 'active')
             ON CONFLICT (student_id, academic_year_id) DO NOTHING`,
            [schoolId, studentDbId, classId, academicYear.id, requestedEffectiveDate],
          );
          previous = await scoped.one(lockSql, [studentDbId, academicYear.id]);
        }
        if (!previous) return { classChanged: false };
        const classChanged = Boolean(previous?.class_id && String(previous.class_id) !== String(classId));
        if (classChanged && !requestedEffectiveDate) {
          throw createFinanceError(
            409,
            "Date effective du changement de classe obligatoire : aucune obligation n'a été annulée.",
            FINANCE_ERROR.NEEDS_EFFECTIVE_DATE,
          );
        }
        const previousClass = classChanged
          ? await scoped.one(`SELECT id, class_code, name FROM classes WHERE id = $1`, [previous.class_id])
          : null;
        await scoped.query(
          `UPDATE enrollments SET
             class_id = $3,
             status = 'active',
             class_effective_date = CASE
               WHEN enrollments.class_id IS DISTINCT FROM $3
                 THEN COALESCE($4::date, enrollments.class_effective_date)
               ELSE COALESCE(enrollments.class_effective_date, enrollments.enrollment_date)
             END,
             updated_at = NOW()
           WHERE student_id = $1 AND academic_year_id = $2`,
          [studentDbId, academicYear.id, classId, requestedEffectiveDate],
        );
        financeInput = {
          ...financeInput,
          reason: classChanged ? "class_transfer" : "enrollment_active",
          previousClass: previousClass
            ? { classId: previousClass.id, classCode: previousClass.class_code, className: previousClass.name }
            : null,
        };
        if (!classChanged) return { classChanged: false };
        const financeSync = await this.getFinanceStore().ensureEnrollmentObligationsInTx(tx, financeInput, actor);
        return { classChanged: true, financeSync, previousClass };
      });
      if (outcome.classChanged) return outcome.financeSync;
      return this.syncEnrollmentFinanceObligations(financeInput, options.principal);
    } catch (error) {
      if (error?.code === FINANCE_ERROR.NEEDS_EFFECTIVE_DATE) throw error;
      await persistObligationSyncFailure(this.getFinanceStore(), financeInput, actor, null, error);
      error.financeSync = {
        created: 0,
        skipped: 0,
        superseded: 0,
        reason: FINANCE_OBLIGATION_SYNC_FAILED,
        error: error?.code || error?.message,
        previousClassId: financeInput.previousClass?.classId || null,
        targetClassId: klass.id,
        effectiveDate: requestedEffectiveDate,
        academicYear: academicYear.name,
        studentId: student.student_code,
        retryStatus: "pending",
      };
      throw error;
    }
  }

  async ensureSchoolFromBackOfficeRecord(schoolCode, context = {}) {
    const normalized = String(schoolCode ?? "").trim().toUpperCase();
    if (!normalized || normalized === "*") return null;

    const existing = await this.getSchoolByCode(normalized);
    if (existing) return existing;

    const state = (await this.getBackOfficeState()) ?? {};
    const contextSchools = Array.isArray(context.schools) ? context.schools : [];
    const stateSchools = Array.isArray(state.schools) ? state.schools : [];
    const backOfficeSchool = [...contextSchools, ...stateSchools].find(
      (row) => String(row.code ?? "").trim().toUpperCase() === normalized,
    );
    if (!backOfficeSchool) return null;

    const { extractProfilePayload, toSchoolDbStatus, normalizeCountryIso } = require("../lib/schoolsManagement");
    const isoCode = normalizeCountryIso(backOfficeSchool.countryCode, backOfficeSchool.country);
    let country = null;
    if (isoCode) {
      country = await this.one("SELECT id FROM countries WHERE iso_code = $1 LIMIT 1", [isoCode]);
    }
    if (!country && backOfficeSchool.country) {
      country = await this.one("SELECT id FROM countries WHERE lower(name) = lower($1) LIMIT 1", [
        String(backOfficeSchool.country).trim(),
      ]);
    }
    if (!country) {
      return null;
    }
    const profile = extractProfilePayload({ ...backOfficeSchool, code: normalized });
    return this.one(
      `INSERT INTO schools (country_id, school_code, name, logo_url, address, city, phone, email, school_type, status, profile_payload, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, NOW(), NOW())
       ON CONFLICT (school_code) DO UPDATE SET name = EXCLUDED.name
       RETURNING *`,
      [
        country.id,
        normalized,
        backOfficeSchool.name ?? normalized,
        backOfficeSchool.logoUrl ?? "",
        backOfficeSchool.address ?? "",
        backOfficeSchool.city ?? "",
        backOfficeSchool.phone ?? "",
        backOfficeSchool.email ?? "",
        backOfficeSchool.type ?? "Établissement",
        toSchoolDbStatus(backOfficeSchool.status ?? "Actif"),
        JSON.stringify(profile),
      ],
    );
  }

  /**
   * HOTFIX-PRE-E1-01 — Sync BO students[] → PG students + enrollments.
   * No-op si `students` absent (PUT partiel). Rejets métier sans throw global.
   */
  async syncStudentsDomainFromBackOffice(payload = {}) {
    const {
      shouldSyncStudentsFromPayload,
      validateStudentSyncRecord,
    } = require("../lib/studentsBoPersistence");
    const accepted = { students: [], enrollments: [] };
    const rejected = [];
    if (!shouldSyncStudentsFromPayload(payload)) {
      return { synced: true, accepted, rejected, studentCount: 0, enrollmentCount: 0 };
    }

    const context = {
      schools: Array.isArray(payload.schools) ? payload.schools : [],
      classes: Array.isArray(payload.classes) ? payload.classes : [],
    };

    for (const record of payload.students) {
      const validation = validateStudentSyncRecord(record);
      const stableId = validation.ok ? validation.studentCode : String(record?.id ?? "").trim();
      try {
        if (!validation.ok) {
          const error = new Error(validation.error);
          error.statusCode = 400;
          error.code = validation.code;
          throw error;
        }
        const result = await this.materializeBackOfficeStudent(record, context);
        if (!result?.studentId) {
          const error = new Error("Échec de matérialisation élève (établissement introuvable)");
          error.statusCode = 400;
          error.code = "STUDENT_SYNC_MATERIALIZE_FAILED";
          throw error;
        }
        accepted.students.push(validation.studentCode);
        if (result.enrollment) {
          accepted.enrollments.push(validation.studentCode);
        }
      } catch (error) {
        if (error?.statusCode && Number(error.statusCode) >= 500) throw error;
        rejected.push({
          entity: "students",
          id: stableId || undefined,
          code: error?.code,
          error: error?.message ?? "Échec de synchronisation de l'élève",
        });
      }
    }

    this.cachedDataset = null;
    return {
      synced: rejected.length === 0,
      accepted,
      rejected,
      studentCount: accepted.students.length,
      enrollmentCount: accepted.enrollments.length,
    };
  }

  /**
   * HOTFIX-PRE-E1-02 — Sync BO teachers[] / assignments[] → PG.
   * No-op si collections absentes. Rejets métier sans throw global.
   */
  async syncPedagogyStaffDomainFromBackOffice(payload = {}) {
    const {
      shouldSyncTeachersFromPayload,
      shouldSyncAssignmentsFromPayload,
      validateTeacherSyncRecord,
      validateAssignmentSyncRecord,
    } = require("../lib/pedagogyStaffBoPersistence");

    const accepted = { teachers: [], assignments: [] };
    const rejected = [];
    const context = {
      schools: Array.isArray(payload.schools) ? payload.schools : [],
      classes: Array.isArray(payload.classes) ? payload.classes : [],
      teachers: Array.isArray(payload.teachers) ? payload.teachers : [],
      courses: Array.isArray(payload.courses) ? payload.courses : [],
      subjects: Array.isArray(payload.subjects) ? payload.subjects : [],
      users: Array.isArray(payload.users) ? payload.users : [],
    };

    if (shouldSyncTeachersFromPayload(payload)) {
      for (const record of payload.teachers) {
        const validation = validateTeacherSyncRecord(record);
        const stableId = validation.ok ? validation.teacherCode : String(record?.id ?? "").trim();
        try {
          if (!validation.ok) {
            const error = new Error(validation.error);
            error.statusCode = 400;
            error.code = validation.code;
            throw error;
          }
          const result = await this.materializeBackOfficeTeacher(record, context);
          if (!result?.teacherId) {
            const error = new Error("Échec de matérialisation enseignant (établissement introuvable)");
            error.statusCode = 400;
            error.code = "TEACHER_SYNC_MATERIALIZE_FAILED";
            throw error;
          }
          accepted.teachers.push(validation.teacherCode);
        } catch (error) {
          if (error?.statusCode && Number(error.statusCode) >= 500) throw error;
          rejected.push({
            entity: "teachers",
            id: stableId || undefined,
            code: error?.code,
            error: error?.message ?? "Échec de synchronisation de l'enseignant",
          });
        }
      }
    }

    if (shouldSyncAssignmentsFromPayload(payload)) {
      for (const record of payload.assignments) {
        const validation = validateAssignmentSyncRecord(record);
        const stableId = validation.ok
          ? validation.assignmentKey
          : String(record?.id ?? "").trim();
        try {
          if (!validation.ok) {
            const error = new Error(validation.error);
            error.statusCode = 400;
            error.code = validation.code;
            throw error;
          }
          const result = await this.materializeBackOfficeAssignment(record, context);
          if (!result?.assignmentId) {
            const error = new Error("Échec de matérialisation affectation");
            error.statusCode = 400;
            error.code = "ASSIGNMENT_SYNC_MATERIALIZE_FAILED";
            throw error;
          }
          accepted.assignments.push(validation.assignmentKey);
        } catch (error) {
          if (error?.statusCode && Number(error.statusCode) >= 500) throw error;
          rejected.push({
            entity: "assignments",
            id: stableId || undefined,
            code: error?.code,
            error: error?.message ?? "Échec de synchronisation de l'affectation",
          });
        }
      }
    }

    this.cachedDataset = null;
    return {
      synced: rejected.length === 0,
      accepted,
      rejected,
      teacherCount: accepted.teachers.length,
      assignmentCount: accepted.assignments.length,
    };
  }

  async resolvePgUserIdForTeacher(record = {}, schoolId, context = {}) {
    const candidates = new Set();
    const add = (value) => {
      const text = String(value ?? "").trim();
      if (text) candidates.add(text);
    };
    add(record.userId);
    add(record.contactId);
    add(record.identifier);
    add(record.publicId);
    add(record.email);

    const contextUsers = Array.isArray(context.users) ? context.users : [];
    const state = (await this.getBackOfficeState()) ?? {};
    const boUsers = [...contextUsers, ...(Array.isArray(state.users) ? state.users : [])];
    const linked = boUsers.find((user) => {
      const keys = [user.id, user.publicId, user.identifier, user.email, user.contactId].map((v) =>
        String(v ?? "").trim(),
      );
      return keys.some((key) => key && candidates.has(key));
    });
    if (linked) {
      add(linked.id);
      add(linked.publicId);
      add(linked.identifier);
    }

    for (const key of candidates) {
      const row = await this.one(
        `SELECT id FROM users
         WHERE (id::text = $1 OR user_code = $1 OR LOWER(TRIM(email)) = LOWER(TRIM($1)))
           AND ($2::uuid IS NULL OR school_id = $2 OR school_id IS NULL)
         LIMIT 1`,
        [key, schoolId],
      );
      if (row?.id) return row.id;
    }
    return null;
  }

  /**
   * HOTFIX-PRE-E1-02B — Matérialise l'utilisateur PG lié à la fiche enseignant BO
   * pour que teachers.user_id soit non null (user_code = id BO ou identifier).
   *
   * Isolation multi-tenant / rôle :
   * - inexistant → INSERT (role TEACHER)
   * - même établissement + rôle enseignant compatible → UPDATE contrôlé
   *   (jamais forcer role/status/school_id)
   * - même établissement + rôle non enseignant → REJET TEACHER_USER_ROLE_CONFLICT
   * - autre établissement → REJET TEACHER_USER_TENANT_CONFLICT
   */
  isTeacherCompatiblePgRole(role) {
    return String(role ?? "").trim().toUpperCase() === "TEACHER";
  }

  async ensurePgUserForBackOfficeTeacher(record = {}, schoolId, context = {}) {
    const contextUsers = Array.isArray(context.users) ? context.users : [];
    const state = (await this.getBackOfficeState()) ?? {};
    const boUsers = [...contextUsers, ...(Array.isArray(state.users) ? state.users : [])];
    const schoolRow = schoolId
      ? await this.one(`SELECT school_code FROM schools WHERE id = $1 LIMIT 1`, [schoolId])
      : null;
    const schoolCode = String(record.schoolCode ?? schoolRow?.school_code ?? "")
      .trim()
      .toUpperCase();
    const sameSchool = (user) => {
      const userSchool = String(user?.schoolCode ?? "")
        .trim()
        .toUpperCase();
      return !schoolCode || !userSchool || userSchool === schoolCode;
    };

    // Correspondance forte (id) vs souple (identifier/email) — la souple est
    // forcément scopée établissement : ENS-0001 n'est pas globalement unique.
    const strongKeys = new Set(
      [record.userId, record.contactId]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    );
    const softKeys = new Set(
      [record.identifier, record.publicId, record.email]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    );
    const linked =
      boUsers.find((user) =>
        [user.id, user.publicId, user.contactId]
          .map((value) => String(value ?? "").trim())
          .some((key) => key && strongKeys.has(key)),
      ) ??
      boUsers.find(
        (user) =>
          sameSchool(user) &&
          [user.identifier, user.email, user.publicId]
            .map((value) => String(value ?? "").trim())
            .some((key) => key && softKeys.has(key)),
      );

    // Ne jamais laisser un match soft (identifier) écraser le userId explicite
    // de la fiche enseignant — évite le rattachement cross-tenant via ENS-*.
    const userCode = String(
      record.userId ?? linked?.id ?? record.identifier ?? linked?.identifier ?? "",
    ).trim();
    if (!userCode) return null;

    const firstName =
      String(linked?.firstName ?? record.firstName ?? "").trim() || "Enseignant";
    const lastName =
      String(linked?.lastName ?? record.lastName ?? record.name ?? "").trim() || userCode;
    const email = String(linked?.email ?? record.email ?? "").trim() || null;
    const phone = String(linked?.phone ?? record.phone ?? "").trim() || null;

    // Lookup global par user_code — ne pas dépendre de l'unicité « de fait ».
    const existing = await this.one(
      `SELECT id, school_id, role, status, user_code
       FROM users
       WHERE user_code = $1
       LIMIT 1`,
      [userCode],
    );

    if (!existing) {
      const inserted = await this.one(
        `INSERT INTO users (school_id, user_code, first_name, last_name, email, phone, password_hash, pin_hash, role, status)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, 'TEACHER', 'active')
         RETURNING id`,
        [schoolId, userCode, firstName, lastName, email, phone],
      );
      return inserted?.id ?? null;
    }

    if (
      existing.school_id != null &&
      String(existing.school_id) !== String(schoolId)
    ) {
      const error = new Error(
        "Conflit multi-tenant: user_code déjà rattaché à un autre établissement",
      );
      error.statusCode = 409;
      error.code = "TEACHER_USER_TENANT_CONFLICT";
      throw error;
    }

    if (!this.isTeacherCompatiblePgRole(existing.role)) {
      const error = new Error(
        "Conflit de rôle: compte existant non enseignant — liaison teachers.user_id refusée",
      );
      error.statusCode = 409;
      error.code = "TEACHER_USER_ROLE_CONFLICT";
      throw error;
    }

    // Même établissement (ou school_id NULL) + rôle TEACHER : mise à jour contrôlée —
    // ne jamais forcer role/status, ni déplacer school_id vers un autre tenant.
    const updated = await this.one(
      `UPDATE users
       SET first_name = COALESCE(NULLIF($2, ''), first_name),
           last_name = COALESCE(NULLIF($3, ''), last_name),
           email = COALESCE($4, email),
           phone = COALESCE($5, phone),
           school_id = COALESCE(school_id, $6)
       WHERE id = $1
         AND (school_id IS NULL OR school_id = $6)
       RETURNING id, school_id, role`,
      [existing.id, firstName, lastName, email, phone, schoolId],
    );
    if (!updated) {
      const error = new Error(
        "Conflit multi-tenant: impossible de lier l'utilisateur enseignant à cet établissement",
      );
      error.statusCode = 409;
      error.code = "TEACHER_USER_TENANT_CONFLICT";
      throw error;
    }
    return updated.id;
  }

  async materializeBackOfficeTeacher(record, context = {}) {
    const { resolveStableTeacherCode } = require("../lib/pedagogyStaffBoPersistence");
    const schoolCode = String(record.schoolCode ?? "")
      .trim()
      .toUpperCase();
    const school = await this.ensureSchoolFromBackOfficeRecord(schoolCode, context);
    if (!school) return null;

    const teacherCode = resolveStableTeacherCode(record);
    if (!teacherCode) return null;

    const userId =
      (await this.ensurePgUserForBackOfficeTeacher(record, school.id, context)) ??
      (await this.resolvePgUserIdForTeacher(record, school.id, context));
    const speciality = String(record.mainSubject ?? record.speciality ?? record.subject ?? "").trim();

    let row = await this.one(
      `INSERT INTO teachers (school_id, user_id, teacher_code, speciality, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (teacher_code) DO UPDATE SET
         speciality = COALESCE(NULLIF(EXCLUDED.speciality, ''), teachers.speciality),
         user_id = COALESCE(EXCLUDED.user_id, teachers.user_id),
         status = EXCLUDED.status,
         updated_at = NOW()
       WHERE teachers.school_id = EXCLUDED.school_id
       RETURNING id, school_id, teacher_code`,
      [
        school.id,
        userId,
        teacherCode,
        speciality,
        record.archived ? "archived" : "active",
      ],
    );

    if (!row) {
      const existing = await this.one(
        `SELECT id, school_id, teacher_code FROM teachers WHERE teacher_code = $1 LIMIT 1`,
        [teacherCode],
      );
      if (existing && String(existing.school_id) !== String(school.id)) {
        const error = new Error("Conflit d'identifiant enseignant entre établissements");
        error.statusCode = 409;
        error.code = "TEACHER_TENANT_CONFLICT";
        throw error;
      }
      row = existing;
    }
    if (!row) return null;
    return { teacherId: row.id, teacherCode: row.teacher_code, schoolId: school.id };
  }

  async materializeBackOfficeAssignment(record, context = {}) {
    const { validateAssignmentSyncRecord } = require("../lib/pedagogyStaffBoPersistence");
    const validation = validateAssignmentSyncRecord(record);
    if (!validation.ok) {
      const error = new Error(validation.error);
      error.statusCode = 400;
      error.code = validation.code;
      throw error;
    }

    const school = await this.ensureSchoolFromBackOfficeRecord(validation.schoolCode, context);
    if (!school) {
      const error = new Error("Établissement introuvable pour l'affectation");
      error.statusCode = 400;
      error.code = "ASSIGNMENT_SYNC_SCHOOL_MISSING";
      throw error;
    }

    let teacher = await this.one(
      `SELECT * FROM teachers WHERE school_id = $1 AND (${sqlTeacherPublicCodeEquals("teachers", "$2")} OR id::text = $2) LIMIT 1`,
      [school.id, validation.teacherCode],
    );
    if (!teacher) {
      const boTeacher =
        (context.teachers ?? []).find(
          (row) =>
            String(row.id ?? "").trim() === validation.teacherCode ||
            String(row.publicId ?? "").trim() === validation.teacherCode,
        ) ??
        ((await this.getBackOfficeState())?.teachers ?? []).find(
          (row) =>
            String(row.id ?? "").trim() === validation.teacherCode ||
            String(row.publicId ?? "").trim() === validation.teacherCode,
        );
      if (boTeacher) {
        const materialized = await this.materializeBackOfficeTeacher(
          { ...boTeacher, schoolCode: boTeacher.schoolCode ?? validation.schoolCode },
          context,
        );
        if (materialized?.teacherId) {
          teacher = await this.one(`SELECT * FROM teachers WHERE id = $1`, [materialized.teacherId]);
        }
      }
    }
    if (!teacher) {
      const error = new Error(`Enseignant introuvable pour l'affectation (${validation.teacherCode})`);
      error.statusCode = 400;
      error.code = "ASSIGNMENT_SYNC_TEACHER_MISSING";
      throw error;
    }

    const classId = await this.ensureClassForSchool(school.id, validation.className, context);
    if (!classId) {
      const error = new Error(`Classe introuvable pour l'affectation (${validation.className})`);
      error.statusCode = 400;
      error.code = "ASSIGNMENT_SYNC_CLASS_MISSING";
      throw error;
    }

    const subject = await this.ensureSubjectForSchool(school.id, validation.subjectName, context);
    if (!subject?.id) {
      const error = new Error(`Cours introuvable pour l'affectation (${validation.subjectName})`);
      error.statusCode = 400;
      error.code = "ASSIGNMENT_SYNC_SUBJECT_MISSING";
      throw error;
    }

    const academicYear = await this.getCurrentAcademicYear(school.id);
    if (!academicYear) {
      const error = new Error("Année scolaire introuvable pour l'affectation");
      error.statusCode = 400;
      error.code = "ASSIGNMENT_SYNC_YEAR_MISSING";
      throw error;
    }

    const row = await this.one(
      `INSERT INTO teacher_assignments (
         school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status
       ) VALUES ($1, $2, $3, $4, $5, 'primary', 'active')
       ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id, assignment_role)
       DO UPDATE SET status = 'active', updated_at = NOW()
       RETURNING id`,
      [school.id, teacher.id, classId, subject.id, academicYear.id],
    );

    return {
      assignmentId: row?.id ?? null,
      teacherId: teacher.id,
      classId,
      subjectId: subject.id,
    };
  }

  /**
   * HOTFIX-PRE-E1-01 — Résolution élève pour POST /api/notes.
   * Lookup `student_code` / UUID uniquement ; matérialisation BO si besoin.
   * Pas de recherche nominale.
   */
  async resolveStudentForGrade(studentKey, schoolCode) {
    const key = String(studentKey ?? "").trim();
    if (!key) return null;
    const scopedCode =
      schoolCode && schoolCode !== "*" ? String(schoolCode).trim().toUpperCase() : "";

    let { row: student, backOfficeStudent } = await this.queryStudentWithClass(key, scopedCode);

    if (!student && backOfficeStudent) {
      const boSchool = String(backOfficeStudent.schoolCode ?? "")
        .trim()
        .toUpperCase();
      if (scopedCode && boSchool && boSchool !== scopedCode) {
        return null;
      }
      const materialized = await this.materializeBackOfficeStudent(backOfficeStudent);
      if (materialized?.studentId) {
        ({ row: student } = await this.queryStudentWithClass(key, scopedCode));
      }
    }

    return student;
  }

  async materializeBackOfficeStudent(record, context = {}) {
    const { resolveStableStudentCode } = require("../lib/studentsBoPersistence");
    const schoolCode = String(record.schoolCode ?? "")
      .trim()
      .toUpperCase();
    const school = await this.ensureSchoolFromBackOfficeRecord(schoolCode, context);
    if (!school) return null;

    const matricule = resolveStableStudentCode(record);
    if (!matricule) return null;

    const nameParts = String(record.name ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const firstName = String(record.firstName ?? nameParts[0] ?? "Eleve").trim();
    const lastName = String(record.lastName ?? nameParts.slice(1).join(" ") ?? "Somafrik").trim();

    // Isolation multi-tenant : ne jamais écraser un student_code d'un autre établissement.
    let row = await this.one(
      `INSERT INTO students (school_id, student_code, first_name, last_name, gender, birth_date, birth_place, photo_url, parent_phone, parent_email, status)
       VALUES ($1, $2, $3, $4, $5, $6, '', '', $7, $8, $9)
       ON CONFLICT (student_code) DO UPDATE SET
         first_name = EXCLUDED.first_name,
         last_name = EXCLUDED.last_name,
         gender = EXCLUDED.gender,
         birth_date = EXCLUDED.birth_date,
         parent_phone = EXCLUDED.parent_phone,
         parent_email = EXCLUDED.parent_email,
         status = EXCLUDED.status,
         updated_at = NOW()
       WHERE students.school_id = EXCLUDED.school_id
       RETURNING id, school_id`,
      [
        school.id,
        matricule,
        firstName,
        lastName,
        record.gender ?? "Non renseigné",
        this.parseDate(record.birthDate),
        record.parentPhone ?? record.phone ?? "",
        record.parentEmail ?? record.email ?? "",
        record.archived ? "archived" : "active",
      ],
    );

    if (!row) {
      const existing = await this.one(
        `SELECT id, school_id FROM students WHERE student_code = $1 LIMIT 1`,
        [matricule],
      );
      if (existing && String(existing.school_id) !== String(school.id)) {
        const error = new Error("Conflit d'identifiant élève entre établissements");
        error.statusCode = 409;
        error.code = "STUDENT_TENANT_CONFLICT";
        throw error;
      }
      row = existing;
    }
    if (!row) return null;
    if (String(row.school_id) !== String(school.id)) {
      const error = new Error("Conflit d'identifiant élève entre établissements");
      error.statusCode = 409;
      error.code = "STUDENT_TENANT_CONFLICT";
      throw error;
    }

    const className = String(record.className ?? "").trim();
    const classId = await this.ensureClassForSchool(school.id, className, context);
    let enrollment = false;
    let financeSync = null;
    if (classId) {
      financeSync = await this.ensureActiveEnrollment(school.id, row.id, classId, {
        principal: context.principal,
      });
      enrollment = true;
    }
    return {
      studentId: row.id,
      schoolId: school.id,
      classId: classId ?? null,
      enrollment,
      financeSync,
    };
  }

  async assertPrincipalStudentTenant(principal, student) {
    const membershipId = String(principal?.presenceSchoolId ?? "").trim();
    if (membershipId) {
      if (String(student?.school_id ?? "") !== membershipId) {
        const error = new Error("Accès refusé : élève hors périmètre établissement.");
        error.statusCode = 403;
        error.code = "TENANT_MISMATCH";
        throw error;
      }
      return;
    }
    const schoolCode = String(principal?.schoolCode ?? "")
      .trim()
      .toUpperCase();
    if (!schoolCode || schoolCode === "*") return;
    const school = await this.getSchoolByCode(schoolCode);
    if (!school || String(student?.school_id) !== String(school.id)) {
      const error = new Error("Accès refusé : élève hors périmètre établissement.");
      error.statusCode = 403;
      error.code = "TENANT_MISMATCH";
      throw error;
    }
  }

  async resolveStudentForAttendance(payload, principal = {}, options = {}) {
    const membershipId = String(principal.presenceSchoolId ?? "").trim();
    const schoolCode = membershipId
      ? ""
      : String(payload.schoolCode ?? principal.schoolCode ?? "")
          .trim()
          .toUpperCase();
    const tenantScoped = Boolean(membershipId) || Boolean(schoolCode && schoolCode !== "*");
    const pedagogyStrict = options.pedagogyStrict === true || tenantScoped;
    const className = String(payload.className ?? "").trim();

    if (!membershipId && tenantScoped && !options.skipSchoolEnsure) {
      await this.ensureSchoolFromBackOfficeRecord(schoolCode);
    }

    let { row: student, backOfficeStudent } = await this.queryStudentWithClass(
      payload.studentId,
      schoolCode,
      { schoolId: membershipId },
    );

    if (!student && !backOfficeStudent && !pedagogyStrict) {
      ({ row: student, backOfficeStudent } = await this.queryStudentWithClass(payload.studentId, ""));
    }

    if (!student && backOfficeStudent && !pedagogyStrict) {
      const materialized = await this.materializeBackOfficeStudent(backOfficeStudent);
      if (materialized?.studentId) {
        ({ row: student, backOfficeStudent } = await this.queryStudentWithClass(
          payload.studentId,
          schoolCode,
          { schoolId: membershipId },
        ));
      }
    }

    if (!student) return null;

    if (membershipId) {
      if (String(student.school_id) !== membershipId) {
        return null;
      }
    } else if (tenantScoped) {
      const tenantSchool = await this.getSchoolByCode(schoolCode);
      if (!tenantSchool || String(student.school_id) !== String(tenantSchool.id)) {
        return null;
      }
    }

    if (!student.class_id) {
      if (pedagogyStrict) {
        return null;
      }
      const targetClassName =
        className ||
        String(backOfficeStudent?.className ?? "").trim() ||
        String(student.class_name ?? "").trim();
      if (targetClassName) {
        const classId = await this.ensureClassForSchool(student.school_id, targetClassName);
        if (classId) {
          await this.ensureActiveEnrollment(student.school_id, student.id, classId, { principal });
          student = { ...student, class_id: classId, class_name: targetClassName };
        }
      }
    }

    return student;
  }

  async teacherCanAccessClassFromBackOffice(principal, student) {
    const { pushStep } = require("../lib/notesAuthzTrace");
    const trace = this._activeNotesAuthzTrace;
    const state = (await this.getBackOfficeState()) ?? {};
    const className = String(student.class_name ?? "").trim();
    if (!className) {
      pushStep(trace, { gate: "fallback_bo_class", result: "deny", reason: "empty_class_name" });
      return false;
    }

    const { assignmentMatchesTeacher } = require("../services/authService");
    const principalSub = String(principal.sub ?? "").trim();
    const principalIdentifier = this.normalizeComparableText(principal.identifier);
    // HOTFIX-PRE-E1-02 : toutes les fiches liées (évite TEACHER- vs TEACHERS-).
    const linkedTeachers = (state.teachers ?? []).filter((row) => {
      if (principalSub && [row.userId, row.id, row.publicId].some((v) => String(v ?? "").trim() === principalSub)) {
        return true;
      }
      if (principalIdentifier && this.normalizeComparableText(row.identifier) === principalIdentifier) {
        return true;
      }
      return false;
    });
    pushStep(trace, {
      gate: "fallback_bo_class",
      linkedTeacherIds: linkedTeachers.map((row) => row.id),
      assignmentCount: (state.assignments ?? []).length,
    });

    const user = {
      id: principalSub,
      identifier: principal.identifier,
      firstName: principal.firstName,
      lastName: principal.lastName,
      name: principal.name,
    };

    for (const assignment of state.assignments ?? []) {
      if (!this.classNamesInclude([assignment.className], className)) continue;
      for (const teacher of linkedTeachers) {
        if (assignmentMatchesTeacher(assignment, teacher, user)) {
          this._lastTeacherClassAccessVia = "bo_assignment_match";
          pushStep(trace, {
            gate: "fallback_bo_class",
            result: "allow",
            via: "bo_assignment_match",
            assignmentId: assignment.id ?? null,
            teacherId: teacher.id ?? null,
          });
          return true;
        }
      }
      const assignmentTeacherId = String(assignment.teacherId ?? "").trim();
      if (
        assignmentTeacherId &&
        linkedTeachers.some((teacher) =>
          [teacher.id, teacher.publicId].some((value) => String(value ?? "").trim() === assignmentTeacherId),
        )
      ) {
        this._lastTeacherClassAccessVia = "bo_assignment_teacher_id";
        pushStep(trace, {
          gate: "fallback_bo_class",
          result: "allow",
          via: "bo_assignment_teacher_id",
          assignmentId: assignment.id ?? null,
          assignmentTeacherId,
        });
        return true;
      }
    }

    for (const teacher of linkedTeachers) {
      for (const assignment of teacher?.assignments ?? []) {
        if (this.classNamesInclude([assignment.className], className)) {
          this._lastTeacherClassAccessVia = "bo_teacher_embedded_assignment";
          pushStep(trace, {
            gate: "fallback_bo_class",
            result: "allow",
            via: "bo_teacher_embedded_assignment",
            teacherId: teacher.id ?? null,
          });
          return true;
        }
      }
    }

    const jwtHit = this.classNamesInclude(principal.classNames, className);
    this._lastTeacherClassAccessVia = jwtHit ? "jwt_classNames" : null;
    pushStep(trace, {
      gate: "fallback_bo_class",
      result: jwtHit ? "allow" : "deny",
      via: jwtHit ? "jwt_classNames" : null,
      jwtClassNames: principal.classNames ?? [],
      studentClassName: className,
    });
    return jwtHit;
  }

  /**
   * GP-001 — identité enseignant Notes : session canonique uniquement.
   * principal.sub → users.id → teachers.user_id → teachers.id
   * Pas de publicId / identifier, pas de BackOffice (collectTeacherLookupKeysForPrincipal reste hors Notes).
   */
  async resolveTeacherPgIdForPrincipal(principal, schoolId) {
    const userId = String(principal?.sub ?? "").trim();
    if (!userId || !schoolId) return null;
    const teacher = await this.one(
      `SELECT t.id
       FROM users u
       INNER JOIN teachers t ON t.user_id = u.id AND t.school_id = u.school_id
       WHERE t.school_id = $1
         AND u.id::text = $2
       LIMIT 1`,
      [schoolId, userId],
    );
    return teacher?.id ?? null;
  }

  async resolveAcademicYearIdForEvaluation(evaluation) {
    const fromRow = String(evaluation?.academic_year_id ?? "").trim();
    if (fromRow) return fromRow;
    if (evaluation?.term_id) {
      const term = await this.one(
        `SELECT academic_year_id FROM terms WHERE id = $1 LIMIT 1`,
        [evaluation.term_id],
      );
      if (term?.academic_year_id) return term.academic_year_id;
    }
    if (evaluation?.class_id) {
      const klass = await this.one(
        `SELECT academic_year_id FROM classes WHERE id = $1 LIMIT 1`,
        [evaluation.class_id],
      );
      if (klass?.academic_year_id) return klass.academic_year_id;
    }
    return null;
  }

  async findActiveTeacherAssignmentRow({ teacherId, classId, subjectId, academicYearId }) {
    if (!teacherId || !classId || !subjectId || !academicYearId) return null;
    return this.one(
      `SELECT 1 AS ok
       FROM teacher_assignments ta
       WHERE ta.teacher_id = $1
         AND ta.class_id = $2
         AND ta.subject_id = $3
         AND ta.academic_year_id = $4
         AND lower(ta.status) = 'active'
       LIMIT 1
       FOR SHARE OF ta`,
      [teacherId, classId, subjectId, academicYearId],
    );
  }

  async teacherCanAccessStudentClass(principal, student, options = {}) {
    const { pushStep } = require("../lib/notesAuthzTrace");
    const { isTeacherPrincipal } = require("../lib/evaluationGradeEntry");
    const trace = this._activeNotesAuthzTrace;
    this._lastTeacherClassAccessVia = null;
    if (!options.force && !isTeacherPrincipal(principal)) {
      this._lastTeacherClassAccessVia = "non_teacher";
      return true;
    }
    const teacherId = await this.resolveTeacherPgIdForPrincipal(principal, student.school_id);
    pushStep(trace, { gate: "pg_teacher_lookup", teacherId: teacherId || null });
    if (!teacherId || !student.class_id) {
      this._lastTeacherClassAccessVia = null;
      return false;
    }
    const assignment = await this.one(
      `SELECT 1 AS ok
       FROM teacher_assignments ta
       WHERE ta.teacher_id = $1
         AND ta.class_id = $2
         AND lower(ta.status) = 'active'
       LIMIT 1
       FOR SHARE OF ta`,
      [teacherId, student.class_id],
    );
    if (assignment) {
      this._lastTeacherClassAccessVia = "pg_teacher_assignment";
      pushStep(trace, {
        gate: "pg_teacher_assignment",
        result: "allow",
        via: "pg_teacher_assignment",
        teacherId,
        classId: student.class_id,
      });
      return true;
    }
    pushStep(trace, { gate: "pg_teacher_assignment", result: "deny", teacherId, classId: student.class_id });
    return false;
  }

  /**
   * NOTES-P1 — écriture notes : teacher_assignments PostgreSQL actives
   * (teacher / class / subject / academic_year).
   * Identité : principal.sub → users.id → teachers.user_id. Pas de JWT classNames, pas de BO.
   */
  async teacherCanAccessEvaluation(principal, evaluation, student, options = {}) {
    const { pushStep } = require("../lib/notesAuthzTrace");
    const { isTeacherPrincipal } = require("../lib/evaluationGradeEntry");
    const trace = this._activeNotesAuthzTrace;
    this._lastTeacherEvaluationAccessVia = null;
    if (!options.force && !isTeacherPrincipal(principal)) {
      this._lastTeacherEvaluationAccessVia = "non_teacher";
      return true;
    }
    if (!evaluation?.class_id || !evaluation?.subject_id) {
      pushStep(trace, {
        gate: "evaluation_subject",
        result: "deny",
        reason: "missing_class_or_subject_id",
      });
      return false;
    }

    const principalSchool = String(principal.schoolCode ?? "")
      .trim()
      .toUpperCase();
    if (principalSchool && principalSchool !== "*") {
      const evaluationSchool = await this.one(`SELECT school_code FROM schools WHERE id = $1`, [
        evaluation.school_id,
      ]);
      const evaluationSchoolCode = String(evaluationSchool?.school_code ?? "")
        .trim()
        .toUpperCase();
      if (evaluationSchoolCode && evaluationSchoolCode !== principalSchool) {
        pushStep(trace, {
          gate: "evaluation_school",
          result: "deny",
          principalSchool,
          evaluationSchoolCode,
        });
        return false;
      }
    }

    const teacherId = await this.resolveTeacherPgIdForPrincipal(principal, evaluation.school_id);
    if (!teacherId) {
      pushStep(trace, { gate: "pg_teacher_lookup_for_evaluation", result: "miss" });
      return false;
    }
    const academicYearId = await this.resolveAcademicYearIdForEvaluation(evaluation);
    if (!academicYearId) {
      pushStep(trace, {
        gate: "pg_teacher_assignment_subject",
        result: "deny",
        reason: "missing_academic_year",
        teacherId,
        classId: evaluation.class_id,
        subjectId: evaluation.subject_id,
      });
      return false;
    }
    const assignment = await this.findActiveTeacherAssignmentRow({
      teacherId,
      classId: evaluation.class_id,
      subjectId: evaluation.subject_id,
      academicYearId,
    });
    if (assignment) {
      this._lastTeacherEvaluationAccessVia = "pg_teacher_assignment";
      pushStep(trace, {
        gate: "pg_teacher_assignment_subject",
        result: "allow",
        via: "pg_teacher_assignment",
        teacherId,
        classId: evaluation.class_id,
        subjectId: evaluation.subject_id,
        academicYearId,
      });
      return true;
    }
    pushStep(trace, {
      gate: "pg_teacher_assignment_subject",
      result: "deny",
      teacherId,
      classId: evaluation.class_id,
      subjectId: evaluation.subject_id,
      academicYearId,
    });
    return false;
  }

  /**
   * HOTFIX-PRE-E1-02 — Clés stables enseignant pour le principal (jamais par nom seul).
   */
  async collectTeacherLookupKeysForPrincipal(principal = {}, schoolId = null) {
    const keys = new Set();
    const add = (value) => {
      const text = String(value ?? "").trim();
      if (text) keys.add(text);
    };
    add(principal.sub);
    add(principal.publicId);
    add(principal.identifier);

    const state = (await this.getBackOfficeState()) ?? {};
    const principalSub = String(principal.sub ?? "").trim();
    const principalIdentifier = this.normalizeComparableText(principal.identifier);
    const linkedTeachers = (state.teachers ?? []).filter((row) => {
      if (principalSub && [row.userId, row.id, row.publicId].some((v) => String(v ?? "").trim() === principalSub)) {
        return true;
      }
      if (principalIdentifier && this.normalizeComparableText(row.identifier) === principalIdentifier) {
        return true;
      }
      return false;
    });
    for (const boTeacher of linkedTeachers) {
      add(boTeacher.id);
      add(boTeacher.publicId);
      add(boTeacher.userId);
      add(boTeacher.identifier);
    }

    if (schoolId && principalSub) {
      const byUser = await this.one(
        `SELECT t.teacher_code
         FROM teachers t
         LEFT JOIN users u ON u.id = t.user_id
         WHERE t.school_id = $1
           AND ${sqlTeacherIdentityEquals("t", "u", "$2")}
         LIMIT 1`,
        [schoolId, principalSub],
      );
      add(byUser?.teacher_code);
    }

    return [...keys];
  }

  /**
   * Résout la classe d'appel par classId / classCode uniquement — jamais par className.
   */
  async resolveAttendanceTargetClass(payload, principal, student) {
    const {
      requestedClassIdentity,
      classRowMatchesRequestedIdentity,
    } = require("../lib/presencesAttendanceAuthz");
    const requested = requestedClassIdentity(payload);
    const membershipId = String(principal.presenceSchoolId ?? "").trim();
    const schoolCode = String(principal.presenceLoginCode ?? principal.schoolCode ?? payload.schoolCode ?? "")
      .trim()
      .toUpperCase();

    if (requested.classId || requested.classCode) {
      const params = [];
      let sql = `SELECT cl.id, cl.class_code, cl.name, cl.school_id
         FROM classes cl
         JOIN schools s ON s.id = cl.school_id
         WHERE 1=1`;
      if (membershipId) {
        sql += ` AND cl.school_id = $${params.length + 1}::uuid`;
        params.push(membershipId);
      } else if (schoolCode && schoolCode !== "*") {
        sql += ` AND s.school_code = $${params.length + 1}`;
        params.push(schoolCode);
      }
      if (requested.classId && requested.classCode) {
        sql += ` AND cl.id::text = $${params.length + 1} AND cl.class_code = $${params.length + 2}`;
        params.push(requested.classId, requested.classCode);
      } else if (requested.classId) {
        sql += ` AND cl.id::text = $${params.length + 1}`;
        params.push(requested.classId);
      } else {
        sql += ` AND cl.class_code = $${params.length + 1}`;
        params.push(requested.classCode);
      }
      sql += ` LIMIT 1`;
      const row = await this.one(sql, params);
      if (!classRowMatchesRequestedIdentity(row, requested)) {
        return null;
      }
      return row;
    }

    if (student?.class_id) {
      return this.one(
        `SELECT cl.id, cl.class_code, cl.name, cl.school_id
         FROM classes cl WHERE cl.id = $1 LIMIT 1`,
        [student.class_id],
      );
    }
    return null;
  }

  async teacherHasActiveAssignmentForClassId(principal, classId, schoolId) {
    // RBAC-PROFILS-01 / S2 (D5) : garde décidée par les rôles porteurs de l'action,
    // jamais par le rôle primaire (contrat historique seulement sans portée HTTP).
    const { writeAuthority } = require("../lib/operationScope");
    const authority = writeAuthority(principal);
    if (authority === "establishment") return true;
    if (authority === "denied") return false;
    if (authority === "fallback" && principal.role !== "Enseignant") {
      return true;
    }
    const targetClassId = String(classId ?? "").trim();
    if (!targetClassId) {
      return false;
    }
    const lookupKeys = await this.collectTeacherLookupKeysForPrincipal(principal, schoolId);
    for (const lookupValue of lookupKeys) {
      const teacher = await this.one(
        `SELECT t.id
         FROM teachers t
         LEFT JOIN users u ON u.id = t.user_id
         WHERE t.school_id = $1
           AND ${sqlTeacherIdentityEquals("t", "u", "$2")}
         LIMIT 1`,
        [schoolId, lookupValue],
      );
      if (!teacher?.id) continue;
      const assignment = await this.one(
        `SELECT 1 AS ok
         FROM teacher_assignments ta
         WHERE ta.teacher_id = $1
           AND ta.class_id::text = $2
           AND ta.status = 'active'
         LIMIT 1`,
        [teacher.id, targetClassId],
      );
      if (assignment) return true;
    }
    return false;
  }

  async upsertAttendanceBatch(payload = {}, principal = {}) {
    await this.init();
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) {
      return [];
    }
    // MONO-FIX-A3 : tout le lot est validé avant la première écriture.
    require("../lib/attendanceStatus").assertAttendanceItemsStatuses(items);

    const { mergeAttendanceClassIdentity, mergeAttendanceTeacherKey } = require("../lib/presencesAttendanceAuthz");
    const saved = [];
    for (const item of items) {
      saved.push(
        await this.upsertAttendance(
          {
            ...item,
            ...mergeAttendanceClassIdentity(item, payload),
            ...mergeAttendanceTeacherKey(item, payload),
          },
          principal,
        ),
      );
    }

    this.cachedDataset = null;
    return saved;
  }

  /**
   * `options.writeGuard` (facultatif, interne serveur, jamais lu dans le corps client) rend
   * l'écriture conditionnelle et atomique pour l'appel en classe (CARTE-PR3-B) :
   *  - { mode: "create" } : insère seulement si aucune présence n'existe (ON CONFLICT DO NOTHING) ;
   *  - { mode: "correct_absent" } : ne remplace qu'une présence encore `absent`.
   * Si la garde empêche l'écriture, retourne null. Sans option : comportement inchangé.
   */
  async upsertAttendance(payload, principal = {}, options = {}) {
    // RBAC-PROFILS-01 / S2 : droits et portée relus sous verrou dans la transaction d'écriture.
    const { revalidateOncePerTransaction } = require("../lib/operationScope");
    principal = await revalidateOncePerTransaction(this, principal);
    const attendanceDate = this.parseDate(payload.date);
    if (!payload.studentId || !attendanceDate) {
      const error = new Error("Présence invalide");
      error.statusCode = 400;
      throw error;
    }

    const student = await this.resolveStudentForAttendance(payload, principal, { pedagogyStrict: true });
    if (!student) {
      const error = new Error("Élève ou classe introuvable pour l'appel");
      error.statusCode = 404;
      throw error;
    }

    await this.assertPrincipalStudentTenant(principal, student);

    const targetClass = await this.resolveAttendanceTargetClass(payload, principal, student);
    if (!targetClass?.id) {
      const error = new Error("Classe introuvable pour l'appel");
      error.statusCode = 404;
      throw error;
    }

    const { activeEnrollmentMatchesRequestedClass } = require("../lib/presencesAttendanceAuthz");
    const enrolledHere = activeEnrollmentMatchesRequestedClass(
      {
        classId: student.class_id,
        classCode: student.class_code,
        status: "active",
      },
      {
        classId: targetClass.id,
        classCode: targetClass.class_code,
      },
    );
    if (!enrolledHere) {
      const error = new Error("Accès refusé: élève non inscrit dans cette classe.");
      error.statusCode = 403;
      throw error;
    }

    if (!(await this.teacherHasActiveAssignmentForClassId(principal, targetClass.id, student.school_id))) {
      const error = new Error("Accès refusé: élève hors classe affectée.");
      error.statusCode = 403;
      throw error;
    }

    // MONO-REFRESH-R2 : un enseignant multirôle conserve le parcours enseignant
    // même si son rôle principal est Préfet. Les contrôles d'affectation
    // et d'isolement établissement sont déjà exécutés ci-dessus.
    const { isAttendanceTeacherPrincipal } = require("../lib/attendanceTeacherRole");
    const isEnseignant = isAttendanceTeacherPrincipal(principal);
    const teacherKey = isEnseignant
      ? String(principal.sub ?? "").trim()
      : this.extractExplicitTeacherKey(payload);
    if (!isEnseignant && !teacherKey) {
      throw this.teacherUnresolvedError(
        "ATTENDANCE_TEACHER_UNRESOLVED",
        "Clé enseignant explicite requise pour attribuer une présence (admin/direction).",
      );
    }
    const teacher = await this.findTeacherForAttendance(
      student.school_id,
      teacherKey,
      targetClass.id,
      isEnseignant ? "Enseignant" : principal.role,
    );
    // Enseignant : parcours inchangé (teacher_id nullable si pas de match fiche).
    // Admin/direction : refus 409 si non résolu / ambigu — jamais d'auteur inventé.
    if (!isEnseignant && !teacher) {
      throw this.teacherUnresolvedError(
        "ATTENDANCE_TEACHER_UNRESOLVED",
        "Enseignant introuvable, ambigu ou non affecté à cette classe.",
      );
    }
    const status = this.toAttendanceStatus(payload.status, payload.present);
    // D3.5b : Justifié = absence justifiée (pas de justificatif documentaire)
    const reason =
      payload.reason ?? (status === "excused" ? "Absence justifiée" : null);
    const guardMode = options?.writeGuard?.mode;
    if (guardMode !== undefined && guardMode !== "create" && guardMode !== "correct_absent") {
      throw new Error("ATTENDANCE_WRITE_GUARD_INVALID");
    }
    const conflictClause = guardMode === "create"
      ? "DO NOTHING"
      : `DO UPDATE SET
         status = EXCLUDED.status,
         reason = EXCLUDED.reason,
         teacher_id = EXCLUDED.teacher_id,
         class_id = EXCLUDED.class_id,
         updated_at = NOW()${guardMode === "correct_absent" ? "\n       WHERE attendance.status = 'absent'" : ""}`;
    const row = await this.one(
      `INSERT INTO attendance (school_id, student_id, class_id, teacher_id, attendance_date, status, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (school_id, student_id, attendance_date)
       ${conflictClause}
       RETURNING id`,
      [
        student.school_id,
        student.id,
        targetClass.id,
        teacher?.id ?? null,
        attendanceDate,
        status,
        reason,
      ],
    );

    if (!row?.id && guardMode) return null;
    return this.getAttendanceById(row.id);
  }

  async getAttendanceById(id) {
    const attendance = await this.one(
      `SELECT a.*, st.student_code, s.login_code, cl.name AS class_name, cl.class_code, a.class_id
       FROM attendance a
       JOIN schools s ON s.id = a.school_id
       JOIN students st ON st.id = a.student_id
       LEFT JOIN classes cl ON cl.id = a.class_id
       WHERE a.id = $1`,
      [id]
    );
    return attendance ? this.mapAttendance(attendance) : null;
  }

  /** Appelé uniquement par runDemoSeedTransaction, sur le client de sa transaction. */
  async seedIfEmpty(client) {
    if (!client) {
      throw new Error("seedIfEmpty: client transactionnel du seed obligatoire (#1219)");
    }
    const existing = (await client.query("SELECT COUNT(*)::int AS count FROM countries")).rows[0];
    if (existing.count > 0) {
      return;
    }
    const maps = await this.seedReferenceData(client);
    await this.seedAcademicData(client, maps);
  }

  async seedReferenceData(client) {
    const countryIds = new Map();
    const schoolIds = new Map();
    const userIds = new Map();

    for (const country of seedData.countries) {
      const row = await this.insertOne(
        client,
        `INSERT INTO countries (name, iso_code, phone_code, currency, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [country.name, country.code, country.phonePrefix, country.currency, country.status !== "Suspendu"]
      );
      countryIds.set(country.code, row.id);
      if (country.name === "République Démocratique du Congo") {
        countryIds.set("RDC", row.id);
      }
    }

    for (const school of seedData.platformSchools) {
      const countryId = countryIds.get(this.getCountryCodeForSchool(school)) ?? countryIds.get("CD") ?? [...countryIds.values()][0];
      const row = await insertOrReuseDemoSchool(client, {
        source: "boot:seedReferenceData",
        schoolCode: school.code,
        insertSql: `INSERT INTO schools (country_id, school_code, name, logo_url, address, city, phone, email, school_type, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
         ON CONFLICT (school_code) DO NOTHING
         RETURNING id`,
        params: [
          countryId,
          school.code,
          school.name,
          school.logoUrl ?? "",
          school.address ?? "",
          school.city ?? "",
          school.phone ?? "",
          school.email ?? "",
          school.type ?? "Établissement",
          this.toDbStatus(school.status),
        ],
      });
      schoolIds.set(school.code, row.id);
    }

    for (const subscription of seedData.subscriptions) {
      const schoolId = schoolIds.get(subscription.schoolCode);
      if (!schoolId) continue;
      await client.query(
        `INSERT INTO subscriptions (school_id, plan_name, price_per_student, billing_currency, billing_cycle, status, start_date, end_date)
         VALUES ($1, $2, $3, $4, 'monthly', $5, $6, $7)`,
        [
          schoolId,
          subscription.plan,
          subscription.monthlyPrice ?? 0,
          subscription.currency,
          this.toSubscriptionStatus(subscription.status, subscription.paymentStatus),
          this.parseDate(subscription.startDate),
          this.parseDate(subscription.endDate),
        ]
      );
    }

    for (const user of seedData.userAccounts) {
      if (isStudentDemoAccount(user)) continue;
      const platform = user.schoolCode === "*";
      const schoolId = platform ? null : schoolIds.get(user.schoolCode) ?? null;
      // #1219 : jamais de compte établissement inséré avec school_id NULL.
      if (!platform && !schoolId) continue;
      const { passwordHash, pinHash } = hashSeedUserSecrets(user);
      const row = await upsertSeedUser(
        client,
        {
          school_id: schoolId,
          user_code: user.publicId,
          first_name: user.firstName,
          last_name: user.lastName,
          email: user.email ?? "",
          phone: user.phone ?? "",
          password_hash: passwordHash,
          pin_hash: pinHash,
          role: canonicalPersistedRole(user.role),
          status: this.toDbStatus(user.status),
          last_login_at: this.parseDate(user.lastLoginAt),
        },
        { source: "boot:seedReferenceData", platform },
      );
      userIds.set(user.id, row.id);
      userIds.set(user.phone, row.id);
    }

    return { countryIds, schoolIds, userIds };
  }

  async seedAcademicData(client, maps) {
    const schoolId = maps.schoolIds.get(seedData.school.code);
    const academicYear = await this.insertOne(
      client,
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1, $2, $3, $4, TRUE, 'open')
       ON CONFLICT (school_id, name) DO UPDATE SET is_current = TRUE
       RETURNING id`,
      [schoolId, seedData.school.schoolYear ?? "2025-2026", "2025-09-01", "2026-08-31"]
    );
    const term = await this.insertOne(
      client,
      `INSERT INTO terms (academic_year_id, name, start_date, end_date, status)
       VALUES ($1, 'Trimestre 1', '2025-09-01', '2025-12-31', 'published')
       ON CONFLICT (academic_year_id, name) DO UPDATE SET status = EXCLUDED.status
       RETURNING id`,
      [academicYear.id]
    );
    const classIds = new Map();
    const subjectIds = new Map();
    const teacherIds = new Map();
    const studentIds = new Map();

    for (const schoolClass of seedData.classes) {
      const row = await this.insertOne(
        client,
        `INSERT INTO classes (school_id, academic_year_id, class_code, name, level, section, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'active')
         ON CONFLICT (class_code) DO UPDATE SET name = EXCLUDED.name
           WHERE classes.school_id = EXCLUDED.school_id
         RETURNING id`,
        [schoolId, academicYear.id, schoolClass.publicId, schoolClass.name, schoolClass.level, schoolClass.track]
      ).then((r) => requireSameTenantRow(r, { table: "classes", codeColumn: "class_code", code: schoolClass.publicId, schoolId }));
      classIds.set(schoolClass.name, row.id);
      classIds.set(schoolClass.id, row.id);
    }

    for (const course of seedData.courses) {
      const subjectCode = this.subjectCode(course.name);
      if (subjectIds.has(subjectCode)) continue;
      const row = await this.insertOne(
        client,
        `INSERT INTO subjects (school_id, subject_code, name, coefficient, status)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT (school_id, subject_code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [schoolId, subjectCode, course.name, course.coefficient ?? 1]
      );
      subjectIds.set(subjectCode, row.id);
      subjectIds.set(course.name, row.id);
    }

    for (const teacher of seedData.teachers) {
      const userId = maps.userIds.get(teacher.phone) ?? null;
      const row = await this.insertOne(
        client,
        `INSERT INTO teachers (school_id, user_id, teacher_code, speciality, hire_date, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         ON CONFLICT (teacher_code) DO UPDATE SET speciality = EXCLUDED.speciality
           WHERE teachers.school_id = EXCLUDED.school_id
         RETURNING id`,
        [schoolId, userId, teacher.publicId, teacher.mainSubject, "2025-09-01"]
      ).then((r) => requireSameTenantRow(r, { table: "teachers", codeColumn: "teacher_code", code: teacher.publicId, schoolId }));
      teacherIds.set(teacher.id, row.id);
      teacherIds.set(teacher.publicId, row.id);

      if (!userId) {
        const createdUser = await upsertSeedUser(
          client,
          {
            school_id: schoolId,
            user_code: `USR-${teacher.publicId}`,
            first_name: teacher.firstName,
            last_name: teacher.name.replace(teacher.firstName, "").trim() || teacher.name,
            email: teacher.email,
            phone: teacher.phone,
            password_hash: null,
            pin_hash: hashSecret(teacher.password),
            role: "TEACHER",
            status: "active",
          },
          { source: "boot:seedAcademicData:teacher" },
        );
        await client.query("UPDATE teachers SET user_id = $1 WHERE id = $2", [createdUser.id, row.id]);
      }
    }

    for (const student of seedData.students) {
      const [firstName, ...lastNameParts] = String(student.name).split(" ");
      const row = await this.insertOne(
        client,
        `INSERT INTO students (school_id, student_code, first_name, last_name, gender, birth_date, birth_place, photo_url, parent_phone, parent_email, status)
         VALUES ($1, $2, $3, $4, $5, $6, '', '', $7, $8, $9)
         ON CONFLICT (student_code) DO UPDATE SET first_name = EXCLUDED.first_name
           WHERE students.school_id = EXCLUDED.school_id
         RETURNING id, student_code`,
        [
          schoolId,
          student.matricule,
          student.firstName ?? firstName,
          lastNameParts.join(" ") || student.name,
          student.gender,
          this.parseDate(student.birthDate),
          student.parentPhone,
          student.parentEmail,
          student.archived ? "archived" : "active",
        ]
      ).then((r) => requireSameTenantRow(r, { table: "students", codeColumn: "student_code", code: student.matricule, schoolId }));
      studentIds.set(student.id, row.id);
      studentIds.set(student.matricule, row.id);
      studentIds.set(row.student_code, row.id);

      const studentLogin = resolveStudentDemoLoginIdentity(student, seedData.userAccounts);
      await upsertSeedUser(
        client,
        {
          school_id: schoolId,
          user_code: row.student_code,
          first_name: student.firstName ?? firstName,
          last_name: lastNameParts.join(" ") || student.name,
          email: studentLogin.email,
          phone: studentLogin.phone,
          password_hash: null,
          pin_hash: hashSecret(student.pin ?? "1234"),
          role: "STUDENT",
          status: student.archived ? "archived" : "active",
        },
        { source: "boot:seedAcademicData:student" },
      );

      const classId = classIds.get(student.className);
      if (classId) {
        await client.query(
          `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, enrollment_date, status)
           VALUES ($1, $2, $3, $4, '2025-09-01', 'active')
           ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = EXCLUDED.class_id`,
          [schoolId, row.id, classId, academicYear.id]
        );
      }
    }

    for (const teacher of seedData.teachers) {
      const teacherId = teacherIds.get(teacher.id);
      for (const assignment of teacher.assignments ?? []) {
        const classId = classIds.get(assignment.className);
        const subjectId = subjectIds.get(assignment.course) ?? subjectIds.get(this.subjectCode(assignment.course));
        if (!teacherId || !classId || !subjectId) continue;
        await client.query(
          `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status)
           VALUES ($1, $2, $3, $4, $5, 'primary', 'active')
           ON CONFLICT DO NOTHING`,
          [schoolId, teacherId, classId, subjectId, academicYear.id]
        );
      }
    }

    for (const note of seedData.notes) {
      const student = seedData.students.find((item) => item.id === note.studentId);
      const studentId = studentIds.get(note.studentId);
      const classId = student ? classIds.get(student.className) : null;
      const subjectId = subjectIds.get(note.subject);
      // Lot 2 — seed démo : pas d'auteur inventé (premier teacher) si authorId absent/non mappé.
      const teacherId = teacherIds.get(note.authorId);
      if (!studentId || !classId || !subjectId || !teacherId) continue;
      await client.query(
        `INSERT INTO grades (school_id, student_id, class_id, subject_id, teacher_id, term_id, grade_type, score, max_score, coefficient, comment)
         VALUES ($1, $2, $3, $4, $5, $6, 'devoir', $7, $8, $9, '')`,
        [schoolId, studentId, classId, subjectId, teacherId, term.id, note.value, note.scale ?? 20, note.evaluationCoefficient ?? 1]
      );
    }

    for (const presence of seedData.presences) {
      const student = seedData.students.find((item) => item.id === presence.studentId);
      const studentId = studentIds.get(presence.studentId);
      const classId = student ? classIds.get(student.className) : null;
      if (!studentId || !classId) continue;
      await client.query(
        `INSERT INTO attendance (school_id, student_id, class_id, teacher_id, attendance_date, status, reason)
         VALUES ($1, $2, $3, NULL, $4, $5, '')`,
        [schoolId, studentId, classId, presence.date, this.toAttendanceStatus(presence.status, presence.present)]
      );
    }

    for (const payment of seedData.payments) {
      const studentId = studentIds.get(payment.studentId);
      if (!studentId) continue;
      await client.query(
        `INSERT INTO payments (school_id, student_id, payment_code, amount, currency, payment_method, payment_status, payment_date, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Frais scolaires')`,
        [schoolId, studentId, payment.publicId, payment.amount, seedData.school.currency, this.toPaymentMethod(payment.method), this.toPaymentStatus(payment.status), payment.date]
      );
    }

    for (const announcement of seedData.announcements) {
      await client.query(
        `INSERT INTO announcements (school_id, title, message, target_role, published_at, status)
         VALUES ($1, $2, $3, 'ALL', $4, 'published')`,
        [schoolId, announcement.title, announcement.message, this.parseDate(announcement.date)]
      );
    }

    for (const notification of seedData.platformNotifications) {
      await client.query(
        `INSERT INTO notifications (school_id, title, message, type, channel, status, sent_at)
         VALUES ($1, $2, $3, $4, 'app', $5, $6)`,
        [schoolId, notification.title, notification.message, notification.type, notification.status === "Lu" ? "read" : "sent", this.parseDate(notification.date)]
      );
    }

    await client.query(
      `INSERT INTO audit_logs (school_id, action, entity_type, entity_id, new_value)
       VALUES ($1, 'seed_database', 'system', 'postgres', $2)`,
      [schoolId, JSON.stringify({ source: "backend/data.js", tables: "mvp" })]
    );
  }

  insertOne(client, sql, params) {
    return client.query(sql, params).then((result) => result.rows[0]);
  }

  /** Seed démo (#1219) : appelé uniquement dans runDemoSeedTransaction. */
  async ensurePlatformReferenceData() {
    // #1219 : seuls les établissements marqués démo sont résolus ; le school_code seul ne suffit pas.
    // Sans établissement démo (base non créée par le seed), aucune écriture : ni pays, ni compte
    // plateforme, ni compte établissement.
    const schoolRows = await this.all(DEMO_SCHOOLS_BY_CODE_SQL);
    if (!schoolRows.length) return;

    // #1219 : un pays existant n'est jamais modifié par le seed (is_active compris).
    for (const country of seedData.countries) {
      await this.query(
        `INSERT INTO countries (name, iso_code, phone_code, currency, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         ON CONFLICT (iso_code) DO NOTHING`,
        [country.name, country.code, country.phonePrefix, country.currency, country.status !== "Suspendu"]
      );
    }

    const schoolIds = new Map(schoolRows.map((school) => [school.school_code, school.id]));
    const platformRoles = new Set([
      "Super Administrateur Somafrik",
      "Admin Pays",
      "Admin School",
      "Proviseur",
      "Directeur",
      "Préfet des études",
      "Secrétaire",
    ]);

    for (const user of seedData.userAccounts.filter((item) => platformRoles.has(item.role))) {
      const platform = user.schoolCode === "*";
      const schoolId = platform ? null : schoolIds.get(user.schoolCode) ?? null;
      // #1219 : aucun compte établissement sans établissement démo (jamais de school_id NULL).
      if (!platform && !schoolId) continue;
      const { passwordHash, pinHash } = hashSeedUserSecrets(user);
      await upsertSeedUser(
        this,
        {
          school_id: schoolId,
          user_code: user.publicId,
          first_name: user.firstName,
          last_name: user.lastName,
          email: user.email ?? "",
          phone: user.phone ?? "",
          password_hash: passwordHash,
          pin_hash: pinHash,
          role: canonicalPersistedRole(user.role),
          status: this.toDbStatus(user.status),
          last_login_at: this.parseDate(user.lastLoginAt),
        },
        { source: "boot:ensurePlatformReferenceData", platform },
      );
    }
  }

  /** Seed démo (#1219) : comptes Élève manquants, établissements démo uniquement. */
  async ensureStudentUsers() {
    const inserted = await this.all(
      `INSERT INTO users (school_id, user_code, first_name, last_name, email, phone, password_hash, pin_hash, role, status)
       SELECT st.school_id, st.student_code, st.first_name, st.last_name, '', '',
              NULL, $1, 'STUDENT', st.status
       FROM students st
       JOIN demo_seed_schools dss ON dss.school_id = st.school_id
       LEFT JOIN users u ON u.school_id = st.school_id AND u.user_code = st.student_code
       WHERE u.id IS NULL
       ON CONFLICT (user_code) DO NOTHING
       RETURNING id`,
      [hashSecret("1234")],
    );
    for (const row of inserted) {
      await recordSeedAccountProvenance(this, row.id, "boot:ensureStudentUsers");
    }
  }

  /** Seed démo (#1219) : appelé uniquement dans runDemoSeedTransaction. */
  async ensureDemoWebAccounts() {
    const demoSchoolCode = seedData.school.code;
    const demoPasswordHash = hashSecret("1234");
    const schoolRows = await this.all(DEMO_SCHOOLS_BY_CODE_SQL);
    if (!schoolRows.length) return;
    const schoolIds = new Map(schoolRows.map((school) => [school.school_code, school.id]));
    const demoRoles = new Set(["Enseignant", "Parent"]);

    for (const user of seedData.userAccounts.filter((item) => demoRoles.has(item.role))) {
      const platform = user.schoolCode === "*";
      const schoolId = platform ? null : schoolIds.get(user.schoolCode) ?? null;
      if (!schoolId && !platform) {
        continue;
      }
      // #1219 : plus de try/catch silencieux. Une collision annule toute la transaction du seed.
      await upsertSeedUser(
        this,
        {
          school_id: schoolId,
          user_code: user.publicId,
          first_name: user.firstName,
          last_name: user.lastName,
          email: user.email ?? "",
          phone: user.phone ?? "",
          password_hash: hashSecret(user.password),
          pin_hash: hashSecret(user.temporaryPassword || user.password || "1234"),
          role: canonicalPersistedRole(user.role),
          status: this.toDbStatus(user.status),
          last_login_at: this.parseDate(user.lastLoginAt),
        },
        { source: "boot:ensureDemoWebAccounts", platform },
      );
    }

    const demoSchoolId = schoolIds.get(demoSchoolCode);
    if (demoSchoolId) {
      // #1219 : complète uniquement les secrets absents des comptes créés par CETTE transaction
      // de seed (provenance horodatée now() = début de transaction). Un compte préexistant,
      // même issu d'un seed antérieur, n'est jamais modifié hors du canal reset.
      await this.query(
        `UPDATE users u
         SET password_hash = COALESCE(password_hash, $1),
             pin_hash = COALESCE(pin_hash, $1)
         WHERE u.school_id = $2
           AND u.role IN ('TEACHER', 'PARENT', 'STUDENT')
           AND (u.password_hash IS NULL OR u.pin_hash IS NULL)
           AND EXISTS (
             SELECT 1 FROM seed_account_provenance sap
             WHERE sap.user_id = u.id AND sap.created_at = now()
           )`,
        [demoPasswordHash, demoSchoolId]
      );
    }

    this.cachedDataset = null;
  }

  /** Seed démo (#1219) : établissement démo marqué uniquement. */
  async ensureV2Data() {
    const school = await this.one(
      `SELECT s.id FROM schools s JOIN demo_seed_schools dss ON dss.school_id = s.id WHERE s.school_code = $1`,
      [seedData.school.code],
    );
    if (!school) return;

    const existingExam = await this.one("SELECT id FROM exams WHERE school_id = $1 LIMIT 1", [school.id]);
    await this.ensureV2Roles(school.id);
    await this.ensureSubjectScopes(school.id);

    if (existingExam) {
      return;
    }

    const year = await this.one(
      "SELECT id FROM academic_years WHERE school_id = $1 AND is_current = TRUE ORDER BY created_at DESC LIMIT 1",
      [school.id]
    );
    const term = year
      ? await this.one("SELECT id FROM terms WHERE academic_year_id = $1 ORDER BY created_at LIMIT 1", [year.id])
      : null;
    const classes = await this.all("SELECT id, name FROM classes WHERE school_id = $1 ORDER BY created_at LIMIT 3", [school.id]);
    const subjects = await this.all("SELECT id, name, subject_code FROM subjects WHERE school_id = $1 ORDER BY created_at LIMIT 3", [school.id]);
    const students = await this.all("SELECT id, student_code FROM students WHERE school_id = $1 ORDER BY created_at LIMIT 8", [school.id]);
    const adminUser = await this.one(
      "SELECT id FROM users WHERE school_id = $1 AND role IN ('SCHOOL_ADMIN', 'PROVISEUR', 'PRINCIPAL') ORDER BY created_at LIMIT 1",
      [school.id]
    );

    for (let index = 0; index < Math.min(classes.length, subjects.length); index += 1) {
      const schoolClass = classes[index];
      const subject = subjects[index];
      const examCode = `EXA-2026-${String(index + 1).padStart(4, "0")}`;
      const exam = await this.insertOne(
        this,
        `INSERT INTO exams (school_id, class_id, subject_id, term_id, exam_code, name, exam_type, exam_date, status, created_by, published_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (exam_code) DO UPDATE SET status = EXCLUDED.status
           WHERE exams.school_id = EXCLUDED.school_id
         RETURNING id`,
        [
          school.id,
          schoolClass.id,
          subject.id,
          term?.id ?? null,
          examCode,
          `${["Interrogation", "Examen blanc", "Examen final"][index]} - ${subject.name}`,
          ["Interrogation", "Examen blanc", "Examen final"][index],
          `2026-06-${String(10 + index).padStart(2, "0")}`,
          index === 0 ? "completed" : "validated",
          adminUser?.id ?? null,
        ]
      ).then((r) => requireSameTenantRow(r, { table: "exams", codeColumn: "exam_code", code: examCode, schoolId: school.id }));

      for (const [studentIndex, student] of students.slice(0, 5).entries()) {
        const score = 10 + ((studentIndex + index) % 9);
        await this.query(
          `INSERT INTO exam_results (school_id, exam_id, student_id, score, max_score, mention, observation, status, created_by)
           VALUES ($1, $2, $3, $4, 20, $5, $6, 'published', $7)
           ON CONFLICT (exam_id, student_id) DO UPDATE SET score = EXCLUDED.score, mention = EXCLUDED.mention`,
          [
            school.id,
            exam.id,
            student.id,
            score,
            this.mentionForScore(score),
            score >= 10 ? "Résultat validé" : "Suivi pédagogique recommandé",
            adminUser?.id ?? null,
          ]
        );
      }
    }

    for (const [index, student] of students.slice(0, 5).entries()) {
      const docs = [
        ["CERTIFICAT_SCOLARITE", "Certificat de scolarité"],
        ["BULLETIN", "Bulletin PDF"],
        ["RELEVE_NOTES", "Relevé de notes"],
      ];
      for (const [docIndex, [type, title]] of docs.entries()) {
        await this.query(
          `INSERT INTO student_documents (school_id, student_id, document_code, document_type, title, format, version, storage_key, generated_by, metadata)
           VALUES ($1, $2, $3, $4, $5, 'PDF', 1, $6, $7, $8)
           ON CONFLICT (document_code) DO NOTHING`,
          [
            school.id,
            student.id,
            `DOC-2026-${String(index + 1).padStart(4, "0")}-${docIndex + 1}`,
            type,
            `${title} - ${student.student_code}`,
            `documents/${student.student_code}/${type.toLowerCase()}-v1.pdf`,
            adminUser?.id ?? null,
            JSON.stringify({ generatedBy: "Somafrik V2", preservedHistory: true }),
          ]
        );
      }
    }

    if (year && students[0]) {
      await this.query(
        `INSERT INTO promotion_decisions (school_id, academic_year_id, student_id, decision, reason, decided_by, decided_at)
         VALUES ($1, $2, $3, 'promoted', 'Moyenne suffisante', $4, NOW())
         ON CONFLICT (academic_year_id, student_id) DO NOTHING`,
        [school.id, year.id, students[0].id, adminUser?.id ?? null]
      );
    }
  }

  async ensureV2Roles(schoolId) {
    const roles = [
      ["USR-PROVISEUR-0001", "Amina", "Proviseur", "proviseur@somafrik.app", "PROVISEUR"],
      ["USR-PREFET-0001", "Samuel", "Préfet", "prefet@somafrik.app", "PREFET_ETUDES"],
    ];

    for (const [code, firstName, lastName, email, role] of roles) {
      // #1219 : plus de promotion de rôle ni de changement d'e-mail d'un compte existant.
      await upsertSeedUser(
        this,
        {
          school_id: schoolId,
          user_code: code,
          first_name: firstName,
          last_name: lastName,
          email,
          phone: null,
          password_hash: hashSecret("1234"),
          pin_hash: null,
          role,
          status: "active",
        },
        { source: "boot:ensureV2Roles" },
      );
    }
  }

  async ensureSubjectScopes(schoolId) {
    await this.query(
      `INSERT INTO subject_class_assignments (school_id, subject_id, class_id, level, status)
       SELECT s.school_id, s.id, cl.id, NULL, 'active'
       FROM subjects s
       JOIN classes cl ON cl.school_id = s.school_id
       WHERE s.school_id = $1
       ON CONFLICT DO NOTHING`,
      [schoolId]
    );
  }

  async getSubjectsV2(query = {}) {
    await this.init();
    const schoolCode = String(query.schoolCode ?? "").trim().toUpperCase();
    const params = [];
    let sql = `
      SELECT sub.*, s.school_code, c.iso_code AS country_code,
             COUNT(DISTINCT sca.class_id) AS class_count,
             COUNT(DISTINCT ta.teacher_id) AS teacher_count,
             COUNT(DISTINCT g.id) AS grade_count,
             COALESCE(json_agg(DISTINCT cl.name) FILTER (WHERE cl.name IS NOT NULL), '[]') AS classes,
             COALESCE(json_agg(DISTINCT u.first_name || ' ' || u.last_name) FILTER (WHERE u.id IS NOT NULL), '[]') AS teachers
      FROM subjects sub
      JOIN schools s ON s.id = sub.school_id
      JOIN countries c ON c.id = s.country_id
      LEFT JOIN subject_class_assignments sca ON sca.subject_id = sub.id
      LEFT JOIN classes cl ON cl.id = sca.class_id
      LEFT JOIN teacher_assignments ta ON ta.subject_id = sub.id
      LEFT JOIN teachers t ON t.id = ta.teacher_id
      LEFT JOIN users u ON u.id = t.user_id
      LEFT JOIN grades g ON g.subject_id = sub.id
    `;
    if (schoolCode && schoolCode !== "*") {
      params.push(schoolCode);
      sql += ` WHERE (upper(s.school_code) = $1 OR upper(coalesce(s.login_code, '')) = $1)`;
    }
    sql += `
      GROUP BY sub.id, s.school_code, c.iso_code
      ORDER BY sub.created_at, sub.subject_code
    `;
    const rows = await this.all(sql, params);
    return rows.map((row) => ({
      id: row.id,
      schoolId: row.school_id,
      schoolCode: row.school_code,
      countryCode: row.country_code,
      code: row.subject_code,
      name: row.name,
      coefficient: Number(row.coefficient),
      level: row.level ?? "Tous niveaux",
      description: row.description ?? "",
      status: this.fromAcademicStatus(row.status),
      classCount: Number(row.class_count),
      teacherCount: Number(row.teacher_count),
      gradeCount: Number(row.grade_count),
      classes: row.classes ?? [],
      teachers: row.teachers ?? [],
      canDelete: Number(row.grade_count) === 0,
      createdAt: this.formatDate(row.created_at),
    }));
  }

  async createSubject(payload) {
    await this.init();
    const school = await this.getSchoolByCode(payload.schoolCode ?? seedData.school.code);
    if (!school) throw new Error("Établissement introuvable");
    for (const field of ["name", "code"]) {
      if (!payload[field]) throw new Error(`Champ obligatoire: ${field}`);
    }

    const row = await this.one(
      `INSERT INTO subjects (school_id, subject_code, name, coefficient, level, description, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (school_id, subject_code) DO UPDATE SET
         name = EXCLUDED.name,
         coefficient = EXCLUDED.coefficient,
         level = EXCLUDED.level,
         description = EXCLUDED.description,
         status = EXCLUDED.status,
         updated_at = NOW()
       RETURNING id`,
      [
        school.id,
        String(payload.code).trim().toUpperCase(),
        String(payload.name).trim(),
        Number(payload.coefficient ?? 1),
        String(payload.level ?? "Tous niveaux").trim(),
        String(payload.description ?? "").trim(),
        this.toAcademicStatus(payload.status ?? "Actif"),
      ]
    );
    this.cachedDataset = null;
    await this.recordAudit({
      schoolCode: payload.schoolCode ?? seedData.school.code,
      action: "subject_upsert",
      entityType: "subject",
      entityId: String(payload.code).trim().toUpperCase(),
      newValue: payload,
    });
    return { id: row.id, message: "Cours enregistré" };
  }

  async deleteSubject(subjectCode, schoolCode) {
    await this.init();
    const school = await this.getSchoolByCode(schoolCode);
    if (!school) throw new Error("Établissement introuvable");
    const normalizedCode = String(subjectCode).trim().toUpperCase();
    const subject = await this.one(
      "SELECT id, subject_code FROM subjects WHERE school_id = $1 AND subject_code = $2",
      [school.id, normalizedCode],
    );
    if (!subject) throw new Error("Cours introuvable");
    const usage = await this.one("SELECT COUNT(*)::int AS count FROM grades WHERE subject_id = $1", [subject.id]);
    if (usage.count > 0) {
      const error = new Error("Suppression refusée: le cours possède déjà des notes");
      error.statusCode = 409;
      throw error;
    }
    await this.query("DELETE FROM subjects WHERE id = $1", [subject.id]);
    this.cachedDataset = null;
    await this.recordAudit({
      schoolCode,
      action: "subject_delete",
      entityType: "subject",
      entityId: subject.subject_code,
    });
    return { message: "Cours supprimé" };
  }

  async resolveAcademicYearSchoolRecord(input = {}) {
    const schoolId = String(input.schoolId ?? "").trim();
    if (schoolId) {
      return this.one(
        `SELECT s.id, s.login_code, c.iso_code AS country_code
         FROM schools s
         JOIN countries c ON c.id = s.country_id
         WHERE s.id::text = $1
         LIMIT 1`,
        [schoolId],
      );
    }
    const schoolCode = String(input.schoolCode ?? "").trim().toUpperCase();
    if (!schoolCode) return null;
    const byLogin = await this.one(
      `SELECT s.id, s.login_code, c.iso_code AS country_code
       FROM schools s
       JOIN countries c ON c.id = s.country_id
       WHERE upper(btrim(s.login_code)) = $1
       LIMIT 1`,
      [schoolCode],
    );
    if (byLogin) return byLogin;
    const school = await this.ensureSchoolFromBackOfficeRecord(schoolCode);
    if (!school) return null;
    return this.one(
      `SELECT s.id, s.login_code, c.iso_code AS country_code
       FROM schools s
       JOIN countries c ON c.id = s.country_id
       WHERE s.id::text = $1
       LIMIT 1`,
      [school.id],
    );
  }

  async getAcademicYearsV2(scope = { mode: "all" }) {
    await this.init();
    const { sqlAcademicYearScope } = require("../lib/academicYearSchoolScope");
    const params = [];
    const where = sqlAcademicYearScope(scope, params);
    const rows = await this.all(
      `
      SELECT ay.*, s.login_code, c.iso_code AS country_code,
             COUNT(DISTINCT e.id) AS enrollment_count,
             COUNT(DISTINCT g.id) AS grade_count,
             COUNT(DISTINCT pd.id) AS decision_count
      FROM academic_years ay
      JOIN schools s ON s.id = ay.school_id
      JOIN countries c ON c.id = s.country_id
      LEFT JOIN enrollments e ON e.academic_year_id = ay.id
      LEFT JOIN terms tm ON tm.academic_year_id = ay.id
      LEFT JOIN grades g ON g.term_id = tm.id
      LEFT JOIN promotion_decisions pd ON pd.academic_year_id = ay.id
      WHERE ${where}
      GROUP BY ay.id, s.login_code, c.iso_code
      ORDER BY ay.start_date DESC NULLS LAST, ay.created_at DESC
    `,
      params,
    );
    return rows.map((row) => this.mapAcademicYearV2(row));
  }

  async createAcademicYearV2(input = {}) {
    await this.init();
    const schoolIdInput = String(input.schoolId ?? "").trim();
    const schoolCode = String(input.schoolCode ?? "").trim().toUpperCase();
    const name = String(input.name ?? "").trim();
    const startDate = String(input.startDate ?? "").trim();
    const endDate = String(input.endDate ?? "").trim();
    const isCurrent = input.isCurrent !== false;
    if (
      (!schoolIdInput && !schoolCode) ||
      !name ||
      !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endDate)
    ) {
      const error = new Error("Établissement, nom, date de début et date de fin sont requis.");
      error.statusCode = 400;
      throw error;
    }
    if (startDate >= endDate) {
      const error = new Error("La date de fin doit être postérieure à la date de début.");
      error.statusCode = 400;
      throw error;
    }
    const school = await this.resolveAcademicYearSchoolRecord(input);
    if (!school) {
      const error = new Error("Établissement introuvable.");
      error.statusCode = 404;
      throw error;
    }
    const loginCode = String(school.login_code ?? "").trim().toUpperCase();
    if (!loginCode) {
      const error = new Error("Établissement sans code public canonique.");
      error.statusCode = 403;
      throw error;
    }
    const duplicate = await this.one(
      "SELECT id FROM academic_years WHERE school_id = $1 AND lower(btrim(name)) = lower(btrim($2))",
      [school.id, name],
    );
    if (duplicate) {
      const error = new Error(`L'année scolaire « ${name} » existe déjà pour cet établissement.`);
      error.statusCode = 409;
      throw error;
    }
    if (isCurrent) {
      await this.query("UPDATE academic_years SET is_current = FALSE, updated_at = NOW() WHERE school_id = $1", [school.id]);
    }
    const row = await this.one(
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1, $2, $3, $4, $5, 'open') RETURNING *`,
      [school.id, name, startDate, endDate, isCurrent],
    );
    return this.mapAcademicYearV2({
      ...row,
      login_code: loginCode,
      country_code: school.country_code ?? null,
    });
  }

  async getAcademicYearV2ById(id) {
    await this.init();
    const yearId = String(id ?? "").trim();
    if (!yearId) return null;
    const row = await this.one(
      `SELECT ay.*, s.login_code, c.iso_code AS country_code
       FROM academic_years ay
       JOIN schools s ON s.id = ay.school_id
       JOIN countries c ON c.id = s.country_id
       WHERE ay.id::text = $1
       LIMIT 1`,
      [yearId],
    );
    return row ? this.mapAcademicYearV2(row) : null;
  }

  async updateAcademicYearV2(id, input = {}) {
    await this.init();
    const yearId = String(id ?? "").trim();
    if (!yearId) {
      const error = new Error("Identifiant d'année scolaire requis.");
      error.statusCode = 400;
      throw error;
    }
    if (Object.prototype.hasOwnProperty.call(input, "status")) {
      const error = new Error("La clôture et l'archivage d'une année scolaire ne sont pas encore disponibles.");
      error.statusCode = 400;
      throw error;
    }
    return this.withTransaction(async (tx) => {
      const db = this.createTxScope(tx);
      const existing = await db.one(
        `SELECT ay.*, s.login_code, c.iso_code AS country_code
         FROM academic_years ay
         JOIN schools s ON s.id = ay.school_id
         JOIN countries c ON c.id = s.country_id
         WHERE ay.id::text = $1
         LIMIT 1`,
        [yearId],
      );
      if (!existing) {
        const error = new Error("Année scolaire introuvable.");
        error.statusCode = 404;
        throw error;
      }
      await db.query(
        `SELECT id FROM academic_years WHERE school_id = $1 ORDER BY id FOR UPDATE`,
        [existing.school_id],
      );
      const locked = await db.one(
        `SELECT ay.*, s.login_code, c.iso_code AS country_code
         FROM academic_years ay
         JOIN schools s ON s.id = ay.school_id
         JOIN countries c ON c.id = s.country_id
         WHERE ay.id::text = $1
         LIMIT 1`,
        [yearId],
      );
      if (!locked) {
        const error = new Error("Année scolaire introuvable.");
        error.statusCode = 404;
        throw error;
      }
      const name = input.name !== undefined ? String(input.name ?? "").trim() : String(locked.name ?? "").trim();
      const startDate = input.startDate !== undefined
        ? String(input.startDate ?? "").trim()
        : this.formatIsoDate(locked.start_date);
      const endDate = input.endDate !== undefined
        ? String(input.endDate ?? "").trim()
        : this.formatIsoDate(locked.end_date);
      const isCurrent = input.isCurrent !== undefined ? Boolean(input.isCurrent) : Boolean(locked.is_current);
      if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        const error = new Error("Nom, date de début et date de fin sont requis.");
        error.statusCode = 400;
        throw error;
      }
      if (startDate >= endDate) {
        const error = new Error("La date de fin doit être postérieure à la date de début.");
        error.statusCode = 400;
        throw error;
      }
      const duplicate = await db.one(
        "SELECT id FROM academic_years WHERE school_id = $1 AND lower(btrim(name)) = lower(btrim($2)) AND id::text <> $3",
        [locked.school_id, name, yearId],
      );
      if (duplicate) {
        const error = new Error(`L'année scolaire « ${name} » existe déjà pour cet établissement.`);
        error.statusCode = 409;
        throw error;
      }
      if (isCurrent) {
        await db.query("UPDATE academic_years SET is_current = FALSE, updated_at = NOW() WHERE school_id = $1", [
          locked.school_id,
        ]);
      }
      const row = await db.one(
        `UPDATE academic_years
         SET name = $2, start_date = $3, end_date = $4, is_current = $5, updated_at = NOW()
         WHERE id::text = $1
         RETURNING *`,
        [yearId, name, startDate, endDate, isCurrent],
      );
      return this.mapAcademicYearV2({
        ...row,
        login_code: locked.login_code,
        country_code: locked.country_code ?? null,
      });
    });
  }

  mapAcademicYearV2(row, extras = {}) {
    return {
      id: row.id,
      schoolId: row.school_id,
      schoolCode: String(row.login_code ?? "").trim().toUpperCase() || null,
      countryCode: row.country_code ?? extras.countryCode ?? null,
      name: row.name,
      startDate: this.formatIsoDate(row.start_date),
      endDate: this.formatIsoDate(row.end_date),
      status: this.fromYearStatus(row.status),
      isCurrent: row.is_current,
      enrollmentCount: Number(extras.enrollmentCount ?? row.enrollment_count ?? 0),
      gradeCount: Number(extras.gradeCount ?? row.grade_count ?? 0),
      promotionDecisionCount: Number(extras.promotionDecisionCount ?? extras.decisionCount ?? row.decision_count ?? 0),
      notesLocked: row.status === "closed" || row.status === "archived",
    };
  }

  async getExamsV2() {
    await this.init();
    const rows = await this.all(`
      SELECT ex.*, s.school_code, c.iso_code AS country_code, cl.name AS class_name, sub.name AS subject_name,
             COUNT(er.id) AS result_count,
             AVG(er.score) AS average_score,
             AVG(CASE WHEN er.score >= er.max_score / 2 THEN 1 ELSE 0 END) * 100 AS success_rate
      FROM exams ex
      JOIN schools s ON s.id = ex.school_id
      JOIN countries c ON c.id = s.country_id
      JOIN classes cl ON cl.id = ex.class_id
      LEFT JOIN subjects sub ON sub.id = ex.subject_id
      LEFT JOIN exam_results er ON er.exam_id = ex.id
      GROUP BY ex.id, s.school_code, c.iso_code, cl.name, sub.name
      ORDER BY ex.exam_date DESC, ex.created_at DESC
    `);
    return rows.map((row) => ({
      id: row.id,
      schoolId: row.school_id,
      schoolCode: row.school_code,
      countryCode: row.country_code,
      code: row.exam_code,
      name: row.name,
      type: row.exam_type,
      className: row.class_name,
      subject: row.subject_name ?? "Tous les cours",
      date: this.formatIsoDate(row.exam_date),
      status: this.fromExamStatus(row.status),
      resultCount: Number(row.result_count),
      average: Number(row.average_score ?? 0).toFixed(2),
      successRate: Math.round(Number(row.success_rate ?? 0)),
    }));
  }

  async getDocumentsV2() {
    await this.init();
    const rows = await this.all(`
      SELECT doc.*, s.school_code, c.iso_code AS country_code, st.student_code, st.first_name, st.last_name
      FROM student_documents doc
      JOIN schools s ON s.id = doc.school_id
      JOIN countries c ON c.id = s.country_id
      LEFT JOIN students st ON st.id = doc.student_id
      ORDER BY doc.generated_at DESC, doc.document_code
    `);
    return rows.map((row) => ({
      id: row.id,
      schoolId: row.school_id,
      schoolCode: row.school_code,
      countryCode: row.country_code,
      code: row.document_code,
      type: row.document_type,
      title: row.title,
      format: row.format,
      version: row.version,
      studentCode: row.student_code,
      studentName: [row.first_name, row.last_name].filter(Boolean).join(" "),
      status: row.status === "available" ? "Disponible" : "Archivé",
      storageKey: row.storage_key,
      generatedAt: this.formatDate(row.generated_at),
    }));
  }

  async getAdvancedReportsV2(schoolId) {
    const { assertAdvancedReportsSchoolId } = require("../lib/advancedReportsScope");
    const scopedSchoolId = assertAdvancedReportsSchoolId(schoolId);
    await this.init();
    const [academic, financial, attendance, exams, global] = await Promise.all([
      this.all(
        `
        SELECT cl.name AS label, AVG(g.score / NULLIF(g.max_score, 0) * 20) AS value, COUNT(g.id) AS count
        FROM grades g
        JOIN classes cl ON cl.id = g.class_id AND cl.school_id = $1
        WHERE g.school_id = $1
        GROUP BY cl.name
        ORDER BY value DESC NULLS LAST
        LIMIT 10
      `,
        [scopedSchoolId],
      ),
      this.one(
        `
        SELECT
          COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN amount ELSE 0 END), 0) AS paid,
          COALESCE(SUM(CASE WHEN payment_status <> 'paid' THEN amount ELSE 0 END), 0) AS unpaid,
          COUNT(*) AS payments
        FROM payments
        WHERE school_id = $1
      `,
        [scopedSchoolId],
      ),
      this.all(
        `
        SELECT status AS label, COUNT(*) AS count
        FROM attendance
        WHERE school_id = $1
        GROUP BY status
        ORDER BY count DESC
      `,
        [scopedSchoolId],
      ),
      this.all(
        `
        SELECT ex.exam_type AS label,
               AVG(er.score / NULLIF(er.max_score, 0) * 20) AS average,
               AVG(CASE WHEN er.score >= er.max_score / 2 THEN 1 ELSE 0 END) * 100 AS success_rate
        FROM exams ex
        LEFT JOIN exam_results er ON er.exam_id = ex.id AND er.school_id = $1
        WHERE ex.school_id = $1
        GROUP BY ex.exam_type
        ORDER BY ex.exam_type
      `,
        [scopedSchoolId],
      ),
      this.one(
        `
        SELECT
          1 AS countries,
          1 AS schools,
          (SELECT COUNT(*) FROM students WHERE school_id = $1) AS students,
          (SELECT COUNT(*) FROM teachers WHERE school_id = $1) AS teachers,
          (SELECT COUNT(*) FROM subscriptions WHERE school_id = $1 AND status = 'active') AS active_subscriptions
      `,
        [scopedSchoolId],
      ),
    ]);

    const attendanceTotal = attendance.reduce((sum, row) => sum + Number(row.count), 0);
    const presentTotal = attendance
      .filter((row) => row.label === "present")
      .reduce((sum, row) => sum + Number(row.count), 0);

    return {
      academic: academic.map((row) => ({
        label: row.label,
        average: Number(row.value ?? 0).toFixed(2),
        grades: Number(row.count),
      })),
      financial: {
        paid: Number(financial.paid),
        unpaid: Number(financial.unpaid),
        payments: Number(financial.payments),
        forecast: Number(financial.paid) + Number(financial.unpaid),
      },
      attendance: {
        rate: attendanceTotal ? Math.round((presentTotal / attendanceTotal) * 100) : 0,
        total: attendanceTotal,
        breakdown: attendance.map((row) => ({ label: this.fromAttendanceStatus(row.label), count: Number(row.count) })),
      },
      exams: exams.map((row) => ({
        label: row.label,
        average: Number(row.average ?? 0).toFixed(2),
        successRate: Math.round(Number(row.success_rate ?? 0)),
      })),
      global: {
        countries: Number(global.countries),
        schools: Number(global.schools),
        students: Number(global.students),
        teachers: Number(global.teachers),
        activeSubscriptions: Number(global.active_subscriptions),
      },
    };
  }

  mapCountry(country) {
    return {
      id: country.id,
      name: country.name,
      code: country.iso_code,
      phonePrefix: country.phone_code,
      currency: country.currency,
      timezone: "UTC",
      status: country.is_active ? "Actif" : "Suspendu",
      administratorId: "",
      createdAt: this.formatDate(country.created_at),
      ...require("../lib/educationReferenceManagement").pedagogicalLabelsFromCountryRow(country),
    };
  }

  mapSchool(school, subscription) {
    const { mapEstablishmentRow } = require("../lib/schoolsManagement");
    const mapped = mapEstablishmentRow(school, subscription);
    if (!mapped.subscriptionPlan) mapped.subscriptionPlan = subscription?.plan_name ?? "Essentiel";
    if (!mapped.subscriptionStatus && subscription?.status) {
      mapped.subscriptionStatus = this.fromSubscriptionStatus(subscription.status);
    }
    if (mapped.maxStudents == null) mapped.maxStudents = 1200;
    if (mapped.maxTeachers == null) mapped.maxTeachers = 120;
    if (!mapped.slogan) mapped.slogan = "Excellence et Innovation";
    return mapped;
  }

  mapSubscription(subscription) {
    return {
      id: subscription.id,
      schoolId: subscription.school_id,
      schoolCode: subscription.school_code,
      countryCode: subscription.country_code,
      country: subscription.country_name,
      plan: subscription.plan_name,
      monthlyPrice: Number(subscription.price_per_student ?? 0),
      annualPrice: Number(subscription.price_per_student ?? 0) * 10,
      currency: subscription.billing_currency,
      status: this.fromDbStatus(subscription.status === "active" ? "active" : subscription.status),
      // Statut stocké brut : fromDbStatus ramène les valeurs non prévues à « Actif » (MONO-FIX-O9).
      dbStatus: subscription.status ?? null,
      paymentStatus: subscription.status === "active" ? "À jour" : "En retard",
      startDate: this.formatDate(subscription.start_date),
      endDate: this.formatDate(subscription.end_date),
      lastPaymentDate: this.formatDate(subscription.updated_at),
    };
  }

  mapUser(user, schoolByCode, teacherLoginByUserId = new Map(), roleKeys = []) {
    const { displayRoles, toRoleKey } = require("../lib/userRoleLifecycle");
    const inferredKeys =
      Array.isArray(roleKeys) && roleKeys.length > 0
        ? roleKeys
        : user.role
          ? [toRoleKey(user.role)].filter(Boolean)
          : [];
    const display = displayRoles(inferredKeys);
    const role = display.role;
    const school = role === "Admin Pays" ? null : user.school_code ? schoolByCode.get(user.school_code) : null;
    const teacherLoginId = teacherLoginByUserId.get(user.id) ?? "";
    const identifier = this.getUserIdentifier(user, role, teacherLoginId);
    let profilePayload = {};
    if (user.profile_payload && typeof user.profile_payload === "object") {
      profilePayload = user.profile_payload;
    } else if (typeof user.profile_payload === "string" && user.profile_payload.trim()) {
      try {
        profilePayload = JSON.parse(user.profile_payload);
      } catch {
        profilePayload = {};
      }
    }
    const countryCode = school?.iso_code ?? this.getCountryCodeForUser(user, role, profilePayload);
    const countryScope = this.getCountryScopeForUser(school, countryCode, profilePayload);
    const identityCode = String(user.identity_code ?? profilePayload.identityCode ?? "").trim();

    return {
      id: user.id,
      schoolId: user.school_id,
      publicId: identityCode || user.user_code,
      identityCode: identityCode || user.user_code,
      userCode: user.user_code,
      lastName: user.last_name,
      firstName: user.first_name,
      gender: user.gender ?? "",
      birthDate: this.formatDate(user.birth_date),
      phone: user.phone,
      email: user.email,
      role,
      roles: display.roles,
      roleKeys: display.roleKeys,
      secondaryRoles: display.roles.slice(1),
      assignmentStatus: display.assignmentStatus,
      scopeLevel: role === "Super Administrateur Somafrik" ? "Global" : role === "Admin Pays" ? "Pays" : "Établissement",
      countryScope,
      countryCode,
      // SEC-TENANT-01 : "*" réservé aux rôles plateforme ; un compte scolaire sans
      // établissement n'a aucun rattachement (""), jamais une portée plateforme.
      schoolCode: role === "Admin Pays"
        ? "*"
        : user.school_code ?? (isPlatformScopePrincipal({ role, roleKeys: display.roleKeys }) ? "*" : ""),
      accessChannel: "Application",
      identifier,
      passwordHash: user.password_hash,
      pinHash: user.pin_hash,
      status: this.fromDbStatus(user.status),
      permissions: [],
      temporaryPassword: "",
      mustChangePassword: Boolean(user.must_change_password),
      photoUrl: "",
      createdAt: this.formatDate(user.created_at),
      lastLoginAt: this.formatDate(user.last_login_at),
      createdBy: "PostgreSQL",
      history: ["Compte chargé depuis PostgreSQL"],
    };
  }

  getCountryCodeForUser(user, role, profilePayload = {}) {
    const fromProfile = String(profilePayload.countryCode ?? "").trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(fromProfile)) return fromProfile;
    const { getCountryCodeFromScope } = require("../lib/countryScope");
    const fromScope = String(getCountryCodeFromScope(profilePayload.countryScope)).trim().toUpperCase();
    if (fromScope) return fromScope;
    if (role === "Admin Pays") {
      const match = String(user.user_code ?? "").match(/^ADM-([A-Z]{2})-/i);
      if (match) return match[1].toUpperCase();
    }
    return String(user.country_code ?? "").trim().toUpperCase();
  }

  getCountryScopeForUser(school, countryCode, profilePayload = {}) {
    if (school?.country_name) {
      return school.country_name === "République Démocratique du Congo" ? "RDC" : school.country_name;
    }
    const fromProfile = String(profilePayload.countryScope ?? "").trim();
    if (fromProfile) return fromProfile;
    if (countryCode === "CD") {
      return "RDC";
    }
    return countryCode;
  }

  extractTeacherLoginId(code) {
    const { extractTeacherLoginId } = require("../lib/teacherCodeAllocation");
    return extractTeacherLoginId(code);
  }

  getUserIdentifier(user, role, teacherLoginId = "") {
    const aliases = {
      "USR-2026-000001": "admin",
      "USR-2026-000002": "superadmin",
      "ADM-CD-2026-0001": "admin-rdc",
      "USR-PREFET-0001": "prefet",
      "USR-SECRETARY-0001": "secretaire",
      // Jeu bulk : alias user_code historiques (school_code interne, pas login_code V2)
      "ADMIN-CD-2026-0001-01": "admin",
      "ADMIN-CG-2026-0001-01": "admin-cg",
      "ADMIN-BI-2026-0001-01": "admin-bi",
      "SECRETAIRE-CD-2026-0001-01": "secretaire",
      "PREFET-CD-2026-0001-01": "prefet",
    };

    if (aliases[user.user_code]) {
      return aliases[user.user_code];
    }

    if (role === "Admin Pays") {
      const match = String(user.user_code ?? "").match(/^ADM-([A-Z]{2})-/i);
      if (match) return `admin-${match[1].toLowerCase()}`;
    }

    if (role === "Enseignant") {
      if (teacherLoginId) {
        return teacherLoginId;
      }

      const fromUserCode = this.extractTeacherLoginId(user.user_code);
      if (fromUserCode) {
        return fromUserCode;
      }

      if (/^ENS-\d+$/i.test(String(user.user_code))) {
        return String(user.user_code).toUpperCase();
      }
    }

    if (role === "Parent" && user.phone) {
      return user.phone;
    }

    if (["Élève / Étudiant", "Élève", "Étudiant"].includes(role)) {
      const canonical = String(user.login_code || user.identity_code || user.user_code || "")
        .trim()
        .toUpperCase();
      if (/^[A-Z]{2}-[A-Z0-9]{2,5}-EL-[0-9]{2}-[0-9]{3}$/.test(canonical)) {
        return canonical;
      }
      const legacy = String(user.user_code ?? "").match(/(ELE-\d+)$/i);
      if (legacy) {
        return legacy[1].toUpperCase();
      }
      if (canonical) return canonical;
    }

    return user.user_code || user.phone || user.email;
  }

  mapTeacher(teacher, gradeRows, assignmentRows = []) {
    const officialAssignments = assignmentRows
      .filter((assignment) => assignment.teacher_code === teacher.teacher_code)
      .map((assignment) => ({ className: assignment.class_name, course: assignment.subject_name }));
    const gradeAssignments = gradeRows
      .filter((grade) => grade.teacher_code === teacher.teacher_code)
      .map((grade) => ({ className: grade.class_name, course: grade.subject_name }));
    const assignments = this.uniqueBy([...officialAssignments, ...gradeAssignments], "className", "course");
    return {
      id: teacher.teacher_code,
      schoolId: teacher.school_id,
      schoolCode: teacher.school_code,
      publicId: teacher.teacher_code,
      userId: teacher.user_id,
      identifier: this.extractTeacherLoginId(teacher.teacher_code),
      name: [teacher.first_name, teacher.last_name].filter(Boolean).join(" ") || teacher.teacher_code,
      firstName: teacher.first_name,
      lastName: teacher.last_name ?? "",
      gender: teacher.gender ?? "",
      birthDate: this.formatDate(teacher.birth_date),
      entryDate: this.formatDate(teacher.hire_date),
      phone: teacher.phone,
      email: teacher.email,
      mainSubject: teacher.speciality,
      speciality: teacher.speciality,
      mustChangePassword: Boolean(teacher.must_change_password),
      passwordHash: teacher.pin_hash ?? teacher.password_hash,
      assignments,
    };
  }

  mapStudent(student) {
    const canonical = student.login_code || student.identity_code || student.student_code;
    return {
      id: canonical,
      studentUuid: student.id,
      userId: student.user_id ?? student.userId ?? null,
      schoolId: student.school_id,
      publicId: canonical,
      identifier: canonical,
      loginCode: canonical,
      identityCode: canonical,
      name: `${student.first_name} ${student.last_name}`.trim(),
      firstName: student.first_name,
      matricule: canonical,
      gender: student.gender,
      birthDate: this.formatDate(student.birth_date),
      className: student.class_name,
      schoolCode: student.school_code,
      pinHash: student.student_pin_hash,
      parentName: "Parent Somafrik",
      parentPhone: student.parent_phone,
      parentEmail: student.parent_email,
      archived: student.status === "archived",
    };
  }

  mapEvaluation(evaluation) {
    const { fromEvaluationStatus } = require("../lib/gradesCanonical");
    const subjectName = evaluation.subject_name;
    const periodName = evaluation.term_name;
    return {
      id: evaluation.legacy_json_id || evaluation.id,
      publicId: evaluation.legacy_json_id || evaluation.id,
      pgId: evaluation.id,
      dbId: evaluation.id,
      schoolId: evaluation.school_id,
      schoolCode: evaluation.school_code,
      classId: evaluation.class_id,
      classCode: evaluation.class_code,
      className: evaluation.class_name,
      subjectId: evaluation.subject_id,
      subject: subjectName,
      course: subjectName,
      teacherId: evaluation.teacher_code,
      teacherName: evaluation.teacher_name || undefined,
      academicYearId: evaluation.academic_year_id,
      academicYear: evaluation.academic_year_name,
      termId: evaluation.term_id,
      period: periodName,
      title: evaluation.title,
      evaluationType: evaluation.evaluation_type_name || this.fromEvaluationType(evaluation.evaluation_type),
      evaluationTypeId: evaluation.evaluation_type_id || undefined,
      evaluationTypeCode: evaluation.evaluation_type_code || evaluation.evaluation_type,
      date: this.formatDate(evaluation.evaluation_date),
      scale: Number(evaluation.max_score ?? 20),
      coefficient: Number(evaluation.coefficient ?? 1),
      status: fromEvaluationStatus(evaluation.status),
      active: evaluation.active !== false,
      createdAt: this.formatIsoDateTime(evaluation.created_at),
      updatedAt: this.formatIsoDateTime(evaluation.updated_at),
    };
  }

  mapGrade(grade) {
    const { fromGradeStatus } = require("../lib/gradesCanonical");
    const evaluationId =
      grade.evaluation_legacy_id || grade.evaluation_uuid || grade.evaluation_id || null;
    const gradeStatus = fromGradeStatus(grade.grade_status ?? (grade.score == null ? "not_submitted" : "graded"));
    const score = grade.score == null ? undefined : Number(grade.score);
    // Contrat DTO /api/notes :
    // - coefficient = coefficient du cours (subject_coefficient PG)
    // - evaluationCoefficient = coefficient de l'évaluation
    // Ne pas confondre avec grades.coefficient (poids stocké sur la ligne de note).
    const courseCoefficient = Number(grade.subject_coefficient);
    const evaluationCoefficient = Number(grade.evaluation_coefficient);
    return {
      id: grade.id,
      schoolId: grade.school_id,
      schoolCode: grade.school_code,
      studentId: grade.student_code,
      className: grade.class_name,
      subject: grade.subject_name,
      value: score,
      score,
      coefficient: Number.isFinite(courseCoefficient) && courseCoefficient > 0 ? courseCoefficient : 1,
      date: this.formatDate(grade.created_at),
      evaluationId,
      evaluationTitle: grade.evaluation_title || grade.comment || this.fromEvaluationType(grade.grade_type),
      evaluationType: grade.evaluation_type_name || this.fromEvaluationType(grade.evaluation_type_pg || grade.grade_type),
      evaluationTypeId: grade.evaluation_type_id || undefined,
      period: grade.term_name,
      scale: Number(grade.evaluation_max_score ?? grade.max_score ?? 20),
      evaluationCoefficient:
        Number.isFinite(evaluationCoefficient) && evaluationCoefficient > 0
          ? evaluationCoefficient
          : Number(grade.coefficient ?? 1),
      gradeStatus,
      status: gradeStatus,
      comment: grade.comment ?? "",
      version: Number(grade.version ?? 1),
      teacherId: grade.teacher_code,
      authorId: grade.updated_by || grade.created_by || undefined,
      enteredAt: this.formatDate(grade.created_at),
      audit: [
        {
          authorId: grade.updated_by || grade.created_by || undefined,
          newValue: score,
          date: this.formatDate(grade.created_at),
        },
      ],
    };
  }

  mapAttendance(attendance) {
    const status = this.fromAttendanceStatus(attendance.status);
    const loginCode = String(attendance.login_code ?? "").trim();
    return {
      id: attendance.id,
      schoolId: attendance.school_id,
      schoolCode: loginCode || undefined,
      publicId: attendance.id,
      studentId: attendance.student_code,
      classId: attendance.class_id ?? null,
      classCode: attendance.class_code ?? "",
      className: attendance.class_name,
      date: this.formatIsoDate(attendance.attendance_date),
      savedAt: this.formatIsoDateTime(attendance.updated_at ?? attendance.created_at),
      present: status === "Présent" || status === "Retard",
      status,
    };
  }

  mapPayment(payment) {
    return {
      id: payment.id,
      schoolId: payment.school_id,
      schoolCode: payment.school_code,
      publicId: payment.payment_code,
      studentId: payment.student_code,
      amount: Number(payment.amount),
      date: this.formatIsoDate(payment.payment_date),
      status: payment.payment_status === "paid" ? "PAYE" : "EN_ATTENTE",
      method: payment.payment_method,
    };
  }

  mapAnnouncement(announcement) {
    return {
      id: announcement.id,
      schoolId: announcement.school_id,
      schoolCode: announcement.school_code,
      title: announcement.title,
      message: announcement.message,
      date: this.formatDate(announcement.published_at ?? announcement.created_at),
    };
  }

  mapNotification(notification) {
    return {
      id: notification.id,
      schoolId: notification.school_id,
      schoolCode: notification.school_code,
      audience: "BackOffice",
      countryCode: "*",
      title: notification.title,
      message: notification.message,
      type: notification.type,
      priority: "Moyenne",
      channels: [notification.channel],
      status: notification.status === "read" ? "Lu" : "Non lu",
      date: this.formatDate(notification.sent_at ?? notification.created_at),
      createdBy: "PostgreSQL",
    };
  }

  buildCourses(classRows, subjectRows, gradeRows) {
    const rows = [];
    const seen = new Set();

    gradeRows.forEach((grade) => {
      const key = `${grade.school_code}-${grade.class_name}-${grade.subject_name}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({
        id: `${grade.class_code}-${this.subjectCode(grade.subject_name)}`,
        publicId: `${grade.class_code}-${this.subjectCode(grade.subject_name)}`,
        schoolId: grade.school_id,
        schoolCode: grade.school_code,
        className: grade.class_name,
        name: grade.subject_name,
        coefficient: Number(grade.subject_coefficient ?? 1),
      });
    });

    if (!rows.length) {
      classRows.forEach((schoolClass) => {
        subjectRows.forEach((subject) => {
          rows.push({
            id: `${schoolClass.class_code}-${subject.subject_code}`,
            publicId: `${schoolClass.class_code}-${subject.subject_code}`,
            schoolId: schoolClass.school_id,
            schoolCode: "",
            className: schoolClass.name,
            name: subject.name,
            coefficient: Number(subject.coefficient ?? 1),
          });
        });
      });
    }

    return rows;
  }

  uniqueBy(rows, ...keys) {
    const seen = new Set();
    return rows.filter((row) => {
      const key = keys.map((field) => row[field]).join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  getCountryCodeForSchool(school) {
    if (school.country === "RDC") return "CD";
    return String(school.code ?? "").slice(0, 2);
  }

  subjectCode(name) {
    return `SUB-${String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toUpperCase()}`;
  }

  getSchoolByCode(code) {
    const normalized = String(code ?? "").trim().toUpperCase();
    if (!normalized) return null;
    return this.one(
      `SELECT * FROM schools
       WHERE upper(school_code) = $1
          OR upper(coalesce(login_code, '')) = $1
       LIMIT 1`,
      [normalized],
    );
  }

  getSchoolsRepository() {
    if (!this._schoolsRepository) {
      const { createSchoolsRepository } = require("./schoolsRepository");
      this._schoolsRepository = createSchoolsRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
      });
    }
    return this._schoolsRepository;
  }

  listEstablishments() {
    return this.getSchoolsRepository().listAll();
  }

  async persistEstablishment(record) {
    const saved = await this.getSchoolsRepository().persist(record);
    this.cachedDataset = null;
    try {
      const store = this.getSchoolSettingsStore();
      if (saved?.id && typeof store.seedDefaultSettingsIfEmpty === "function") {
        await store.seedDefaultSettingsIfEmpty(saved.id);
      }
    } catch (error) {
      if (error?.code !== "42P01") throw error;
    }
    return saved;
  }

  /**
   * Classes métier — délégation au repository PostgreSQL dédié.
   */
  getClassesRepository() {
    if (!this._classesRepository) {
      const { createClassesRepository } = require("./classesRepository");
      this._classesRepository = createClassesRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        withTransaction: (fn) => this.withTransaction(fn),
        createTxScope: (tx) => this.createTxScope(tx),
        recordAudit: (payload, tx) => this.recordAudit(payload, tx),
      });
    }
    return this._classesRepository;
  }

  listSchoolClasses(schoolCode) {
    return this.getClassesRepository().listBySchoolCode(schoolCode);
  }

  listSchoolClassesForMobileSync(schoolCode, options) {
    return this.getClassesRepository().listForMobileSync(schoolCode, options);
  }

  listLiveTeacherClassAssignmentsForSync(userId, schoolId) {
    return this.getClassesRepository().listLiveTeacherClassAssignmentsForSync(userId, schoolId);
  }

  /**
   * RBAC-PROFILS-01 / S2 (arbitrage CTO) : catalogue des rôles d'établissement relu
   * en base, pour la portée d'un rôle personnalisé porteur (scope 'school' ⇒
   * établissement). Lecture seule ; dans une transaction d'écriture, via createTxScope.
   */
  async listRoleCatalogScopeRows() {
    const rel = await this.all(`SELECT to_regclass('public.establishment_roles') AS ref`);
    if (!rel[0]?.ref) return [];
    return this.all(`SELECT id, role_code, role_name, status, scope FROM establishment_roles ORDER BY id`);
  }

  listSchoolStudentsForMobileSync(schoolCode, options) {
    return this.getClassStudentsRepository().listForMobileSync(schoolCode, options);
  }

  listLiveAssignedStudentIdsForSync(schoolId, refs) {
    return this.getClassStudentsRepository().listLiveAssignedStudentIdsForSync(schoolId, refs);
  }

  listLiveParentLinkedStudentIdsForSync(userId, schoolId) {
    return this.getClassStudentsRepository().listLiveParentLinkedStudentIdsForSync(userId, schoolId);
  }

  listLiveSelfStudentIdForSync(userId, schoolId) {
    return this.getClassStudentsRepository().listLiveSelfStudentIdForSync(userId, schoolId);
  }

  async createSchoolClass(body, schoolCode, principal, auditMeta) {
    const created = await this.getClassesRepository().create(body, schoolCode, principal, auditMeta);
    this.cachedDataset = null;
    return created;
  }

  async updateSchoolClass(classCode, schoolCode, body, principal, auditMeta) {
    const updated = await this.getClassesRepository().update(classCode, schoolCode, body, principal, auditMeta);
    this.cachedDataset = null;
    return updated;
  }

  getClassHeadTeachersRepository() {
    if (!this._classHeadTeachersRepository) {
      const { createClassHeadTeachersRepository } = require("./classHeadTeachersRepository");
      this._classHeadTeachersRepository = createClassHeadTeachersRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        withTransaction: (fn) => this.withTransaction(fn),
        createTxScope: (tx) => this.createTxScope(tx),
        recordAudit: (payload, tx) => this.recordAudit(payload, tx),
      });
    }
    return this._classHeadTeachersRepository;
  }

  listClassHeadTeacherCandidates(classCode, schoolCode, options) {
    return this.getClassHeadTeachersRepository().listCandidates(classCode, schoolCode, options);
  }

  async assignClassHeadTeacher(classCode, schoolCode, body, principal, auditMeta) {
    const updated = await this.getClassHeadTeachersRepository().assign(
      classCode,
      schoolCode,
      body,
      principal,
      auditMeta,
    );
    this.cachedDataset = null;
    return updated;
  }

  async removeClassHeadTeacher(classCode, schoolCode, principal, auditMeta) {
    const updated = await this.getClassHeadTeachersRepository().remove(
      classCode,
      schoolCode,
      principal,
      auditMeta,
    );
    this.cachedDataset = null;
    return updated;
  }

  getClassStudentsRepository() {
    if (!this._classStudentsRepository) {
      const { createClassStudentsRepository } = require("./classStudentsRepository");
      this._classStudentsRepository = createClassStudentsRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        withTransaction: (fn) => this.withTransaction(fn),
      });
    }
    return this._classStudentsRepository;
  }

  listClassStudents(classCode, schoolCode) {
    return this.getClassStudentsRepository().listByClassCode(classCode, schoolCode);
  }

  listSchoolStudents(schoolCode) {
    return this.getClassStudentsRepository().listBySchoolCode(schoolCode);
  }

  async enrollStudentInClass(classCode, schoolCode, body) {
    const created = await this.getClassStudentsRepository().enroll(classCode, schoolCode, body);
    this.cachedDataset = null;
    const student = created?.student;
    let financeSync = null;
    if (student?.studentCode) {
      const school = await this.getSchoolByCode(schoolCode);
      const financeLoginCode = String(school?.login_code ?? "").trim();
      financeSync = await this.syncEnrollmentFinanceObligations(
        {
          reason: "enrollment_active",
          schoolCode: financeLoginCode,
          studentKey: student.studentCode,
          academicYear: student.academicYearName || student.academicYear,
          classId: student.classId,
        },
        { role: "system", schoolCode: financeLoginCode, financeLoginCode, sub: "finance-obligation-lifecycle" },
      );
    }
    return { ...created, financeSync };
  }

  getSchoolStudentByCode(studentCode, schoolCode) {
    return this.getClassStudentsRepository().getByStudentCode(studentCode, schoolCode);
  }

  async updateSchoolStudentByCode(studentCode, schoolCode, body) {
    const updated = await this.getClassStudentsRepository().updateByStudentCode(
      studentCode,
      schoolCode,
      body,
    );
    this.cachedDataset = null;
    return updated;
  }

  getTeachersRepository() {
    if (!this._teachersRepository) {
      const { createTeachersRepository } = require("./teachersRepository");
      this._teachersRepository = createTeachersRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        withTransaction: (fn) => this.withTransaction(fn),
        createTxScope: (tx) => this.createTxScope(tx),
        recordAudit: (payload, tx) => this.recordAudit(payload, tx),
        onTeacherCreated: async () => {
          this.cachedDataset = null;
        },
      });
    }
    return this._teachersRepository;
  }

  listSchoolTeachers(schoolCode) {
    return this.getTeachersRepository().listBySchoolCode(schoolCode);
  }

  getSchoolTeacherByCode(teacherCode, schoolCode) {
    return this.getTeachersRepository().getByTeacherCode(teacherCode, schoolCode);
  }

  createSchoolTeacher(body, schoolCode, principal, auditMeta) {
    return this.getTeachersRepository().create(body, schoolCode, principal, auditMeta);
  }

  getTeacherLifecycleRepository() {
    if (!this._teacherLifecycleRepository) {
      const { createTeacherLifecycleRepository } = require("./teacherLifecycleRepository");
      // RBAC-PROFILS-01 / S1-BIS : identifiant de connexion d'un enseignant = contrôle du compte.
      this._teacherLifecycleRepository = createTeacherLifecycleRepository(this, {
        assertLoginIdentityControl: async (tx, userId, principal, { schoolId }) => {
          const { resolveTransactionalClientsStore } = require("../lib/createTeacherIdentityFromUsers");
          const { assertAccountControl, ACCOUNT_CONTROL_FORBIDDEN } = require("../lib/accountControlGuard");
          const { createClientsError } = require("../lib/clientsManagement");
          const store = resolveTransactionalClientsStore(this, tx);
          return store.withTransaction((btx) =>
            assertAccountControl(btx, principal, {
              operation: "updateTeacherLoginIdentity",
              targetUserId: userId,
              assertTarget: (row) => {
                if (String(row.school_id ?? "") !== String(schoolId)) {
                  throw createClientsError(403, "Compte hors de l'établissement de l'enseignant.", ACCOUNT_CONTROL_FORBIDDEN, {
                    reason: "TARGET_ROLES_OUTSIDE_SCHOOL",
                  });
                }
              },
            }),
          );
        },
        recordLoginIdentityRefusal: async (error, principal, meta) => {
          const { recordAccountControlRefusal } = require("../lib/accountControlGuard");
          await recordAccountControlRefusal(this.getClientsStore(), principal, error, meta);
        },
      });
    }
    return this._teacherLifecycleRepository;
  }

  async updateSchoolTeacher(teacherCode, body, schoolCode, principal, auditMeta) {
    await this.getTeacherLifecycleRepository().update(
      teacherCode,
      body,
      schoolCode,
      principal,
      auditMeta,
    );
    this.cachedDataset = null;
    return this.getSchoolTeacherByCode(teacherCode, schoolCode);
  }

  async archiveSchoolTeacher(teacherCode, schoolCode, principal, auditMeta) {
    const result = await this.getTeacherLifecycleRepository().archive(
      teacherCode,
      schoolCode,
      principal,
      auditMeta,
    );
    this.cachedDataset = null;
    return result;
  }

  getTeacherAssignmentsRepository() {
    if (!this._teacherAssignmentsRepository) {
      const { createTeacherAssignmentsRepository } = require("./teacherAssignmentsRepository");
      this._teacherAssignmentsRepository = createTeacherAssignmentsRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
        withTransaction: (fn) => this.withTransaction(fn),
        createTxScope: (tx) => this.createTxScope(tx),
        recordAudit: (payload, tx) => this.recordAudit(payload, tx),
      });
    }
    return this._teacherAssignmentsRepository;
  }

  listSchoolTeacherAssignments(schoolCode, options) {
    return this.getTeacherAssignmentsRepository().listBySchoolCode(schoolCode, options);
  }

  listSchoolTeacherAssignmentsForMobileSync(schoolCode, options) {
    return this.getTeacherAssignmentsRepository().listForMobileSync(schoolCode, options);
  }

  getLiveTeacherIdentityForSchool(userId, schoolId) {
    return this.getTeacherAssignmentsRepository().getLiveTeacherIdentityForSchool(userId, schoolId);
  }

  resolveCanonicalUserIdForSchool(principalRef, schoolId) {
    return this.getTeacherAssignmentsRepository().resolveCanonicalUserIdForSchool(principalRef, schoolId);
  }

  listLiveTeacherAssignmentIdsForSync(schoolId, teacherId) {
    return this.getTeacherAssignmentsRepository().listLiveTeacherAssignmentIdsForSync(schoolId, teacherId);
  }

  listLiveTeacherAssignmentPairsForSync(schoolId, teacherId) {
    return this.getTeacherAssignmentsRepository().listLiveTeacherAssignmentPairsForSync(schoolId, teacherId);
  }

  createSchoolTeacherAssignment(body, schoolCode, principal, auditMeta) {
    return this.getTeacherAssignmentsRepository()
      .create(body, schoolCode, principal, auditMeta)
      .then((created) => {
        this.cachedDataset = null;
        return created;
      });
  }

  updateSchoolTeacherAssignment(assignmentId, body, schoolCode, principal, auditMeta) {
    return this.getTeacherAssignmentsRepository()
      .update(assignmentId, body, schoolCode, principal, auditMeta)
      .then((updated) => {
        this.cachedDataset = null;
        return updated;
      });
  }

  deleteSchoolTeacherAssignment(assignmentId, schoolCode, principal, auditMeta) {
    return this.getTeacherAssignmentsRepository()
      .remove(assignmentId, schoolCode, principal, auditMeta)
      .then((result) => {
        this.cachedDataset = null;
        return result;
      });
  }

  getSchoolCoursesRepository() {
    if (!this._schoolCoursesRepository) {
      const { createSchoolCoursesRepository } = require("./schoolCoursesRepository");
      this._schoolCoursesRepository = createSchoolCoursesRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
      });
    }
    return this._schoolCoursesRepository;
  }

  listSchoolCoursesForMobileSync(schoolCode, options) {
    return this.getSchoolCoursesRepository().listForMobileSync(schoolCode, options);
  }

  getCourseSchedulesRepository() {
    if (!this._courseSchedulesRepository) {
      const { createCourseSchedulesRepository } = require("./courseSchedulesRepository");
      this._courseSchedulesRepository = createCourseSchedulesRepository({
        one: (sql, params) => this.one(sql, params),
        all: (sql, params) => this.all(sql, params),
        query: (sql, params) => this.query(sql, params),
        getSchoolByCode: (code) => this.getSchoolByCode(code),
      });
    }
    return this._courseSchedulesRepository;
  }

  listCourseSchedulesForMobileSync(schoolCode, options) {
    return this.getCourseSchedulesRepository().listForMobileSync(schoolCode, options);
  }

  /**
   * BULLETIN-SEC-01 — source fraîche du bulletin historique d'un élève, lue dans
   * PostgreSQL (pas le jeu de données en cache) et limitée à son établissement
   * et à sa classe active : établissement propriétaire, camarades de la classe,
   * notes de la classe avec leurs faits de publication. Le filtrage final est
   * fait par lib/studentBulletinScope.js. `null` si l'élève est introuvable.
   */
  async loadStudentBulletinSource(student = {}) {
    const studentUuid = String(student.studentUuid ?? "").trim();
    const schoolId = String(student.schoolId ?? "").trim();
    if (!studentUuid || !schoolId) return null;
    const studentRow = await this.one(
      `SELECT st.id, st.school_id, e.class_id
       FROM students st
       LEFT JOIN LATERAL (
         SELECT en.class_id
         FROM enrollments en
         JOIN academic_years ay ON ay.id = en.academic_year_id
         WHERE en.student_id = st.id
           AND en.school_id = st.school_id
           AND en.class_id IS NOT NULL
           AND lower(btrim(en.status)) IN ('active', 'enrolled')
         ORDER BY ay.is_current DESC, en.created_at DESC
         LIMIT 1
       ) e ON TRUE
       WHERE st.id::text = $1 AND st.school_id::text = $2`,
      [studentUuid, schoolId],
    );
    if (!studentRow) return null;
    const classId = studentRow.class_id ? String(studentRow.class_id) : null;
    const schoolRow = await this.one(
      `SELECT s.*, c.name AS country_name, c.iso_code, c.currency AS country_currency, c.phone_code
       FROM schools s
       JOIN countries c ON c.id = s.country_id
       WHERE s.id = $1`,
      [studentRow.school_id],
    );
    if (!schoolRow || !classId) {
      return { school: schoolRow ? this.mapSchool(schoolRow) : null, classId, students: [], notes: [] };
    }
    const [classmateRows, gradeRows] = await Promise.all([
      this.all(
        `SELECT st.*, s.school_code, e.class_id, cl.name AS class_name
         FROM students st
         JOIN schools s ON s.id = st.school_id
         JOIN enrollments e ON e.student_id = st.id AND lower(btrim(e.status)) IN ('active', 'enrolled')
         JOIN classes cl ON cl.id = e.class_id
         WHERE st.school_id = $1 AND e.class_id = $2 AND cl.school_id = $1`,
        [studentRow.school_id, classId],
      ),
      this.all(
        `SELECT g.*, st.student_code, s.school_code, cl.class_code, cl.name AS class_name, sub.name AS subject_name,
                COALESCE(
                  (
                    SELECT sc.coefficient
                    FROM school_courses sc
                    WHERE sc.school_id = g.school_id
                      AND sc.class_id = g.class_id
                      AND sc.subject_id = g.subject_id
                      AND sc.status = 'active'
                    ORDER BY sc.created_at ASC, sc.id ASC
                    LIMIT 1
                  ),
                  sub.coefficient
                ) AS subject_coefficient, t.teacher_code, term.name AS term_name,
                ev.id AS evaluation_uuid, ev.legacy_json_id AS evaluation_legacy_id,
                ev.title AS evaluation_title, ev.status AS evaluation_status, ev.active AS evaluation_active,
                ev.max_score AS evaluation_max_score, ev.coefficient AS evaluation_coefficient,
                ev.evaluation_type AS evaluation_type_pg, ev.evaluation_type_id,
                et.name AS evaluation_type_name, et.code AS evaluation_type_code
         FROM grades g
         JOIN schools s ON s.id = g.school_id
         JOIN students st ON st.id = g.student_id AND st.school_id = g.school_id
         JOIN classes cl ON cl.id = g.class_id AND cl.school_id = g.school_id
         JOIN subjects sub ON sub.id = g.subject_id
         JOIN teachers t ON t.id = g.teacher_id
         JOIN terms term ON term.id = g.term_id AND term.academic_year_id = cl.academic_year_id
         LEFT JOIN evaluations ev ON ev.id = g.evaluation_id AND ev.school_id = g.school_id
         LEFT JOIN evaluation_types et ON et.id = ev.evaluation_type_id
         WHERE g.school_id = $1 AND g.class_id = $2
         ORDER BY g.created_at`,
        [studentRow.school_id, classId],
      ),
    ]);
    const students = classmateRows.map((row) => ({ ...this.mapStudent(row), classId: String(row.class_id) }));
    const studentIdByUuid = new Map(students.map((row) => [String(row.studentUuid), row.id]));
    const notes = gradeRows.map((row) => ({
      ...this.mapGrade(row),
      // Clé élève alignée sur l'identifiant canonique de mapStudent (même élève, même UUID).
      studentId: studentIdByUuid.get(String(row.student_id)) ?? row.student_code,
      classId: String(row.class_id),
      bulletinPublication: {
        publicationStatus: row.publication_status,
        hasEvaluation: Boolean(row.evaluation_id),
        evaluationStatus: row.evaluation_status ?? null,
        evaluationActive: row.evaluation_uuid ? row.evaluation_active !== false : false,
      },
    }));
    return { school: this.mapSchool(schoolRow), classId, students, notes };
  }

  async getGradeById(id) {
    const grade = await this.one(
      `SELECT g.*, st.student_code, s.school_code, cl.class_code, cl.name AS class_name, sub.name AS subject_name,
              COALESCE(
                (
                  SELECT sc.coefficient
                  FROM school_courses sc
                  WHERE sc.school_id = g.school_id
                    AND sc.class_id = g.class_id
                    AND sc.subject_id = g.subject_id
                    AND sc.status = 'active'
                  ORDER BY sc.created_at ASC, sc.id ASC
                  LIMIT 1
                ),
                sub.coefficient
              ) AS subject_coefficient, t.teacher_code, term.name AS term_name,
              ev.id AS evaluation_uuid, ev.legacy_json_id AS evaluation_legacy_id,
              ev.title AS evaluation_title, ev.status AS evaluation_status,
              ev.max_score AS evaluation_max_score, ev.coefficient AS evaluation_coefficient,
              ev.evaluation_type AS evaluation_type_pg, ev.evaluation_type_id,
              et.name AS evaluation_type_name, et.code AS evaluation_type_code
       FROM grades g
       JOIN schools s ON s.id = g.school_id
       JOIN students st ON st.id = g.student_id
       JOIN classes cl ON cl.id = g.class_id
       JOIN subjects sub ON sub.id = g.subject_id
       JOIN teachers t ON t.id = g.teacher_id
       JOIN terms term ON term.id = g.term_id
       LEFT JOIN evaluations ev ON ev.id = g.evaluation_id
       LEFT JOIN evaluation_types et ON et.id = ev.evaluation_type_id
       WHERE g.id = $1`,
      [id],
    );
    return grade ? this.mapGrade(grade) : null;
  }

  /**
   * Lot 2 — erreur structurée attribution enseignant (notes / présences).
   * HTTP 409 : conflit d'état/résolution métier (contrat CTO).
   */
  teacherUnresolvedError(code, message) {
    const error = new Error(message);
    error.statusCode = 409;
    error.code = code;
    return error;
  }

  /**
   * Clé enseignant pédagogique explicite depuis payload (admin/direction).
   * Jamais la clé d'acteur JWT (Préfet/Admin) : ce n'est pas l'enseignant du cours.
   */
  extractExplicitTeacherKey(payload = {}) {
    return String(
      payload.teacherId ??
        payload.teacher_code ??
        payload.teacherCode ??
        "",
    ).trim();
  }

  /**
   * Lot 2 — résolution unique scopée école (0 ou >1 → null = unresolved/ambiguous).
   * Aucun ORDER BY created_at / premier de l'école.
   */
  async resolveUniqueTeacherInSchool(schoolId, teacherKey) {
    const key = String(teacherKey ?? "").trim();
    if (!key || !schoolId) return null;
    const rows = await this.all(
      `SELECT t.*
       FROM teachers t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.school_id = $1
         AND ${sqlTeacherIdentityEquals("t", "u", "$2")}`,
      [schoolId, key],
    );
    if (!rows || rows.length !== 1) return null;
    return rows[0];
  }

  async findTeacherForGrade(schoolId, teacherCode, classId, subjectId, principalRole) {
    // Lot 2 — admin/direction : clé explicite unique scopée école uniquement.
    if (principalRole !== "Enseignant") {
      return this.resolveUniqueTeacherInSchool(schoolId, teacherCode);
    }

    // HOTFIX-PRE-E1-02 : tenter toutes les clés stables du principal (userId, teacher_code BO…).
    const lookupKeys = new Set();
    const add = (value) => {
      const text = String(value ?? "").trim();
      if (text) lookupKeys.add(text);
    };
    add(teacherCode);
    for (const key of await this.collectTeacherLookupKeysForPrincipal(
      { sub: teacherCode, role: principalRole },
      schoolId,
    )) {
      add(key);
    }

    let assignedTeacher = null;
    for (const key of lookupKeys) {
      assignedTeacher = await this.one(
        `SELECT t.*
         FROM teachers t
         JOIN teacher_assignments ta ON ta.teacher_id = t.id
         LEFT JOIN users u ON u.id = t.user_id
         WHERE t.school_id = $1
           AND ${sqlTeacherIdentityEquals("t", "u", "$2")}
           AND ta.class_id = $3
           AND ta.subject_id = $4
           AND ta.status = 'active'
         LIMIT 1`,
        [schoolId, key, classId, subjectId],
      );
      if (assignedTeacher) break;
    }

    return assignedTeacher;
  }

  async findTeacherForAttendance(schoolId, teacherCode, classId, principalRole) {
    const lookupCode = String(teacherCode ?? "").trim();
    const targetClassId = String(classId ?? "").trim();
    // Lot 2 — admin/direction : enseignant unique de l'école ET affectation active
    // sur la classe demandée. Jamais un autre enseignant du même établissement.
    if (principalRole !== "Enseignant") {
      if (!lookupCode || !targetClassId) return null;
      const teacher = await this.resolveUniqueTeacherInSchool(schoolId, lookupCode);
      if (!teacher?.id) return null;
      const assigned = await this.one(
        `SELECT 1 AS ok
         FROM teacher_assignments ta
         WHERE ta.teacher_id = $1
           AND ta.class_id::text = $2
           AND ta.status = 'active'
         LIMIT 1`,
        [teacher.id, targetClassId],
      );
      return assigned ? teacher : null;
    }

    if (!lookupCode) return null;
    // Parcours Enseignant inchangé : match par clé + préférence affectation classe.
    return this.one(
      `SELECT t.*
       FROM teachers t
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN teacher_assignments ta ON ta.teacher_id = t.id AND ta.class_id = $3
       WHERE t.school_id = $1
         AND ${sqlTeacherIdentityEquals("t", "u", "$2")}
       ORDER BY CASE WHEN ta.id IS NULL THEN 1 ELSE 0 END, t.created_at
       LIMIT 1`,
      [schoolId, lookupCode, classId],
    );
  }

  mentionForScore(score) {
    if (score >= 16) return "Très bien";
    if (score >= 14) return "Bien";
    if (score >= 12) return "Assez bien";
    if (score >= 10) return "Passable";
    return "Insuffisant";
  }

  toAcademicStatus(status) {
    const normalized = String(status ?? "").trim().toLowerCase();
    if (["inactive", "inactif", "inactive"].includes(normalized)) return "inactive";
    if (["archive", "archivé", "archived"].includes(normalized)) return "archived";
    return "active";
  }

  fromAcademicStatus(status) {
    if (status === "inactive") return "Inactive";
    if (status === "archived") return "Archivée";
    return "Active";
  }

  fromYearStatus(status) {
    if (status === "preparation") return "Préparation";
    if (status === "closed") return "Clôturée";
    if (status === "archived") return "Archivée";
    return "Ouverte";
  }

  fromExamStatus(status) {
    if (status === "draft") return "Brouillon";
    if (status === "scheduled") return "Programmé";
    if (status === "validated") return "Validé";
    if (status === "completed" || status === "published") return "Publié";
    if (status === "cancelled") return "Annulé";
    if (status === "archived") return "Archivé";
    return status;
  }

  fromEvaluationType(type) {
    if (type === "interrogation") return "Interrogation";
    if (type === "examen") return "Examen";
    if (type === "tp") return "Travail pratique";
    if (type === "projet") return "Projet";
    return "Devoir";
  }

  parseDate(value) {
    if (!value) return null;
    if (value instanceof Date) return value;
    const text = String(value);
    if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
    const match = text.match(/^(\d{2})-(\d{2})-(\d{4})/);
    if (match) return `${match[3]}-${match[2]}-${match[1]}`;
    return null;
  }

  formatDate(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return `${String(date.getDate()).padStart(2, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${date.getFullYear()}`;
  }

  formatIsoDate(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
  }

  formatIsoDateTime(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toISOString();
  }

  toDbStatus(status) {
    if (status === "Suspendu") return "suspended";
    if (status === "Désactivé") return "inactive";
    if (status === "Archivé") return "archived";
    if (status === "Supprimé") return "deleted";
    return "active";
  }

  fromDbStatus(status) {
    if (status === "suspended") return "Suspendu";
    if (status === "inactive") return "Désactivé";
    if (status === "archived") return "Archivé";
    if (status === "deleted") return "Supprimé";
    return "Actif";
  }

  toSubscriptionStatus(status, paymentStatus) {
    if (status === "Suspendu") return "suspended";
    if (paymentStatus === "En retard") return "expired";
    return "active";
  }

  fromSubscriptionStatus(status) {
    if (status === "active") return "À jour";
    if (status === "suspended") return "Suspendu";
    if (status === "expired") return "En retard";
    return "À contrôler";
  }

  toAttendanceStatus(status, present) {
    // MONO-FIX-A3 : statut inconnu, vide sans booléen present, ou mal typé ⇒ 400
    // ATTENDANCE_STATUS_INVALID (jamais de conversion silencieuse en « absent »).
    const { normalizeAttendanceStatus } = require("../lib/attendanceStatus");
    return normalizeAttendanceStatus(status, present);
  }

  fromAttendanceStatus(status) {
    if (status === "absent") return "Absent";
    if (status === "late") return "Retard";
    if (status === "excused") return "Justifié";
    return "Présent";
  }

  toPaymentMethod(method) {
    if (String(method).toLowerCase().includes("mobile")) return "mobile_money";
    if (String(method).toLowerCase().includes("virement")) return "bank_transfer";
    if (String(method).toLowerCase().includes("carte")) return "card";
    return "cash";
  }

  toPaymentStatus(status) {
    if (status === "PAYE") return "paid";
    if (status === "PARTIEL") return "partial";
    return "pending";
  }

  async ensureIdempotencySchema() {
    await this.query(`ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS school_scope TEXT NOT NULL DEFAULT ''`);
    await this.query(`ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS request_hash TEXT NOT NULL DEFAULT ''`);
    await this.query(`CREATE INDEX IF NOT EXISTS idx_idempotency_school_scope ON idempotency_keys(school_scope)`);
    await this.query(
      `CREATE INDEX IF NOT EXISTS idx_idempotency_principal_route ON idempotency_keys(principal_id, route_key)`,
    );
  }

  async findIdempotencyRecord(cacheId) {
    if (!getIdempotencyTx()) await this.init();
    const row = await this.query(
      `SELECT cache_id, route_key, principal_id, school_scope, request_hash, status_code, response_body, expires_at
       FROM idempotency_keys WHERE cache_id = $1 LIMIT 1`,
      [String(cacheId ?? "")],
    );
    return row.rows[0] ?? null;
  }

  async saveIdempotencyRecord({
    cacheId,
    routeKey,
    principalId,
    schoolScope,
    requestHash,
    statusCode,
    responseBody,
    expiresAt,
  }) {
    if (!getIdempotencyTx()) await this.init();
    await this.query(
      `INSERT INTO idempotency_keys (
         cache_id, route_key, principal_id, school_scope, request_hash, status_code, response_body, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (cache_id) DO UPDATE SET
         status_code = EXCLUDED.status_code,
         response_body = EXCLUDED.response_body,
         expires_at = EXCLUDED.expires_at,
         school_scope = EXCLUDED.school_scope,
         request_hash = EXCLUDED.request_hash
       WHERE idempotency_keys.request_hash = ''
          OR idempotency_keys.request_hash = EXCLUDED.request_hash`,
      [
        String(cacheId ?? ""),
        String(routeKey ?? ""),
        String(principalId ?? ""),
        String(schoolScope ?? "").toUpperCase(),
        String(requestHash ?? ""),
        Number(statusCode ?? 200),
        JSON.stringify(responseBody ?? {}),
        expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      ],
    );
  }

  async purgeExpiredIdempotencyRecords() {
    if (getIdempotencyTx()) return;
    await this.init();
    await this.query(`DELETE FROM idempotency_keys WHERE expires_at < NOW()`);
  }

  async withIdempotencyLock(cacheId, fn) {
    await this.init();
    const client = await this.pool.connect();
    const lockKey = lockInt(cacheId);
    try {
      await client.query("SELECT pg_advisory_lock($1)", [lockKey]);
      return await fn();
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [lockKey]);
      } catch {
        // conserve l'erreur métier d'origine
      }
      client.release();
    }
  }
}

module.exports = { PostgresRepository };

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value ?? ""));
}

function mapTrialAccessRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    publicRef: row.public_ref,
    requesterName: row.requester_name,
    role: row.role,
    schoolName: row.school_name,
    countryIso: row.country_iso,
    city: row.city,
    phone: row.phone,
    email: row.email,
    studentBand: row.student_band,
    status: row.status,
    consentAt: row.consent_at,
    createdAt: row.created_at,
    schoolId: row.school_id,
  };
}

function toDbEvaluationType(type) {
  const normalized = String(type ?? "").trim().toLowerCase();
  if (normalized.includes("interrogation")) return "interrogation";
  if (normalized.includes("examen")) return "examen";
  if (normalized.includes("travail") || normalized === "tp") return "tp";
  if (normalized.includes("projet")) return "projet";
  return "devoir";
}

function evaluationPatchTouches(evaluation = {}, keys = []) {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(evaluation, key));
}

function defaultAcademicPeriods() {
  return [
    { id: "trimestre-1", name: "Trimestre 1", type: "Trimestre", order: 1, startDate: "01-09-2025", endDate: "31-12-2025", active: true },
    { id: "trimestre-2", name: "Trimestre 2", type: "Trimestre", order: 2, startDate: "01-01-2026", endDate: "31-03-2026", active: false },
    { id: "trimestre-3", name: "Trimestre 3", type: "Trimestre", order: 3, startDate: "01-04-2026", endDate: "30-06-2026", active: false },
  ];
}

function inferPeriodMode(periods) {
  const names = periods.map((period) => String(period.name ?? "").toLowerCase());
  if (names.some((name) => name.includes("semestre"))) return "semestre";
  if (names.some((name) => name.includes("trimestre"))) return "trimestre";
  return "periode";
}

function withSystemActivePeriods(config) {
  if (!config || !Array.isArray(config.periods)) return config;
  return {
    ...config,
    periods: applySystemActivePeriod(config.periods),
  };
}
