# Rejeu local des 30 étapes Risk-targeted (hors audit), environnements identiques

Mêmes variables que le YAML, mêmes lockfiles (md5 identiques), `npm ci` réel des deux côtés, `cross-spawn` 7.1.2, PostgreSQL 16 local jetable, base `somafrik` recréée avant chaque chaîne, aucun serveur résiduel au démarrage.

| Étape | develop 0b270c7f | HEAD 64acc0cc |
|---|---|---|
| PostgreSQL and bootstrap | OK | OK |
| ADMIN-01 PostgreSQL PG-01–08 | OK | OK |
| Auth and RBAC | OK | OK |
| Classes | OK | OK |
| Students and attendance | OK | OK |
| Teachers | OK | OK |
| Finance | OK | OK |
| Pedagogy | OK | OK |
| Report card LOT 0 contracts | OK | OK |
| Report card LOT 1 profiles | OK | OK |
| Report card LOT 2 schema | OK | OK |
| Report card LOT 3 engine | OK | OK |
| Report card LOT 4 snapshot publication | OK | OK |
| Report card LOT 5 PDF and printable QR | OK | OK |
| Report card LOT 6 configuration workflow | OK | OK |
| Report card LOT 7 web and public verify | OK | OK |
| Report card LOT 8 mobile bulletins | OK | OK |
| Report card LOT 9 history corrections versions | OK | OK |
| Report card LOT 10 Burundi A/B qualification | OK | OK |
| Report card LOT 11 source artifact mapping | OK | OK |
| Report card S1 E2E Playwright | ÉCHEC (1) | ÉCHEC (1) |
| Planning | ÉCHEC (1) | ÉCHEC (1) |
| Users | OK | OK |
| Platform and school settings | OK | OK |
| School setup status LOT 0 | OK | OK |
| School setup resilience LOT 3 | OK | OK |
| School setup optional completeness LOT 4 | ÉCHEC (1) | ÉCHEC (1) |
| Web tests | OK | OK |
| Mobile safety | OK | OK |
| Canonical sync | OK | OK |

Total : develop 27/30, HEAD 27/30.

Échecs identiques des deux côtés, environnementaux : téléchargement Chrome Playwright bloqué par le réseau du conteneur (Report card S1 E2E, Planning) ; expressions `${{ github.* }}` non résolubles hors Actions (School setup LOT 4). **Ce rejeu ne vaut pas gate CI** : la gate Risk-targeted réelle est celle de GitHub Actions.
