# SECURITY-TENANT-01 / LOT 0 — Audit indépendant de l'intégrité multi-tenant (affectations et inscriptions)

| Champ | Valeur |
|---|---|
| Issue de référence | [#1178](https://github.com/Somafrik-education/Somafrik/issues/1178) |
| Base auditée | `develop@1d3429d93b5fd3245e33c3e02628b14d50e37c26` (backend inchangé par cette PR) |
| Moteur de preuve | PostgreSQL 16.15, instance loopback, bases jetables à suffixe aléatoire créées par `repository.init()` |
| Préproduction | Précontrôle autorisé (GO CTO du 2026-12-08), **non exécuté** : compte lecture seule non disponible (§ 10) |
| Production | **NO-GO**, ni lue ni modifiée |
| Modification métier | **Aucune** : code, schéma et migrations inchangés. La PR ajoute de la documentation et des scripts d'audit gardés. |
| Statut | **DRAFT / HOLD — NO MERGE** (révision 4 : corrections demandées par le CTO le 2026-12-08 19:57 UTC ; révision 3 : 18:59 UTC) |

## 0. Décisions CTO prises en compte (#1178, 2026-12-08 18:09 UTC)

| # | Décision | Traitement dans cette révision |
|---|---|---|
| 1 | GO précontrôle **préproduction uniquement**, compte lecture seule, `READ ONLY`, timeouts, agrégats anonymes, `ON_ERROR_STOP`, identité vérifiée, aucun secret. Prod NO-GO. NULL, orphelins et définitions exactes à compléter. Écart non nul = STOP. | Script réécrit et testé (§ 8). Exécution préprod **bloquée** faute de compte lecture seule (§ 10). |
| 2 | GO architecture **FK composites**, pas trigger. H4 à couvrir avant de déclarer l'intégrité des relations de classe (lot distinct). H3 : audit séparé. H5 : audit distinct. | § 9.1, § 11 |
| 3 | LOT 1 : migration, versionnement, preflight, rollback et tests sur bases jetables. **Pas d'activation automatique au boot pour les environnements existants.** Verrous mesurés isolément. Timeouts, concurrence, rollback, homonymes, ownership. Aucune FK métier activée au LOT 1 sans GO. | Verrous re-mesurés (§ 7). Principes de conception (§ 9). La PR LOT 1 sera séparée, après validation du LOT 0. |
| 4 | H2 : correctif séparé **obligatoire avant activation des FK**. H1 : issue séparée, vérifier si le chemin est encore utilisé. H6 : dette distincte, preuves boot témoin et boot vide. | § 11 (H1 : code mort ; H2 : mécanisme précisé ; H6 : preuves 06/07) |
| 5 | Complément #1211 : formulation des verrous, précontrôle = gate obligatoire, limites du script, garde locale, preuves reproductibles boot/rollback, SQLSTATE 23503, distinction constat API / garantie. | Ensemble du document, scripts et `run_lot0_evidence.sh` |

**Revue CTO de la révision 2 (18:59 UTC) → révision 3**

| # | Correction demandée | Traitement |
|---|---|---|
| R1 | Précontrôle : refuser une visibilité partielle RLS, fixer `search_path` et le schéma attendu, vérifier l'identité préprod au-delà du nom de base, ne publier ni rôles, ni propriétaires, ni commentaires non anonymisés | `row_security = off` (échec si une politique filtrerait) ; `search_path = pg_catalog, <expected_schema>, pg_temp` et présence des 8 tables dans le schéma ; identité **en deux temps** par empreinte ; rôles, propriétaires et commentaires remplacés par des booléens (§ 8) |
| R2 | Commentaire `AccessExclusiveLock` obsolète dans le prototype | Corrigé (`ShareRowExclusiveLock` enfant et parent, `ShareLock` pour l'index) |
| R3 | Runner : aucun échec masqué, assertions BOOT_OK/FAIL attendues, `row_count > 0`, nom de FK attendu, synchronisation sur verrou acquis, nettoyage des seuls objets créés, exclusion tunnel/proxy et `PGHOSTADDR`/`PGSERVICE` | Runner réécrit (§ 2) |
| R4 | Description de la PR à mettre à jour (H1 code mort, nombre de fichiers) | Faite |
| R5 | Préprod : ne pas créer de rôle ni extraire `DATABASE_URL` ; demander un rôle dédié ou une exécution supervisée | § 10 |
| R6 | LOT 1 : PR Draft distincte, dépendance explicite à #1211, pas de merge ; le gate reste obligatoire avant application | PR LOT 1 séparée |

**Revue CTO de la révision 3 (19:57 UTC) → révision 4**

| # | Correction demandée | Traitement |
|---|---|---|
| R7 | Filtre INFO `LIKE '%\_H_'` à vérifier sur fixture H3/H4 et à remplacer par une liste explicite | **Vérifié sur fixture** : avec `standard_conforming_strings = on`, l'ancien motif retenait bien les 4 identifiants H3/H4 et rien d'autre. Il dépendait cependant de ce réglage. Il est **remplacé par une liste explicite** de 4 identifiants. Le scénario 9 du runner construit une fixture H3 + H4 et vérifie : verdict GO, H4 détecté, `info_anomaly_rows` égal à la somme des 4 compteurs explicites. |
| R8 | Vérifier `session_replication_role = origin` et des triggers RI actifs en mode origin : un trigger en mode R seulement ne suffit pas | Trois nouveaux contrôles **BLOQUANTS** : `FK_ri_triggers_not_origin` (`tgenabled` R **ou** D, et plus seulement D), `FK_ri_triggers_count_mismatch` (exactement 4 triggers RI par FK), `ENV_session_replication_role_not_origin` (session, plus forçage `ALTER DATABASE/ROLE … SET`). Scénario 10 : trigger RI parent en mode REPLICA, d'où STOP. Scénario 11 : `ALTER DATABASE … SET session_replication_role = replica`, d'où STOP (compteur 2), puis GO après restauration. |
| R9 | Ne pas réexécuter sur prod | Aucun accès prod ; le préflight préprod n'est toujours **pas** exécuté (§ 10). |

## 1. Synthèse

1. **C03a, C03b et C06 sont confirmés sur PostgreSQL réel.** Le défaut est plus large : PostgreSQL accepte **10 écritures inter-établissements** sur `teacher_assignments` et `enrollments`, que ce soit par `INSERT`, `UPDATE` ou `ON CONFLICT … DO UPDATE` (§ 4).
2. **Constat limité aux chemins audités, ce n'est pas une garantie.** À `develop@1d3429d9`, chaque écriture **runtime** inventoriée résout ses références avec un filtre `school_id` (§ 5). Cela ne garantit rien pour un futur endpoint, un script, un import ou une réparation SQL : seule une contrainte PostgreSQL apporte une garantie générale.
3. **Vecteur de corruption réel hors production (H2).** Trois seeds font `INSERT INTO classes … ON CONFLICT (class_code) DO UPDATE … RETURNING id`, avec un `class_code` unique **globalement** (§ 5.3).
4. **Pas de matières partagées. Les triggers finance ne gênent pas** (§ 6).
5. **Prototype sur clone jetable :** 7 FK composites `(school_id, x_id)` rejettent les 10 cas avec **SQLSTATE 23503** et la contrainte nommée. Les écritures légitimes, y compris une inscription sans classe, restent acceptées. Le rollback rétablit l'état initial (§ 7). Ce n'est **pas** la migration LOT 1.
6. **Correction des verrous publiés en révision 1.** La mesure initiale mélangeait `DROP` et `ADD` dans une même transaction. `ADD FOREIGN KEY … NOT VALID` prend en réalité un `ShareRowExclusiveLock` sur l'enfant **et** sur le parent : les écritures sont bloquées, les lectures non, **jusqu'au COMMIT** (§ 7).
7. **Correction de H1.** `materializeBackOfficeAssignment` est du **code mort** : son unique appelant a été retiré au LOT 8. Ce n'est pas un « échec silencieux » côté HTTP (§ 11).

## 2. Méthode et reproductibilité

**Rejeu historique uniquement.** Les preuves ci-dessous décrivent le backend exact `1d3429d93b5fd3245e33c3e02628b14d50e37c26`, et non le `develop` intégré après #1216/#1222. Les politiques d'autorisation du seed ont changé : les attentes historiques de boot H6 ne valent pas preuve de non-régression actuelle. Le runner refuse un backend différent AVANT toute connexion SQL. Pour reproduire, utiliser un worktree jetable du SHA audité, y copier ce dossier d'audit depuis le commit qui le contient, installer les dépendances historiques, puis lancer la commande sur PostgreSQL local uniquement. Ne jamais restaurer l'ancien backend dans une base réelle. Le gate `preflight_cross_tenant_readonly.sql` reste distinct et soumis à son propre GO opérateur.

Toutes les preuves locales historiques se rejouent en une commande sur ce worktree :

```bash
PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash docs/audit/security-tenant-01/run_lot0_evidence.sh
```

- **Gardes locales :** refus si `PGHOST` n'est pas loopback, si `PGHOSTADDR` est contradictoire, si `PGSERVICE` ou `PGSERVICEFILE` est défini, si `NODE_ENV=production` ou si `RENDER` est défini. **Anti-tunnel :** le backend PostgreSQL joint doit être un processus enfant du postmaster local (`/proc/<pid>/status` comparé à `data_directory/postmaster.pid`). Les quatre refus d'environnement ont été testés.
- **Aucun échec masqué :** `set -euo pipefail`, plus aucun `|| true` sur les boots ni sur le test Node. Chaque boot est comparé à son résultat attendu (`BOOT_OK` ou `BOOT_FAIL <code>`), et le test `audit10` doit sortir en 0 avec `# fail 0` et `# skipped 0`. Un écart arrête le runner en `T01_RUNNER ÉCHEC`.
- **Assertions de la reproduction :** un cas attendu accepté doit avoir écrit au moins une ligne (`row_count > 0`) ; un cas attendu rejeté doit porter `23503` **et** le nom de FK attendu.
- **Concurrence :** les scénarios L6 à L8 sont synchronisés sur `pg_locks`, sans `sleep`. S1 prend son verrou, puis attend un verrou consultatif détenu par le runner. S2 ne s'exécute qu'une fois S1 observé détenteur du verrou attendu et en attente.
- **Nettoyage :** seuls les bases et le rôle créés par ce run sont supprimés (`trap EXIT`).
- **Durée observée :** environ 60 s.

| Fichier | Rôle | Garde |
|---|---|---|
| `repro_cross_tenant_writes.sql` | 16 cas, chacun dans un sous-bloc annulé ; SQLSTATE et contrainte capturés ; assertion `-v expect=baseline\|fk` | base `somafrik_tenant01_*` et serveur loopback, sinon `T01_GUARD` (code 3) |
| `feasibility_composite_fk_prototype.sql` / `.rollback.sql` | Prototype et retour arrière par marqueur de propriété | idem |
| `preflight_cross_tenant_readonly.sql` | Gate en lecture seule (§ 8) | `expected_db`, `expected_schema`, empreinte en deux temps, compte sans droit d'écriture, `row_security = off` |
| `tools/boot-init.js` | `repository.init()` sur base jetable | loopback, `somafrik_tenant01_*`, hors production |

| Preuve | Contenu |
|---|---|
| [00](evidence/00-audit10-characterization.txt) | `schoolSetupGuided.audit10.pg.test.js` : 17/17, C03/C06 `accepted: true` |
| [01](evidence/01-repro-baseline-develop.txt) | Reproduction sur `develop` (`expect=baseline`, 0 écart) |
| [02](evidence/02-repro-with-composite-fk-prototype.txt) | Prototype → reproduction (`expect=fk`, 0 écart) → ownership → rollback → reproduction (`expect=baseline`) → refus de la garde |
| [03](evidence/03-catalog-inventory.txt) | Inventaire `pg_constraint`, `pg_indexes`, `pg_trigger` après `init()` |
| [04](evidence/04-preflight-local-go-stop.txt) | Précontrôle : refus superuser, `expected_db`, `expected_schema`, arrêt « identify », refus d'empreinte, **échec RLS**, **STOP** sur anomalie injectée, **GO** sur base saine |
| [05](evidence/05-lock-modes.txt) | Verrous mesurés isolément (L1–L5, modes attendus vérifiés) et en concurrence (L6–L8, synchronisés sur `pg_locks`) |
| [06](evidence/06-boot-h6-and-idempotence.txt) | Boot vide × 2 ; boot témoin seedé (H6) |
| [07](evidence/07-boot-prototype-rollback-empty-db.txt) | Base vide : prototype → boot × 2 → rollback → boot |

## 3. Schéma actuel (après `repository.init()`)

### 3.1 Tables cibles

| Table | Clés étrangères | Unicité | Triggers |
|---|---|---|---|
| `teacher_assignments` | `school_id → schools(id)`, `teacher_id → teachers(id)`, `class_id → classes(id)`, `subject_id → subjects(id)`, `academic_year_id → academic_years(id)` | `uq_teacher_assignments_active_tuple` (partiel, `status = 'active'`) | aucun |
| `enrollments` | `school_id → schools(id)`, `student_id → students(id)`, `class_id → classes(id)` (**nullable**), `academic_year_id → academic_years(id)` | `UNIQUE (student_id, academic_year_id)` | aucun |

Ces FK ne portent que sur l'`id` : **aucune ne lie la ligne à l'établissement du parent.**

### 3.2 Cibles possibles d'une FK composite

| Parent | `UNIQUE (school_id, id)` présent au boot ? | Source |
|---|---|---|
| `subjects` | **Oui** : `uq_subjects_school_id_id` | `20261103_subject_hierarchy.sql` (boot) |
| `students` | **Oui** : `students_school_id_id_uidx` | `schema.sql`, `studentAccessCardsSchema.js` |
| `classes` | **Non** | `classes_id_year_school_unique` n'existe que via la migration **manuelle** `20261105_report_card_class_scope.sql`, non appliquée au boot |
| `teachers` | **Non** | — |
| `academic_years` | **Non** (seulement `UNIQUE (school_id, name)`) | — |

### 3.3 Précédents dans le dépôt

- FK composites same-school : `subjects_parent_same_school_fk`, `student_access_cards_student_tenant_fk`, liaisons `report_card_*` → `classes (id, academic_year_id, school_id)`.
- Triplet **preflight / migration / rollback** avec marqueur de propriété : `20261105_report_card_class_scope.*.sql`.
- Inventaire fail-safe qui refuse plutôt que corriger : `20260814_teacher_assignments_active_uniqueness.sql`.

## 4. Reproduction sur PostgreSQL réel

A est un établissement qui a des élèves, B un autre établissement. Écritures en SQL direct, chaque cas isolé et annulé.

| Cas | Écriture | `develop` | Prototype FK composites |
|---|---|---|---|
| TA-OK | Affectation cohérente A/A/A/A | acceptée | **acceptée** |
| EN-OK | Inscription cohérente A/A/A | acceptée | **acceptée** |
| C06n | Inscription cohérente sans classe (`class_id NULL`) | acceptée | **acceptée** |
| **C03a** | `INSERT teacher_assignments.class_id` = classe de B | **acceptée** | `23503` `t01p_ta_class_tenant_fk` |
| **C03b** | `INSERT teacher_assignments.subject_id` = matière de B | **acceptée** | `23503` `t01p_ta_subject_tenant_fk` |
| C03c | `INSERT teacher_assignments.teacher_id` = enseignant de B | **acceptée** | `23503` `t01p_ta_teacher_tenant_fk` |
| C03d | `INSERT teacher_assignments.academic_year_id` = année de B | **acceptée** | `23503` `t01p_ta_year_tenant_fk` |
| C03u | `UPDATE teacher_assignments SET class_id` = classe de B | **acceptée** | `23503` `t01p_ta_class_tenant_fk` |
| **C06** | `INSERT enrollments.class_id` = classe de B | **acceptée** | `23503` `t01p_en_class_tenant_fk` |
| C06b | `INSERT enrollments.student_id` = élève de A sous `school_id` = B | **acceptée** | `23503` `t01p_en_student_tenant_fk` |
| C06c | `INSERT enrollments.academic_year_id` = année de B | **acceptée** | `23503` `t01p_en_year_tenant_fk` |
| C06u | `UPDATE enrollments SET class_id` = classe de B | **acceptée** | `23503` `t01p_en_class_tenant_fk` |
| C06x | `ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id` = classe de B | **acceptée** | `23503` `t01p_en_class_tenant_fk` |
| C03e | INFO H3 : année de l'affectation ≠ année de la classe (même établissement) | acceptée | acceptée (hors périmètre) |
| C07 | INFO H4 : `classes.academic_year_id` = année de B | acceptée | acceptée (lot distinct) |
| C03x | INFO H1 : UPSERT `materializeBackOfficeAssignment` | `42P10` | `42P10` (code mort) |

## 5. Inventaire des chemins d'écriture (constat à `develop@1d3429d9`)

« Tenant-safe » qualifie ici **le code audité à ce SHA**, et non une garantie : toute nouvelle écriture échappe à ce constat tant que les FK ne sont pas actives.

### 5.1 `teacher_assignments` (runtime)

| Site | Opération | Origine des ids | Constat |
|---|---|---|---|
| `backend/db/teacherAssignmentsRepository.js:538` `create` | `INSERT` | `resolveReferences` : enseignant, classe et matière filtrés par `school_id = school.id` ; année = `classes.academic_year_id` | Tenant-safe |
| `backend/db/teacherAssignmentsRepository.js:607` `update` | `UPDATE … SET teacher_id, class_id, subject_id, academic_year_id WHERE id AND school_id` | `resolveReferences` | Tenant-safe |
| `backend/db/teacherAssignmentsRepository.js:670` `remove` | `UPDATE SET status = 'deleted'` | aucune référence modifiée | Neutre |
| `backend/db/teacherLifecycleRepository.js:316` `archive` | `UPDATE SET status = 'deleted' WHERE teacher_id` | aucune référence modifiée | Neutre |
| `backend/db/postgresRepository.js:4753` `materializeBackOfficeAssignment` | `INSERT … ON CONFLICT (cols) DO UPDATE` | — | **Code mort** (H1), inexécutable (`42P10`) |
| `backend/db/postgresRepository.js:5813` `seedAcademicData` (démo, non-prod) | `INSERT … ON CONFLICT DO NOTHING` | `classIds` issus de l'upsert `classes` global | **À risque** (H2) |

### 5.2 `enrollments` (runtime)

| Site | Opération | Origine des ids | Constat |
|---|---|---|---|
| `backend/db/classStudentsRepository.js:491` | `INSERT` | élève créé pour `school.id` ; classe résolue dans l'établissement ; année = `classRow.academic_year_id` | Tenant-safe |
| `backend/db/postgresRepository.js:4171/4193` `ensureActiveEnrollment` | `INSERT … ON CONFLICT DO NOTHING`, `UPDATE SET class_id WHERE student_id AND academic_year_id` | La fonction ne vérifie pas elle-même le tenant. Ses 2 appelants (`:4871`, `:4969`) passent une classe issue de `ensureClassForSchool(school_id)`. | Tenant-safe par ses appelants, **fragile** |
| `backend/lib/studentEnrollmentC18.js:339/430/482/522` | `UPDATE … WHERE id AND school_id` ; classe résolue `AND school_id` (l. 380–385) | | Tenant-safe |
| `backend/db/studentLifecyclePg.js:59` | `UPDATE SET status = 'archived'` | aucune référence modifiée | Neutre |
| `backend/db/financeSchema.js:276`, `migrations/20260827_finance_f3_obligation_lifecycle.sql:5` | `UPDATE SET class_effective_date` | aucune référence modifiée | Neutre |
| `backend/db/postgresRepository.js:5798` `seedAcademicData` (démo) | `INSERT … ON CONFLICT DO UPDATE SET class_id` | `classIds` issus de l'upsert `classes` global | **À risque** (H2) |

### 5.3 Scripts (hors runtime)

| Script | Constat |
|---|---|
| `backend/scripts/seed-platform-bulk.js:267/371/385`, `backend/scripts/migrate-test-data.js:72/171/186`, `seedAcademicData` (`postgresRepository.js:5677`) | Motif H2 (§ 11). Chacun s'exécute dans une transaction (`BEGIN … COMMIT`). |
| `backend/scripts/verify-*.js`, `bench-p0-web-01-*.js`, `scripts/verify-pre-e1-*.js`, `docs/audits/perf-01/seed.sql` | Fixtures dans un même établissement ; à rejouer au LOT 4 |
| `scripts/cleanup-e2e-data.js` | `DELETE … WHERE school_id` : non concerné |
| 176 fichiers `*.pg.test.js` (≈ 100 écrivent dans ces tables) | À rejouer au LOT 4. Toute fixture inter-établissements deviendra rouge : on corrige la fixture, jamais le test. |

## 6. Points demandés par le mandat

### 6.1 Matières partagées

- `subjects.school_id` est `NOT NULL`, avec `uq_subjects_school_subject_code (school_id, subject_code)`. L'unicité globale historique a été supprimée (`schema.sql` l. 186–188).
- Les sous-matières sont déjà contraintes same-school (`subjects_parent_same_school_fk`).
- Aucun catalogue global (`is_shared`, `global_subject`, `catalog_subject`).

Une FK `(school_id, subject_id) → subjects (school_id, id)` ne casse donc aucun usage légitime connu.

### 6.2 Triggers finance

- Aucun trigger sur `enrollments` ni `teacher_assignments`.
- `student_fee_obligations_assert_active_enrollment_scope()` **lit** `enrollments` avec `e.school_id = NEW.school_id … FOR UPDATE OF e` : une FK composite n'y change rien.
- `ensureActiveEnrollment` exécute le changement de classe et la synchronisation finance dans la même transaction. Une violation de FK annulerait l'ensemble (fail-closed). Le LOT 3 doit le prouver par un test : obligations non annulées.

### 6.3 Concurrence

- Une FK pose `FOR KEY SHARE` sur la ligne parente : une suppression concurrente est sérialisée, sans fenêtre TOCTOU.
- Aucune écriture du dépôt ne modifie `school_id` d'un parent. `ON UPDATE NO ACTION` ne bloque donc aucun chemin.

## 7. Verrous et faisabilité (mesures isolées, [evidence/05](evidence/05-lock-modes.txt))

**Règle :** un verrou de table est **conservé jusqu'à la fin de la transaction**. Enchaîner `ADD … NOT VALID` puis `VALIDATE` dans **une même** transaction ne réduit donc pas la durée des verrous (L5). Le découpage n'a d'intérêt qu'en **transactions séparées**.

| # | Instruction (seule dans sa transaction) | Enfant `teacher_assignments` | Parent | Effet |
|---|---|---|---|---|
| L1 | `CREATE UNIQUE INDEX … ON classes (school_id, id)` | — | `ShareLock` | Écritures sur le parent bloquées pendant la construction |
| L2 | `ADD FOREIGN KEY … NOT VALID` | `ShareRowExclusiveLock` | `ShareRowExclusiveLock` | Écritures bloquées sur les **deux** tables ; lectures libres ; aucun scan |
| L3 | `ADD FOREIGN KEY` (validée immédiatement) | `ShareRowExclusiveLock` | `ShareRowExclusiveLock` + `RowShareLock` | Comme L2, **pendant tout le scan** |
| L4 | `VALIDATE CONSTRAINT` (FK déjà commitée) | `ShareUpdateExclusiveLock` | `RowShareLock` | Lectures et écritures **non bloquées** |
| L5 | `ADD … NOT VALID` + `VALIDATE` dans la même transaction | `ShareRowExclusiveLock` + `ShareUpdateExclusiveLock` | `ShareRowExclusiveLock` + `RowShareLock` | Les verrous de L2 restent détenus pendant le scan |

| # | Scénario concurrent (`lock_timeout = 1s` côté session 2 ; S2 lancée seulement quand S1 détient le verrou, vérifié dans `pg_locks`) | Résultat |
|---|---|---|
| L6 | S1 : `ADD … NOT VALID` non commité (4 s) | S2 `INSERT teacher_assignments` → **lock timeout** ; S2 `UPDATE subjects` (parent) → **lock timeout** ; S2 `SELECT` sur les deux tables → OK |
| L7 | S1 : `VALIDATE` non commité (4 s) | S2 `INSERT teacher_assignments` → **OK** |
| L8 | S1 : écriture non commitée sur `teacher_assignments` (4 s) ; S2 = migration `ADD … NOT VALID` | Migration → **lock timeout**, contrainte absente après l'échec (0) : échec propre, rien de partiel |

**Faisabilité :**
- Prototype sur clone seedé : 7/7 FK validées, et **10/10 cas en `23503`** avec la contrainte nommée.
- Témoins acceptés : TA-OK, EN-OK et C06n.
- Ownership : le rollback ne supprime que les objets marqués `security-tenant-01:lot0-prototype` ; un index homonyme `t01p_` non marqué est conservé.
- Après rollback, la reproduction revient à l'état `baseline`.
- Base vide : prototype → `init()` × 2 OK, contraintes intactes → rollback (10 objets) → `init()` OK.

Ces mesures ne concernent que le prototype. Les tests de timeouts, de concurrence, de rollback, d'homonymes incompatibles et d'ownership de la **migration** relèvent de la PR LOT 1.

## 8. Précontrôle : gate obligatoire

Le précontrôle est un **gate bloquant** : aucune contrainte ne s'applique sur un environnement sans verdict **GO** rejoué immédiatement avant l'application.

- Un verdict **STOP** arrête le processus : code de sortie 3, rapport au CTO, **aucune réparation automatique**.
- Une réparation éventuelle suit une procédure dédiée, sur GO CTO et avec sauvegarde.

| Garantie | Mise en œuvre | Testé ([evidence/04](evidence/04-preflight-local-go-stop.txt)) |
|---|---|---|
| Arrêt sur erreur | `\set ON_ERROR_STOP on` ; tout refus lève une exception (code 3) | oui |
| Lecture seule | `BEGIN … REPEATABLE READ READ ONLY` ; aucun objet créé (pas même `TEMP`, interdit en `READ ONLY`) | oui |
| Timeouts | `statement_timeout` 60 s, `lock_timeout` 2 s, `idle_in_transaction_session_timeout` 120 s | — |
| Visibilité complète (RLS) | `SET LOCAL row_security = off` : PostgreSQL **échoue** si une politique filtrerait les lignes, au lieu de renvoyer des comptages partiels ; état RLS par table (booléens) | échec sur politique filtrante injectée |
| Schéma | `-v expected_schema` (défaut `public`) ; `search_path = pg_catalog, <schéma>, pg_temp` ; les 8 tables doivent être dans ce schéma | refus sur schéma erroné |
| Identité d'environnement | `-v expected_db` égal à `current_database()`, **plus** une empreinte en deux temps. Étape 1 (`expected_fingerprint=identify`) : affiche nom de base, version majeure, `in_recovery`, nombre d'établissements, date du premier établissement et empreinte (hachage de hachages d'identifiants), puis **s'arrête avant tout comptage**. L'opérateur et le CTO confirment ces signaux par un canal indépendant (par exemple le nombre d'établissements dans le Superadmin préprod). Étape 2 : `expected_fingerprint=<empreinte confirmée>`, avec refus si elle diffère. | arrêt identify ; refus d'empreinte d'une autre base |
| Compte lecture seule | refus si `rolsuper`, `rolbypassrls`, ou droit `INSERT/UPDATE/DELETE/TRUNCATE` sur l'une des 8 tables | refus superuser ; GO avec rôle `SELECT` seul |
| Anonymisation | comptages agrégés et définitions de schéma ; **aucun** nom de rôle ni de propriétaire, **aucun** contenu de commentaire (booléens `has_comment` et `t01_marker`), aucun identifiant de ligne, aucun hôte, aucune URL, aucun secret | revue de la sortie (04) |
| Mode de réplication et triggers RI | `session_replication_role` doit valoir `origin` dans la session, sans forçage par base ou rôle (`pg_db_role_setting`) ; triggers RI des FK en `O` ou `A` uniquement (R ou D bloquant) ; exactement 4 triggers RI par FK | STOP sur trigger RI en REPLICA ; STOP sur `session_replication_role` forcé ; GO après restauration |
| Contenu | NULL, **orphelins**, inter-établissements, FK simples non validées, INFO H3/H4 (liste explicite)/`class_id NULL` ; **définitions exactes** (`pg_get_constraintdef`, `pg_get_indexdef`, validité, `confmatchtype`/`confupdtype`/`confdeltype`) ; **noms réservés LOT 1** (homonymes) ; volumes | STOP sur 1 inscription inter-établissements injectée ; GO sur base saine |

**Limites du script :**
1. Photographie à l'instant T : une écriture postérieure peut créer un écart. Il faut rejouer le gate juste avant l'application, dans la même fenêtre.
2. `READ ONLY` n'empêche pas les écritures des autres sessions, et le script ne verrouille aucune table.
3. Les orphelins supposent qu'une FK simple a été contournée (`session_replication_role`, triggers RI désactivés ou en mode REPLICA). Le script bloque sur ces situations **au moment du contrôle** ; il ne prouve pas qu'elles n'ont jamais existé auparavant (d'où le comptage des orphelins).
4. Périmètre limité à `teacher_assignments`, `enrollments` et à leurs parents directs (H5 exclu).
5. Les compteurs INFO ne bloquent pas le gate LOT 2/3 mais doivent être reportés (H3, H4).
6. La liste des noms réservés suppose les noms LOT 1 proposés au § 9 ; elle sera mise à jour si la conception change.
7. L'empreinte lie l'étape 2 à la base observée à l'étape 1. Elle ne prouve pas à elle seule qu'il s'agit de la préproduction : c'est la confirmation indépendante des signaux de l'étape 1 qui l'établit.
8. Le contrôle RLS échoue au premier tableau filtré ; il ne liste pas les autres.

## 9. Conception LOT 1 (principes ; PR séparée après validation du LOT 0)

### 9.1 Architecture décidée

FK composites `(school_id, x_id) → parent (school_id, id)` :

| Enfant | FK proposées | Cible à créer |
|---|---|---|
| `teacher_assignments` | `teacher_assignments_class_tenant_fk`, `_subject_tenant_fk`, `_teacher_tenant_fk`, `_academic_year_tenant_fk` | `uq_classes_school_id_id`, `uq_teachers_school_id_id`, `uq_academic_years_school_id_id` |
| `enrollments` | `enrollments_class_tenant_fk` (`MATCH SIMPLE` : `class_id NULL` reste permis), `_student_tenant_fk`, `_academic_year_tenant_fk` | `subjects` et `students` déjà munis de leur cible |

### 9.2 Principes proposés

1. **Pas d'activation automatique au boot pour les environnements existants.** Une migration contrôlée est appliquée avant le déploiement, par un opérateur, sur GO CTO.
2. **Garde de readiness ou de boot :** le backend détecte si les contraintes sont absentes ou non validées et le signale. Le comportement exact (journal, `/api/health`, refus) sera proposé au LOT 1 pour décision.
3. **Intégration explicite** aux bases de test et aux installations neuves, pour que les tests PG prouvent les contraintes. Le mécanisme sera proposé au LOT 1.
4. **Versionnement en triplet :** `…preflight.sql` (le présent gate), `….sql` et `….rollback.sql`, avec marqueur `COMMENT` de propriété et vérification de la définition exacte avant `ADD`. Un homonyme incompatible provoque un refus, jamais un `DROP`.
5. **Ordre de la migration :**
   - Les index se créent en `CREATE UNIQUE INDEX CONCURRENTLY`, hors transaction, avec contrôle `indisvalid`.
   - Les FK s'ajoutent en `ADD … NOT VALID`, une transaction courte par table, avec `lock_timeout`.
   - `VALIDATE CONSTRAINT` s'exécute dans des transactions séparées.
   - En cas d'échec d'une étape, l'état reste cohérent et la reprise est idempotente.
6. **Séparation des lots :**
   - LOT 1 = outillage et tests sur bases jetables, **sans activation des FK métier** ;
   - LOT 2 = FK `teacher_assignments` ;
   - LOT 3 = FK `enrollments`.
   - Chaque activation est soumise à un GO.
7. **Prérequis d'activation :**
   - correctif H2 mergé ;
   - gate préprod **GO** ;
   - lot H4 traité avant de déclarer l'intégrité des relations de classe.

### 9.3 Ordonnancement et retour arrière

| Étape | Bloquant ? | Retour arrière |
|---|---|---|
| Précontrôle préprod (lecture seule) | **Oui : gate**, STOP = arrêt et rapport | — |
| Correctif H2 | Oui, avant toute activation FK | revert de la PR |
| Migration préprod au SHA identifié | Oui, refus si le gate n'est pas GO au moment de l'application | `….rollback.sql` (objets marqués uniquement ; données intactes) |
| Smoke préprod (LOT 5) | — | rollback SQL ou redéploiement du SHA précédent |
| Production | **NO-GO** (hors mandat) | — |

## 10. Précontrôle préproduction : non exécuté (blocage)

Le GO CTO impose un **compte lecture seule**. Or aucun compte de ce type n'est documenté ni disponible dans cette session.

| Voie | Pourquoi je ne l'utilise pas |
|---|---|
| `DATABASE_URL` du service Render `somafrik-api-preprod` | C'est le compte applicatif (lecture-écriture) : contraire au GO. De plus, l'extraire exposerait un secret. |
| Créer un rôle lecture seule en préprod | Ce serait une écriture sur la préprod : hors GO. |

**Pour débloquer, deux options (décision CTO / exploitant) :**
- **(a)** L'exploitant crée ou fournit un rôle `SELECT` seul et transmet la connexion par un canal sécurisé, jamais dans GitHub.
- **(b)** Exécution supervisée : l'exploitant lance lui-même `preflight_cross_tenant_readonly.sql`, d'abord avec `-v expected_db=<base préprod> -v expected_fingerprint=identify`, puis, après confirmation des signaux, avec l'empreinte confirmée. Il publie ensuite les deux sorties, anonymes par construction.

Conformément à la décision CTO, **je ne crée aucun rôle et je n'extrais pas `DATABASE_URL`**. La conception locale du LOT 1 avance sans attendre cet accès, mais le gate reste obligatoire avant toute application.

Le script refusera de s'exécuter si le compte peut écrire.

## 11. Constats hors périmètre (signalés, non corrigés)

| # | Constat | Suite demandée par le CTO |
|---|---|---|
| H1 | `materializeBackOfficeAssignment` (`postgresRepository.js:4753`) : `ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id, assignment_role)` sans unicité non partielle correspondante → `42P10`. Son **unique** appelant `syncPedagogyStaffDomainFromBackOffice` n'est plus appelé nulle part depuis le retrait LOT 8 : `saveBackOfficeState` lève `BACKOFFICE_STATE_WRITE_REMOVED` (`postgresRepository.js:2893`), ce que vérifie `pedagogyStaffSyncRepository.test.js`. **Code mort, sans impact runtime.** La révision 1 parlait à tort d'échec silencieux HTTP. | Issue séparée. Ne pas réactiver le legacy. |
| H2 | Seeds : `INSERT INTO classes … ON CONFLICT (class_code) DO UPDATE SET name … RETURNING id`, avec `class_code` unique **globalement** (`seedAcademicData`, `seed-platform-bulk.js`, `migrate-test-data.js`). En cas de collision, la classe **de l'autre établissement est renommée** et son id est réutilisé. Avec FK, une écriture enfant échoue et la transaction du seed annule tout, renommage compris. En revanche, une collision **sans** écriture enfant renomme silencieusement la classe étrangère, **même avec les FK**. | Correctif séparé **obligatoire avant activation des FK**, avec test de collision et d'atomicité. |
| H3 | Année de l'affectation ou de l'inscription ≠ année de la classe (même établissement). | Audit séparé (transferts et historiques), pas de contrainte automatique. |
| H4 | `classes.academic_year_id` peut pointer vers l'année d'un autre établissement (C07). | Lot distinct ciblé, avec tests, **avant** de déclarer l'intégrité des relations de classe. |
| H5 | Autres tables référençant `classes(id)` / `subjects(id)` sans `school_id` : `school_courses`, `class_head_teachers`, `grades`, `evaluations`, `exams`, `attendance`, `course_schedule*`, `attendance_roll_calls`, `student_card_batches`, `fee_grids`, `student_fee_obligations`, `report_cards`, `promotion_decisions`, `announcements.target_class_id`. | Audit distinct, sans élargissement global. |
| H6 | Le boot suivant d'une base seedée démo échoue en `CANONICAL_SCHOOL_COURSE_AMBIGUOUS`, avec ou sans seed, et **sans aucune contrainte ajoutée** ([06](evidence/06-boot-h6-and-idempotence.txt)). Une base vide redémarre sans erreur, avant comme après le prototype ([06](evidence/06-boot-h6-and-idempotence.txt), [07](evidence/07-boot-prototype-rollback-empty-db.txt)). Le défaut préexiste : ce n'est pas une régression du prototype. | Dette distincte. |

## 12. PR concurrentes (ouvertes au 2026-12-08)

| PR | Fichiers recoupés | Interaction |
|---|---|---|
| [#1181](https://github.com/Somafrik-education/Somafrik/pull/1181) (HEAD `f532fa52`) | `backend/db/teacherAssignmentsRepository.js` et son test | Matérialise `school_courses` ; ne change pas les écritures `teacher_assignments`. Conflit textuel possible au LOT 2. |
| [#1195](https://github.com/Somafrik-education/Somafrik/pull/1195) (HEAD `6dd4d563`, `dirty`) | `backend/db/postgresRepository.js` | Hors chemins TA/EN ; conflit textuel seulement |
| [#1200](https://github.com/Somafrik-education/Somafrik/pull/1200) (HEAD `a6a189fa`) | `backend/db/postgresRepository.js`, migration `20261123_*` | Hors domaine ; ordre des migrations à surveiller |
| [#1180](https://github.com/Somafrik-education/Somafrik/pull/1180) | aucun | Même issue #1179 ; parcours de tests à rejouer |
| #908–#917, #1058, #648 | `schema.sql` / autres migrations | Domaines NFC, bulletins, push ; aucune table recoupée |

## 13. Risques

| Risque | Mitigation |
|---|---|
| Écarts historiques en préprod | Le gate STOP arrête tout, sans réparation automatique ; procédure dédiée sur GO CTO |
| `ShareRowExclusiveLock` sur l'enfant **et** le parent pendant `ADD … NOT VALID` (écritures bloquées) | Transactions courtes et séparées, `lock_timeout` (L8 : échec propre), fenêtre hors pointe ; `VALIDATE` séparé ne bloque pas les écritures (L7) |
| `CREATE UNIQUE INDEX` non concurrent : `ShareLock` (écritures bloquées sur le parent) | `CONCURRENTLY` hors transaction + contrôle `indisvalid` (LOT 1) |
| Renommage de classe étrangère par les seeds (H2) | Correctif H2 avant activation |
| Fixtures inter-établissements dans les tests | Rejeu complet au LOT 4 ; correction des fixtures, jamais désactivation |
| Conflits avec #1181, #1195, #1200 | Rebase par lot, diff CTO |
| Compte lecture seule préprod indisponible | Options (a)/(b) au § 10 |

## 14. Décisions et actions attendues

1. **Préprod :** l'exploitant fournit un rôle dédié en lecture seule par canal sécurisé (option a), ou procède à une exécution supervisée en deux temps (option b).
2. Validation documentaire du LOT 0 (révision 3). La conception LOT 1 avance en parallèle dans une PR Draft distincte qui dépend de #1211, sans activation ni déploiement (GO CTO du 18:59).
3. Suivi des issues séparées [#1212](https://github.com/Somafrik-education/Somafrik/issues/1212) (H1), [#1213](https://github.com/Somafrik-education/Somafrik/issues/1213) (H2, prérequis d'activation) et [#1214](https://github.com/Somafrik-education/Somafrik/issues/1214) (H6), et des audits H3, H4 et H5 à planifier.

---

SECURITY-TENANT-01 / LOT 0 — DRAFT / HOLD — PRÊT POUR DIFF CTO INDÉPENDANT.
