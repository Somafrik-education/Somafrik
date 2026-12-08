# SECURITY-TENANT-01 / LOT 1 — conception de la migration des FK composites d'intégrité tenant

> **Statut : DRAFT / HOLD / NO MERGE.** Conception seulement (GO CTO du 2026-12-08 18:59, #1178).
> **Rien n'est activé.** Aucun fichier n'est appliqué au démarrage, par un déploiement ou sur un
> environnement existant. Aucun accès préprod ni prod. Aucune donnée scolaire n'est corrigée,
> supprimée ni réattribuée.
> **Dépendance explicite : #1211 (LOT 0)**, qui contient l'audit, les preuves et le gate
> d'environnement préprod. Ce LOT 1 ne peut pas être fusionné avant la décision CTO sur #1211.

## 1. Objet

Ce lot outille, sans l'activer, la garantie PostgreSQL décidée par le CTO (FK composites, pas de
trigger) : aucune ligne `teacher_assignments` ou `enrollments` ne peut référencer une classe, une
matière, un enseignant, une année ou un élève d'un autre établissement.

| Table | Contrainte | Définition |
|---|---|---|
| teacher_assignments | `teacher_assignments_class_tenant_fk` | `(school_id, class_id) → classes (school_id, id)` |
| teacher_assignments | `teacher_assignments_subject_tenant_fk` | `(school_id, subject_id) → subjects (school_id, id)` |
| teacher_assignments | `teacher_assignments_teacher_tenant_fk` | `(school_id, teacher_id) → teachers (school_id, id)` |
| teacher_assignments | `teacher_assignments_academic_year_tenant_fk` | `(school_id, academic_year_id) → academic_years (school_id, id)` |
| enrollments | `enrollments_class_tenant_fk` | `(school_id, class_id) → classes (school_id, id)`. MATCH SIMPLE : `class_id` NULL reste accepté |
| enrollments | `enrollments_student_tenant_fk` | `(school_id, student_id) → students (school_id, id)` |
| enrollments | `enrollments_academic_year_tenant_fk` | `(school_id, academic_year_id) → academic_years (school_id, id)` |

Les FK sont en ON UPDATE/DELETE NO ACTION, non différables. Le dépôt applique déjà ce motif ailleurs
(`student_access_cards`, `student_card_batches`, `school_entry_events` → `students (school_id, id)` ;
`subjects.parent_subject_id`).

### Clés parentes

| Clé | Statut |
|---|---|
| `uq_classes_school_id_id` | Créée par ce lot, en CONCURRENTLY |
| `uq_teachers_school_id_id` | Créée par ce lot, en CONCURRENTLY |
| `uq_academic_years_school_id_id` | Créée par ce lot, en CONCURRENTLY |
| `uq_subjects_school_id_id` | Déjà posée au démarrage. Seulement vérifiée, jamais modifiée |
| `students_school_id_id_uidx` | Déjà posée au démarrage. Seulement vérifiée, jamais modifiée |

## 2. Fichiers (backend/db/migrations, manuels, jamais chargés à l'exécution)

| Fichier | Transaction | Rôle |
|---|---|---|
| `20261208_tenant_integrity.preflight.sql` | REPEATABLE READ READ ONLY, `row_security=off` | Gate d'application : compte les lignes cross-tenant, orphelines et à clé NULL, donne l'état des noms réservés, puis rend un verdict GO/STOP. Il complète le gate d'environnement LOT 0 (identité, empreinte, rôle lecture seule), il ne le remplace pas. |
| `20261208_tenant_integrity_01_parent_keys.sql` | autocommit (CONCURRENTLY) | Crée les trois clés parentes. Garde avant création, marquage après. |
| `20261208_tenant_integrity_01_parent_keys.rollback.sql` | une transaction | Ne retire que les index marqués, ou ceux laissés INVALID par une construction CONCURRENTLY interrompue. Refusé tant qu'une FK en dépend. |
| `20261208_tenant_integrity_02_teacher_assignments.sql` | une transaction | ADD des 4 FK en NOT VALID, puis COMMENT (marqueur). |
| `20261208_tenant_integrity_02_teacher_assignments.validate.sql` | autocommit, un VALIDATE par transaction | Relit l'existant. |
| `20261208_tenant_integrity_02_teacher_assignments.rollback.sql` | une transaction | Ne retire que les FK marquées. |
| `20261208_tenant_integrity_03_enrollments{,.validate,.rollback}.sql` | idem | Même procédure pour les 3 FK enrollments. |
| `20261208_tenant_integrity.verify.sql` | lecture du catalogue | Readiness : état par objet, puis `READY` par périmètre. |

Le marqueur de provenance est `COMMENT … IS 'somafrik:security-tenant-01:l1-migration'`. La valeur
`somafrik:security-tenant-01:schema` est réservée aux installations neuves (LOT 2/3) : la readiness
l'accepte, le rollback de migration ne la supprime jamais.

Règles de propriété :

- **Homonyme incompatible** (autre type, autre définition, autre commentaire, index non marqué) :
  refus explicite, sans effet partiel. L'objet n'est **jamais supprimé ni réattribué**.
- **Idempotence** : un objet exact et marqué est conservé. La relance de toute la chaîne laisse le
  catalogue identique (test 05).
- **Marquage** : seuls les index créés par l'exécution courante sont marqués. L'état initial est
  conservé dans une table temporaire de session.

## 3. Procédure opérateur (après GO CTO uniquement, jamais automatique)

1. **Gate d'environnement LOT 0** (#1211) : identité, empreinte, rôle lecture seule. Verdict GO
   exigé.
2. `20261208_tenant_integrity.preflight.sql` : verdict GO exigé. Un STOP (code psql 3) arrête tout :
   aucune correction, rapport au CTO.
3. `…_01_parent_keys.sql` (sans `--single-transaction`).
4. `…_02_teacher_assignments.sql` (`--single-transaction`), puis `…_02_….validate.sql` (sans).
5. `…_03_enrollments.sql` (`--single-transaction`), puis `…_03_….validate.sql` (sans).
6. `20261208_tenant_integrity.verify.sql` : on attend `READY|teacher_assignments|…|t` et
   `READY|enrollments|…|t`.

Rollback : 03, puis 02, puis 01. L'ordre est imposé par les dépendances : le rollback 01 est refusé
(`TENANT_INTEGRITY_ROLLBACK_DEPENDENT`) tant qu'une FK existe.

## 4. Verrous (mesurés par le test 10, sur PostgreSQL réel)

| Étape | Verrous | Effet |
|---|---|---|
| CREATE UNIQUE INDEX CONCURRENTLY | ShareUpdateExclusiveLock sur le parent | Écritures permises. L'étape attend la fin des transactions d'écriture en cours. |
| ADD FK … NOT VALID | ShareRowExclusiveLock sur l'enfant **et** sur chaque parent, jusqu'au COMMIT | Lectures libres, écritures bloquées. Transaction courte, sans relecture des données. |
| VALIDATE CONSTRAINT | ShareUpdateExclusiveLock sur l'enfant, RowShareLock sur le parent | Écritures concurrentes acceptées, vérifié par le test. |
| DROP INDEX / DROP CONSTRAINT (rollback) | AccessExclusiveLock | Transaction unique, bornée. |

`lock_timeout = 5s` partout. Le test 09 vérifie qu'un dépassement produit un échec propre 55P03 :

- pour ADD NOT VALID : transaction annulée, aucune FK partielle ;
- pour CONCURRENTLY : un index INVALID peut rester. Il est signalé au passage suivant
  (`TENANT_INTEGRITY_INVALID_LEFTOVER`) et par le préflight, puis retiré par le rollback 01. La relance
  réussit ensuite.

Le test 10 se synchronise sur un verrou réellement acquis, vérifié dans `pg_locks`, sans attente
temporelle.

**Écart préexistant** (test 07) :

- le préflight rend STOP ;
- si l'on passe outre, VALIDATE échoue en 23503 ;
- la FK reste NOT VALID mais contrôle déjà toute écriture nouvelle ;
- aucune donnée n'est modifiée (empreinte md5 identique).

## 5. Readiness, garde de démarrage, bases de test, installations neuves : conception, NON câblé

L'activation est réservée au LOT 2 (teacher_assignments) et au LOT 3 (enrollments), chacun dans une
PR indépendante et sur GO CTO.

- **Environnements existants** : pas d'application au démarrage. La migration est contrôlée (§3)
  avant le déploiement du code qui suppose les FK.
- **Garde de readiness/démarrage** (LOT 2/3) : au démarrage, lecture de la requête de
  `verify.sql`. Le comportement proposé :
  - `READY=f` : refus de démarrer, ou readiness rouge, selon la décision CTO ;
  - message `TENANT_INTEGRITY_NOT_READY` donnant la liste des objets manquants ;
  - aucune création automatique.
- **Installations neuves et bases de test** (LOT 2/3) : ajout des clés et des FK au schéma de
  démarrage, uniquement sur une base vide, avec le marqueur `…:schema`. Pour une base existante, la
  migration contrôlée reste le seul chemin. Les suites `*.pg.test.js` qui partent d'un schéma neuf
  exercent alors les FK. Les suites à schéma minimal se déclarent explicitement, sur le modèle de
  `reportCardClassScope.support.js`.
- **Démarrage après migration** : compatible. Le test 05 vérifie que `repository.init()` relancé ne
  modifie ni ne duplique aucun objet migré.

## 6. Couverture de test (`backend/db/secTenantIntegrityL1.migration.pg.test.js`)

PostgreSQL 16 réel. Les bases jetables `somafrik_tenant_integrity_l1_it_*` sont créées par le test et
supprimées à la fin (seulement celles-là). Il n'y a aucun mock, et `psql` est obligatoire : c'est le
chemin réel de l'opérateur.

| # | Preuve |
|---|---|
| 01 | Le démarrage réel ne pose aucun objet réservé, la readiness n'est pas prête, le préflight est GO, et une écriture cross-tenant est encore acceptée (baseline). |
| 02 | Clés parentes créées en CONCURRENTLY, exactes, valides, marquées. Idempotence. |
| 03 | teacher_assignments : NOT VALID contrôle déjà les écritures. Après VALIDATE, readiness OK. 4 rejets 23503 avec le nom de FK exact. UPDATE enfant et déplacement du parent refusés. Témoin accepté. |
| 04 | enrollments : 3 rejets nommés, class_id NULL accepté. |
| 05 | Relance complète sans changement du catalogue. Démarrage réel compatible. |
| 06 | Rollback : refus tant qu'une dépendance existe, puis retour exact au catalogue du démarrage, données inchangées, rollback idempotent. |
| 07 | Écart préexistant : STOP, 23503 au VALIDATE, FK NOT VALID, aucune correction. |
| 08 | Homonymes (index non marqué, autre définition, CHECK homonyme, FK exacte d'un autre chantier) : refus sans effet partiel, rollback refusé, objet intact, préflight STOP. |
| 09 | lock_timeout sur ADD NOT VALID et sur CONCURRENTLY : 55P03, puis traitement de l'index INVALID. |
| 10 | Verrous effectivement pris et écritures concurrentes pendant VALIDATE. |
| 11 | Un rôle non propriétaire est refusé sans effet partiel. Le préflight reste exécutable en lecture seule. |
| 12 | Base vide : refus explicite, aucun objet créé. |

## 7. Prérequis avant toute application (gates)

1. GO CTO sur #1211 (LOT 0), puis gate d'environnement préprod exécuté au statut GO. L'exécution
   est **bloquée** tant qu'il n'y a ni rôle lecture seule dédié ni exécution supervisée par
   l'opérateur.
2. **Correctif H2 (#1213)** : l'upsert seed `classes ON CONFLICT (class_code)` peut renommer et
   réutiliser la classe d'un autre établissement. Ce correctif est obligatoire avant l'activation.
3. **Lot H4** (année de la classe différente de l'année de l'affectation ou de l'inscription) :
   requis avant de déclarer l'intégrité de la relation de classe. Il est hors périmètre des FK
   tenant.
4. H1 (#1212, code mort), H3 (audit séparé), H5 (audit distinct) et H6 (#1214, démarrage de contrôle
   et démarrage vide) restent des sujets distincts.
5. Interaction connue : `20261103_subject_hierarchy.rollback.sql` supprime
   `uq_subjects_school_id_id`. Si la FK subject existe, ce rollback échouera proprement (2BP01,
   dépendance). Ce comportement est voulu, il ne doit pas être contourné.

## 8. Hors périmètre de ce lot

- Toute modification de `schema.sql`, `postgresRepository.js` ou des chemins d'écriture.
- Toute activation, tout déploiement, tout accès préprod ou prod.
- Toute correction de données.
