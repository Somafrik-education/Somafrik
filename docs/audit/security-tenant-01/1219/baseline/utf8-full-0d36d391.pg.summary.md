## Baseline tests backend — pg

Fichiers de test du mode : 175 (dont 1 sous régime d'exception)

Variables de base retirées de l'environnement des tests : `SOMAFRIK_TEST_PG_URL`.

Cluster de test vérifié (base sentinelle, commentaire, bases toutes de test) — PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1).

Bootstrap Démo des bases jetables approuvé pour ce seul cluster vérifié (`SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER`).

Base source des tests : `postgres` du cluster vérifié ; base NFC `nfc_encoding_test` créée et possédée par cette exécution (`somafrik:test-run:23951_db0f6a1e1ae1`).

| Catégorie | Nombre |
|---|---|
| PASS | 540 |
| FAIL | 0 |
| SKIP | 0 |
| TODO | 0 |
| Échecs attendus vérifiés (manifeste) | 0 / 0 |

Couverture pg : non demandée.

Limite connue : backend/server.js est lancé dans des processus enfants arrêtés par signal ; sa couverture HTTP n'est pas collectée.
