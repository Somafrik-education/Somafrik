# #1219 — Workflows recevant `SOMAFRIK_DEMO_SEED_AUTHORIZED`

Inventaire exact, généré depuis les fichiers YAML de la branche (`git diff origin/develop -- .github`) :
**22 fichiers, 112 lignes ajoutées, 0 ligne supprimée** (révision 4) ; aucun job, aucune étape, aucun test
retiré, désactivé ou rendu non bloquant.

- 21 fichiers : une variable `SOMAFRIK_DEMO_SEED_AUTHORIZED: "true"` (avec un commentaire #1219) au
  niveau du job PostgreSQL, à côté de `NODE_ENV: test`. Dans `backend-test-baseline.yml` et
  `pr-gates.yml`, seul le job PostgreSQL est concerné ; les jobs unitaires ne sont pas modifiés.
- Révision 4 (option 2 CTO) : 18 de ces fichiers reçoivent, après l'installation des dépendances
  du job concerné, l'étape « Approve disposable test cluster for Demo bootstrap (read-only, #1219) »
  (`node backend/scripts/approve-disposable-test-cluster.js >> "$GITHUB_ENV"`). Non concernés :
  `backend-test-baseline.yml` et le job PostgreSQL de `pr-gates.yml` (le runner transmet lui-même
  l'identifiant du cluster vérifié par la base sentinelle), `demo-entry-api.yml` (bootstrap approuvé
  explicitement par l'opérateur CI), `mobile-push-n1.yml` (job en `APP_ENV=preproduction` : l'approbation
  « cluster de test jetable » y est refusée par construction ; le job ne dépend pas du seed Démo,
  `verify-mobile-push-n1` passe sans approbation).
- `demo-entry-api.yml` : nouvelle étape `demo:bootstrap` (autorisation limitée à cette étape) et
  approbations du reset (§4 de `P0-FIX.md`) ; chemins de déclenchement complétés.

Preuve « base de service jetable » : chaque job déclare un service `postgres:16` propre au job ;
toutes les URL visent `localhost` / `127.0.0.1` (ou l'alias `demo-db-ci`, ajouté par le job vers
127.0.0.1) avec des identifiants de test en clair (`postgres:postgres` ou `postgres:${{ github.run_id }}`) ;
aucun job concerné ne lit `secrets.*` ; aucun endpoint réel, aucun secret.

| Workflow | Job | Portée | Service PostgreSQL | Hôte(s) de base | Valeur | `secrets.*` dans le job |
|---|---|---|---|---|---|---|
| `academic-year-tenant.yml` | `academic-year-tenant` | job | postgres=postgres:16 | localhost | true | non |
| `backend-test-baseline.yml` | `pg` | job | postgres=postgres:16 | localhost (`SOMAFRIK_TEST_PG_URL`, base sentinelle `somafrik_disposable_test_cluster`) | true | non |
| `communication-module-audit.yml` | `communication-module-audit` | job | postgres=postgres:16 | localhost | true | non |
| `communications-c1.yml` | `communications-c1` | job | postgres=postgres:16 | localhost | true | non |
| `communications-c2.yml` | `communications-c2` | job | postgres=postgres:16 | localhost | true | non |
| `communications-c3.yml` | `communications-c3` | job | postgres=postgres:16 | localhost | true | non |
| `communications-c4.yml` | `communications-c4` | job | postgres=postgres:16 | localhost | true | non |
| `d-revalidation.yml` | `d-revalidation` | job | postgres=postgres:16 | localhost | true | non |
| `demo-entry-api.yml` | `demo-entry-api` | étape « Bootstrap Demo ownership marker on the virgin disposable database » | postgres=postgres:16 | 127.0.0.1 (`somafrik_demo_ci` ; `demo-db-ci` = alias `/etc/hosts` vers 127.0.0.1) | true | non |
| `enrollment-tenant.yml` | `enrollment-tenant` | job | postgres=postgres:16 | localhost | true | non |
| `finance-f4.yml` | `allocation-balance` | job | postgres=postgres:16 | localhost | true | non |
| `finance-f6.yml` | `finance-f6` | job | postgres=postgres:16 | localhost | true | non |
| `finance-f8.yml` | `finance-f8` | job | postgres=postgres:16 | localhost | true | non |
| `mobile-push-n1.yml` | `mobile-push-n1` | job | postgres=postgres:16 | localhost | true | non |
| `planning-tenant.yml` | `planning-tenant` | job | postgres=postgres:16 | localhost | true | non |
| `platform-announcements.yml` | `platform-announcements` | job | postgres=postgres:16 | localhost | true | non |
| `pr-gates.yml` | `backend_pg` | job | postgres=postgres:16 | localhost (`SOMAFRIK_TEST_PG_URL`, base sentinelle `somafrik_disposable_test_cluster`) | true | non |
| `presence-tenant.yml` | `presence-tenant` | job | postgres=postgres:16 | localhost | true | non |
| `rbac-http-live.yml` | `rbac-http-live` | job | postgres=postgres:16 | localhost | true | non |
| `sync-l1-tenant.yml` | `sync-l1-tenant` | job | postgres=postgres:16 | localhost | true | non |
| `tenant-revalidation.yml` | `tenant-revalidation` | job | postgres=postgres:16 | localhost | true | non |
| `users-tenant.yml` | `users-tenant` | job | postgres=postgres:16 | localhost | true | non |
