# Baseline PostgreSQL — preuves SECURITY-TENANT-01 / #1219 (PR #1222)

Toutes les exécutions ont eu lieu sur des clusters PostgreSQL 16.15 **locaux et
jetables** (conteneur de session), sans accès Render, préproduction ou
production, sans donnée réelle. Les journaux sont anonymisés : chemins
remplacés par `<repo>`, `<scratch>`, `<tmp>`, identifiants de connexion
remplacés par `<user>:<masqué>`. Aucun secret n'y figure.

Commande (depuis la racine du dépôt) :

```bash
NODE_ENV=test SOMAFRIK_DEMO_SEED_AUTHORIZED=true \
SOMAFRIK_TEST_PG_URL=postgres://<user>:<masqué>@127.0.0.1:<port>/somafrik_disposable_test_cluster \
SOMAFRIK_TEST_BASELINE_OUT=<scratch>/baseline \
node scripts/backend-test-baseline.js pg
```

(`DATABASE_URL`, `PGHOST`, `PGUSER`, `PGPASSWORD` non définis ; `JWT_SECRET`
de test CI.)

## Fichiers

| Fichier | Contenu | Résultat |
|---|---|---|
| `sqlascii-ef7b6bc7.pg.summary.md` / `.log.txt` | baseline complète, cluster **SQL_ASCII**, HEAD ef7b6bc7 | 502 PASS / 23 FAIL / 0 SKIP (16 fichiers) |
| `sqlascii-h2-fb3bad8a-temoin.pg.summary.md` | témoin : mêmes fichiers en échec, sur H2 #1216 (fb3bad8a) sans le correctif P0, même cluster SQL_ASCII | mêmes échecs → environnementaux, pas introduits par #1222 |
| `utf8-rerun-encoding-1.pg.log.txt`, `utf8-rerun-encoding-2.pg.log.txt` | rejouage des fichiers en échec sur un cluster **UTF8** | verts |
| `utf8-full-13dc5506.pg.summary.md` / `.log.txt` | baseline **complète** sur cluster UTF8, code révision 3 (13dc5506) | **539 PASS / 0 FAIL / 0 SKIP** (175 fichiers) |
| `p0-suite-13dc5506.pg.log.txt` | suite `backend/db/secTenant1219P0.pg.test.js` seule | 28 PASS / 0 FAIL / 0 SKIP (25 tests, 28 avec sous-tests) |

## Lecture

- Les 23 échecs SQL_ASCII (communications C2–C4, annonces, appel, cartes
  élèves, notes administratives, `schoolLoginCode`, `secRbacRevoke01`,
  `userRolesMigration`, `usersTenant`) dépendent de l'encodage du cluster
  (comparaisons/normalisation NFC de texte non-ASCII). Le témoin H2 sans
  correctif reproduit les mêmes échecs ; sur un cluster UTF8 (encodage de la
  CI), ces fichiers passent, puis la baseline complète est verte.
- Le commit 34cfa799 ne modifie que le test P0 (filtrage de la ligne
  `SET transaction_timeout` émise par `pg_dump` 17 et refusée par un serveur
  16, vu en CI shard 3/3) et la documentation ; le code est celui de
  13dc5506.

## Dettes séparées, hors périmètre #1222

- Double boot sur une même base : `CANONICAL_SCHOOL_COURSE_AMBIGUOUS`
  (dette préexistante, non masquée, non corrigée ici).
- #1221 : `STUDENT_CANONICAL_IDENTIFIER_REQUIRED` — non traité, non modifié.

Aucun test n'a été désactivé, ignoré ou mis en échec attendu pour obtenir ces
résultats (manifeste d'échecs attendus : 0 / 0).
