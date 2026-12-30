# SECURITY-TENANT-01 / H4 — intégrité multi-tenant `classes` → `academic_years`

**Statut : correctif préparé, Draft / HOLD.** Rien n'est appliqué au démarrage ni par un déploiement. L'application est subordonnée à une décision CTO explicite.

## 1. Constat (audit LOT 0, #1211, C07)

`classes.academic_year_id` référence `academic_years(id)` par une FK simple. Rien n'empêche donc une classe de l'établissement A de pointer vers l'année scolaire de l'établissement B.

Le chemin applicatif est déjà borné :
- `classesRepository` crée une classe via `resolveAcademicYearById(executor, school.id, …)`, une lecture filtrée par `school_id` ;
- la mise à jour d'une classe ne modifie jamais `academic_year_id`.

H4 apporte la **garantie PostgreSQL** pour tout autre chemin : scripts, seeds et SQL manuel.

## 2. Correctif

La contrainte ajoutée est la suivante :

```
classes_academic_year_tenant_fk:
  FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id)
  MATCH SIMPLE, ON UPDATE/DELETE NO ACTION, non différable
```

- La FK simple existante `classes_academic_year_id_fkey` est **conservée**.
- Toute écriture qui associe une classe à l'année d'un autre établissement échoue en `23503` (INSERT, UPDATE de `academic_year_id` ou de `school_id`).
- La suppression d'une année encore référencée est refusée. Aucune cascade.

## 3. Fichiers (`backend/db/migrations/`)

Tous les fichiers ont le préfixe `20261210_tenant_integrity_h4_classes_academic_year`.

| Suffixe | Mode | Rôle |
|---|---|---|
| `.preflight.sql` | lecture seule (`REPEATABLE READ READ ONLY`, `ROLLBACK`) | Compte les écarts `cross_tenant`, `orphan` et `null_school`, puis vérifie la clé parente, le nom réservé et `session_replication_role`. Verdict STOP ou GO, sans jamais afficher d'identifiant. |
| `.sql` | `--single-transaction` | `ADD CONSTRAINT … NOT VALID` et `COMMENT` (marqueur) dans la même transaction. |
| `.validate.sql` | autocommit | `VALIDATE CONSTRAINT`, puis postcheck. |
| `.verify.sql` | lecture seule | Readiness ; avec `-v gate=1`, sortie non nulle si l'état n'est pas prêt. |
| `.rollback.sql` | `--single-transaction` | Supprime **uniquement** la FK marquée `somafrik:security-tenant-01:h4-migration`. |

Ces fichiers reprennent les conventions des fichiers LOT 1 (#1215) :
- mêmes helpers ;
- garde d'identité `expected_db` et `expected_fingerprint` (`identify`, puis empreinte confirmée) ;
- `search_path` figé ;
- verrou consultatif `(735011, 1208)` partagé, qui sérialise les opérateurs H4 et LOT 1 ;
- connexion par variables `PG*`, sans aucune URL en argument.

## 4. Prérequis et ordre

1. La clé parente `uq_academic_years_school_id_id` doit être créée par LOT 1 `20261208_tenant_integrity_01_parent_keys.sql` (#1215). Si elle est absente ou non conforme, l'exécution s'arrête sur `TENANT_INTEGRITY_PREREQUISITES_MISSING` et rien n'est créé.
2. Le préflight H4 doit rendre GO. Un écart `cross_tenant` > 0 donne STOP. Les écarts ne sont **jamais corrigés automatiquement** : leur traitement relève d'une décision CTO.
3. Appliquer `.sql`, puis `.validate.sql`, puis `.verify.sql -v gate=1`.

Interaction avec LOT 1 : tant que la FK H4 existe, le rollback LOT 1 de la clé parente refuse de supprimer l'index (`ROLLBACK_DEPENDENT`). Il faut d'abord exécuter le rollback H4.

## 5. Verrous

| Étape | Verrous |
|---|---|
| ADD FK NOT VALID | `ShareRowExclusiveLock` sur `classes` et `academic_years` jusqu'au COMMIT : lectures permises, écritures bloquées. `lock_timeout` de 5 s : échec propre `55P03`, rien de créé. |
| VALIDATE | `ShareUpdateExclusiveLock` sur `classes` (lectures et écritures permises) et `RowShareLock` sur `academic_years`. |
| Rollback | `AccessExclusiveLock` bref ; `lock_timeout` de 5 s. |

## 6. Commandes opérateur (préprod uniquement, après GO CTO)

```bash
export PGSERVICE=<service préprod>   # ~/.pg_service.conf + ~/.pgpass, jamais d'URL en argument
psql -X -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=identify -f backend/db/migrations/20261210_tenant_integrity_h4_classes_academic_year.preflight.sql
# confirmer l'empreinte affichée par un canal indépendant, puis :
psql -X -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=<empreinte> -f backend/db/migrations/20261210_tenant_integrity_h4_classes_academic_year.preflight.sql
```

L'application (`.sql` puis `.validate.sql`) n'est **pas** autorisée à ce stade.

## 7. Tests PostgreSQL réels — `backend/db/secTenantClassYearH4.migration.pg.test.js`

| # | Couvre |
|---|---|
| 01 | Fichiers : aucune référence au démarrage ou au déploiement, en-têtes opérateur, aucune écriture de données, aucun `CASCADE`, verrou consultatif |
| 02 | Démarrage réel sans FK ; l'écart H4 est encore accepté (preuve du risque) ; préflight STOP sans clé parente, puis GO |
| 03 | Prérequis manquant refusé ; FK NOT VALID marquée ; INSERT et UPDATE (`academic_year_id`, `school_id`) inter-établissements rejetés en `23503` avec le nom de la FK ; DELETE d'une année référencée refusé |
| 04 | VALIDATE, readiness et gate, idempotence, démarrage réel compatible avec la FK, rollback par provenance (clé parente conservée) |
| 05 | Écart préexistant : préflight STOP ; VALIDATE échoue, la FK reste NOT VALID et les données sont inchangées |
| 06 | Objet homonyme (CHECK, ou FK exacte non marquée) : application et rollback refusés, objet intact |
| 07 | Mauvaise base, mode `identify`, empreinte erronée, opérateur concurrent, `lock_timeout` : refus propres, aucun objet partiel |
| 08 | Triggers RI en mode REPLICA ou `session_replication_role=replica` : état non prêt |

Les bases utilisées sont jetables (`somafrik_tenant_h4_it_*`) et supprimées à la fin. Le test exige une instance de test locale.
