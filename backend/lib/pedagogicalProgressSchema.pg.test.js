"use strict";

/**
 * PEDAGO-PROGRESSION-01 — schéma PostgreSQL réel : migration rejouée, isolation multi-tenant,
 * cohérence établissement / classe / cours / matière / année, gardes sur les entités parentes,
 * historique immuable, absence de suppression physique, sous-chapitres, rollback non destructif.
 *
 * Base isolée dédiée ; DATABASE_URL absent → test ignoré.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const {
  PEDAGOGICAL_PROGRESS_SCHEMA_SQL,
  PEDAGOGICAL_PROGRESS_ROLLBACK_FILE,
  PEDAGOGICAL_PROGRESS_PREFLIGHT_FILE,
  PEDAGOGICAL_PROGRESS_TABLES,
} = require("../db/pedagogicalProgressSchema");
const fixtures = require("./pedagogicalProgressPgFixtures");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const IT_DATABASE = "somafrik_pedago_schema_it";

let repo = null;
let pool = null;
let fx = null;

async function expectPgError(promise, pattern) {
  await assert.rejects(promise, (error) => {
    assert.match(String(error.message), pattern);
    return true;
  });
}

async function newProgram(courseId, { classId, subjectId, yearId, schoolId } = {}) {
  const row = await pool.query(
    `INSERT INTO pedago_programs (school_id, school_course_id, class_id, subject_id, academic_year_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [schoolId ?? fx.schoolA, courseId, classId ?? fx.classA1, subjectId ?? fx.mathA, yearId ?? fx.yearA],
  );
  return row.rows[0].id;
}

async function newChapter(programId, extra = {}) {
  const row = await pool.query(
    `INSERT INTO pedago_chapters (school_id, program_id, parent_chapter_id, title)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [extra.schoolId ?? fx.schoolA, programId, extra.parentChapterId ?? null, extra.title ?? "Chapitre"],
  );
  return row.rows[0].id;
}

async function newEvent(programId, chapterId, extra = {}) {
  const row = await pool.query(
    `INSERT INTO pedago_progress_events (school_id, chapter_id, program_id, school_course_id, class_id, subject_id,
        academic_year_id, event_type, visibility, subject_name, class_name, occurred_on, internal_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Mathématiques', '6e A', CURRENT_DATE, $10) RETURNING id`,
    [
      extra.schoolId ?? fx.schoolA, chapterId, programId, extra.courseId ?? fx.courseMathA1, extra.classId ?? fx.classA1,
      extra.subjectId ?? fx.mathA, extra.yearId ?? fx.yearA, extra.eventType ?? "chapter_started",
      extra.visibility ?? "public", extra.internalNote ?? null,
    ],
  );
  return row.rows[0].id;
}

before(async () => {
  if (skip) return;
  const url = await fixtures.resetIsolatedDatabase(DATABASE_URL, IT_DATABASE);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  repo = createPostgresRepository(url);
  await repo.init();
  pool = new Pool({ connectionString: url });
  fx = await fixtures.seedPedagogicalProgress(pool);
});

after(async () => {
  await pool?.end();
  await repo?.pool?.end?.();
});

test("migration additive : 5 tables, colonnes établissement FALSE, aucune classe activée, rejouable", { skip }, async () => {
  const tables = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'pedago\\_%' ORDER BY 1",
  );
  // Tables d'autorisation reset Démo (rév. 5), hors module métier.
  const metaTables = new Set(["pedago_demo_reset_ticket", "pedago_demo_reset_approval"]);
  assert.deepEqual(
    tables.rows.map((row) => row.table_name).filter((name) => !metaTables.has(name)).sort(),
    [...PEDAGOGICAL_PROGRESS_TABLES].sort(),
  );
  const flags = await pool.query("SELECT bool_or(pedagogical_progress_enabled) AS any_on FROM school_settings");
  assert.equal(flags.rows[0].any_on, false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_class_settings")).rows[0].n, 0);
  // Deux exécutions supplémentaires : aucune erreur, aucun changement.
  await pool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL);
  await pool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL);
  await repo.ensurePedagogicalProgressSchema();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_class_settings")).rows[0].n, 0);
  const functions = await pool.query(
    `SELECT proname, proconfig FROM pg_proc WHERE proname LIKE 'pedago\\_%' ORDER BY proname`,
  );
  assert.ok(functions.rowCount >= 7);
  for (const fn of functions.rows) {
    assert.ok((fn.proconfig ?? []).some((entry) => entry.startsWith("search_path=")), `${fn.proname} : search_path figé`);
  }
});

test("paramétrage de classe : classe, année et établissement cohérents ; portée immuable", { skip }, async () => {
  await expectPgError(
    pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolB, fx.classA1, fx.yearA]),
    /PEDAGO_TENANT_MISMATCH/,
  );
  await expectPgError(
    pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, fx.classA1, fx.yearAOld]),
    /PEDAGO_TENANT_MISMATCH/,
  );
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, fx.classA1, fx.yearA]);
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, fx.classAOld, fx.yearAOld]);
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolB, fx.classB1, fx.yearB]);
  await expectPgError(
    pool.query("UPDATE pedago_class_settings SET class_id = $1 WHERE class_id = $2", [fx.classA2, fx.classA1]),
    /PEDAGO_IMMUTABLE_SCOPE/,
  );
  await expectPgError(pool.query("DELETE FROM pedago_class_settings WHERE class_id = $1", [fx.classA1]), /PEDAGO_HISTORY_IMMUTABLE/);
});

test("programme : INSERT incohérent refusé (établissement, classe, matière, année, cours) ; UPDATE de portée refusé", { skip }, async () => {
  // Cours de A déclaré pour B.
  await expectPgError(newProgram(fx.courseMathB1, { schoolId: fx.schoolA, classId: fx.classB1, subjectId: fx.mathB, yearId: fx.yearB }), /PEDAGO_TENANT_MISMATCH|pedago_programs_class_settings_fk/);
  // Matière d'un autre cours.
  await expectPgError(newProgram(fx.courseMathA1, { subjectId: fx.frA }), /PEDAGO_TENANT_MISMATCH/);
  // Année incohérente.
  await expectPgError(newProgram(fx.courseMathA1, { yearId: fx.yearAOld }), /PEDAGO_TENANT_MISMATCH/);
  // Classe non paramétrée : FK composite interne.
  await expectPgError(newProgram(fx.courseMathA2, { classId: fx.classA2 }), /pedago_programs_class_settings_fk/);
  // Établissement B avec un cours de A (FK composite school_id, class_id).
  await expectPgError(newProgram(fx.courseMathA1, { schoolId: fx.schoolB }), /PEDAGO_TENANT_MISMATCH|pedago_programs_class_settings_fk/);

  const programId = await newProgram(fx.courseMathA1);
  await expectPgError(newProgram(fx.courseMathA1), /uq_pedago_programs_active_course/);
  await expectPgError(pool.query("UPDATE pedago_programs SET subject_id = $1 WHERE id = $2", [fx.frA, programId]), /PEDAGO_IMMUTABLE_SCOPE/);
  await expectPgError(pool.query("UPDATE pedago_programs SET school_id = $1 WHERE id = $2", [fx.schoolB, programId]), /PEDAGO_IMMUTABLE_SCOPE|violates foreign key/);
  await expectPgError(pool.query("DELETE FROM pedago_programs WHERE id = $1", [programId]), /PEDAGO_HISTORY_IMMUTABLE/);
});

test("chapitres : FK composites intra-établissement, un seul niveau, parent sans progression propre", { skip }, async () => {
  const programId = (await pool.query("SELECT id FROM pedago_programs WHERE school_course_id = $1", [fx.courseMathA1])).rows[0].id;
  // Chapitre déclaré pour B sur un programme de A : FK composite.
  await expectPgError(newChapter(programId, { schoolId: fx.schoolB }), /pedago_chapters_program_fk/);
  const parent = await newChapter(programId, { title: "Nombres" });
  const child = await newChapter(programId, { parentChapterId: parent, title: "Entiers" });
  await expectPgError(newChapter(programId, { parentChapterId: child }), /PEDAGO_DEPTH_EXCEEDED/);
  // Le parent ne peut pas porter de progression propre.
  await expectPgError(
    pool.query("UPDATE pedago_chapters SET teaching_status = 'in_progress', declared_percent = 10 WHERE id = $1", [parent]),
    /PEDAGO_PARENT_PROGRESS_DERIVED/,
  );
  // Un chapitre déjà commencé ne peut pas recevoir de sous-chapitre.
  const leaf = await newChapter(programId, { title: "Géométrie" });
  await pool.query("UPDATE pedago_chapters SET teaching_status = 'in_progress', declared_percent = 10, progress_version = 1 WHERE id = $1", [leaf]);
  await expectPgError(newChapter(programId, { parentChapterId: leaf }), /PEDAGO_PARENT_HAS_PROGRESS/);
  // Re-rattachement interdit.
  await expectPgError(pool.query("UPDATE pedago_chapters SET parent_chapter_id = $1 WHERE id = $2", [leaf, child]), /PEDAGO_IMMUTABLE_SCOPE/);
  // Cohérence état / pourcentage et validée ≤ déclarée.
  await expectPgError(pool.query("UPDATE pedago_chapters SET declared_percent = 100 WHERE id = $1", [leaf]), /pedago_chapters_status_percent_check/);
  await expectPgError(pool.query("UPDATE pedago_chapters SET validated_percent = 50 WHERE id = $1", [leaf]), /pedago_chapters_validated_le_declared_check/);
  // Soumission : version exacte obligatoire.
  await expectPgError(
    pool.query("UPDATE pedago_chapters SET validation_status = 'pending', submitted_progress_version = 0, submitted_percent = 10, submitted_at = NOW() WHERE id = $1", [leaf]),
    /pedago_chapters_pending_shape_check/,
  );
  await expectPgError(pool.query("DELETE FROM pedago_chapters WHERE id = $1", [leaf]), /PEDAGO_HISTORY_IMMUTABLE/);
});

test("journal et décisions : rattachement cohérent, note interne jamais publique, immuables (UPDATE/DELETE/TRUNCATE)", { skip }, async () => {
  const programId = (await pool.query("SELECT id FROM pedago_programs WHERE school_course_id = $1", [fx.courseMathA1])).rows[0].id;
  const chapterId = await newChapter(programId, { title: "Mesures" });
  // Événement déclaré pour une autre classe / un autre cours que son programme.
  await expectPgError(newEvent(programId, chapterId, { classId: fx.classA2 }), /PEDAGO_TENANT_MISMATCH/);
  await expectPgError(newEvent(programId, chapterId, { courseId: fx.courseFrA1 }), /PEDAGO_TENANT_MISMATCH/);
  await expectPgError(newEvent(programId, chapterId, { schoolId: fx.schoolB }), /PEDAGO_TENANT_MISMATCH|violates foreign key/);
  await expectPgError(newEvent(programId, chapterId, { internalNote: "secret" }), /pedago_progress_events_internal_note_visibility_check/);
  const eventId = await newEvent(programId, chapterId);
  await expectPgError(pool.query("UPDATE pedago_progress_events SET chapter_title = 'x' WHERE id = $1", [eventId]), /PEDAGO_HISTORY_IMMUTABLE/);
  await expectPgError(pool.query("DELETE FROM pedago_progress_events WHERE id = $1", [eventId]), /PEDAGO_HISTORY_IMMUTABLE/);
  await expectPgError(pool.query("TRUNCATE pedago_progress_events CASCADE"), /PEDAGO_HISTORY_IMMUTABLE/);

  // PEDAGO-DEMO-RESET-01 / rév. 4 : UPDATE/DELETE refusés même sous ticket ;
  // TRUNCATE seul toléré. Provisionnement du rôle HORS boot (opérateur / CI).
  // GUC seul ne suffit plus. SAVEPOINT pour ne pas avorter la TX après un refus.
  {
    const { readLiveDatabaseIdentity, authorizePedagoHistoryTruncate } = require("../db/pedagoDemoHistoryReset");
    const { main: provisionResetRole } = require("../scripts/provision-pedago-demo-reset-role");
    const { rows: loginRows } = await pool.query("SELECT session_user AS u");
    const provisionUrl = (() => {
      const parsed = new URL(DATABASE_URL);
      parsed.pathname = `/${IT_DATABASE}`;
      return parsed.toString();
    })();
    await provisionResetRole({
      DATABASE_URL: provisionUrl,
      SOMAFRIK_DEMO_RESET_PG_GRANTEE: loginRows[0].u,
    });
    const expectOnClient = async (client, runQuery, pattern) => {
      await client.query("SAVEPOINT pedago_schema_expect");
      try {
        await expectPgError(Promise.resolve().then(() => runQuery()), pattern);
        await client.query("ROLLBACK TO SAVEPOINT pedago_schema_expect");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT pedago_schema_expect").catch(() => {});
        throw error;
      }
    };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('somafrik.demo_destructive_reset', 'RESET_DEMO_DATA', true)",
      );
      await expectOnClient(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      const live = await readLiveDatabaseIdentity(client);
      await authorizePedagoHistoryTruncate(client, live);
      await expectOnClient(
        client,
        () => client.query("UPDATE pedago_progress_events SET chapter_title = 'x' WHERE id = $1", [eventId]),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await expectOnClient(
        client,
        () => client.query("DELETE FROM pedago_progress_events WHERE id = $1", [eventId]),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await client.query("TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n, 0);
      await client.query("ROLLBACK");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE id = $1", [eventId])).rows[0].n, 1,
    "ROLLBACK restaure l'événement après TRUNCATE autorisé de test");

  const otherChapter = await newChapter(programId, { title: "Autre" });
  const insertDecision = (chapter, decision = "validated", reason = null) => pool.query(
    `INSERT INTO pedago_validation_decisions (school_id, chapter_id, program_id, event_id, decision, validated_percent,
        progress_version, structure_version, cycle, weighting_method, chapter_weight, chapter_title, decided_by, reason)
     VALUES ($1, $2, $3, $4, $5, 10, 1, 1, 1, 'equal', 1, 'Mesures', $6, $7) RETURNING id`,
    [fx.schoolA, chapter, programId, eventId, decision, fixtures.USERS.proviseurA, reason],
  );
  await expectPgError(insertDecision(otherChapter), /PEDAGO_TENANT_MISMATCH/);
  await expectPgError(insertDecision(chapterId, "correction_requested"), /pedago_validation_decisions_reason_check/);
  const decision = (await insertDecision(chapterId)).rows[0].id;
  await expectPgError(pool.query("UPDATE pedago_validation_decisions SET reason = 'x' WHERE id = $1", [decision]), /PEDAGO_HISTORY_IMMUTABLE/);
  await expectPgError(pool.query("DELETE FROM pedago_validation_decisions WHERE id = $1", [decision]), /PEDAGO_HISTORY_IMMUTABLE/);
});

test("entités parentes : re-rattachement refusé seulement si le module les référence", { skip }, async () => {
  await expectPgError(pool.query("UPDATE school_courses SET subject_id = $1 WHERE id = $2", [fx.frA, fx.courseMathA1]), /PEDAGO_PARENT_REBIND_FORBIDDEN/);
  await expectPgError(pool.query("UPDATE school_courses SET class_id = $1 WHERE id = $2", [fx.classA2, fx.courseMathA1]), /PEDAGO_PARENT_REBIND_FORBIDDEN/);
  await expectPgError(pool.query("UPDATE classes SET academic_year_id = $1 WHERE id = $2", [fx.yearAOld, fx.classA1]), /PEDAGO_PARENT_REBIND_FORBIDDEN/);
  await expectPgError(pool.query("UPDATE academic_years SET school_id = $1 WHERE id = $2", [fx.schoolB, fx.yearA]), /PEDAGO_PARENT_REBIND_FORBIDDEN/);
  await expectPgError(pool.query("UPDATE subjects SET school_id = $1 WHERE id = $2", [fx.schoolB, fx.mathA]), /PEDAGO_PARENT_REBIND_FORBIDDEN/);
  // Entités non référencées : comportement existant inchangé ; modifications non structurelles libres.
  await pool.query("BEGIN");
  try {
    await pool.query("UPDATE school_courses SET subject_id = $1 WHERE id = $2", [fx.frA, fx.courseMathA2]);
    await pool.query("UPDATE classes SET name = '6e A (renommée)' WHERE id = $1", [fx.classA1]);
    await pool.query("UPDATE subjects SET name = 'Maths' WHERE id = $1", [fx.mathA]);
  } finally {
    await pool.query("ROLLBACK");
  }
});

test("rollback : refusé tant que le module contient des données ; base vide → retrait puis re-migration", { skip }, async () => {
  const rollbackSql = fs.readFileSync(PEDAGOGICAL_PROGRESS_ROLLBACK_FILE, "utf8");
  await expectPgError(pool.query(rollbackSql), /PEDAGO_ROLLBACK_REFUSED/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n > 0, true, "données intactes");

  // Base vide dédiée : migration, rollback, re-migration.
  const url = await fixtures.resetIsolatedDatabase(DATABASE_URL, "somafrik_pedago_rollback_it");
  const emptyRepo = createPostgresRepository(url);
  const emptyPool = new Pool({ connectionString: url });
  try {
    await emptyRepo.init();
    await emptyPool.query(rollbackSql);
    const left = await emptyPool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE 'pedago\\_%'");
    assert.equal(left.rows[0].n, 0);
    const column = await emptyPool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'school_settings' AND column_name = 'pedagogical_progress_enabled'",
    );
    assert.equal(column.rowCount, 0);
    await emptyPool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL);
    const back = await emptyPool.query(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_name LIKE 'pedago\\_%'
          AND table_name NOT IN ('pedago_demo_reset_ticket', 'pedago_demo_reset_approval')`,
    );
    assert.equal(back.rows[0].n, PEDAGOGICAL_PROGRESS_TABLES.length);
  } finally {
    await emptyPool.end();
    await emptyRepo.pool?.end?.();
  }
});

test("preflight : lecture seule, verdict GO sur le banc", { skip }, async () => {
  // Script psql : les méta-commandes (\\set, \\pset) sont retirées pour l'exécuter par le pilote.
  const preflight = fs.readFileSync(PEDAGOGICAL_PROGRESS_PREFLIGHT_FILE, "utf8")
    .split("\n").filter((line) => !line.startsWith("\\")).join("\n");
  const client = await pool.connect();
  try {
    const result = await client.query(preflight);
    const rows = (Array.isArray(result) ? result : [result]).flatMap((entry) => entry.rows ?? []);
    const verdict = rows.find((row) => Object.values(row).some((value) => String(value).includes("VERDICT")));
    assert.ok(verdict, "ligne VERDICT attendue");
    assert.match(JSON.stringify(verdict), /GO/);
    assert.doesNotMatch(JSON.stringify(verdict), /NO-GO|NO_GO/);
  } finally {
    client.release();
  }
});
