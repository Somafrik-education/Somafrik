## Baseline tests backend — pg

Fichiers de test du mode : 175 (dont 1 sous régime d'exception)

Variables de base retirées de l'environnement des tests : `SOMAFRIK_TEST_PG_URL`.

Cluster de test vérifié (base sentinelle, commentaire, bases toutes de test) — PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1).

Base source des tests : `postgres` du cluster vérifié ; base NFC `nfc_encoding_test` créée et possédée par cette exécution (`somafrik:test-run:8975_3f21b073e1c6`).

| Catégorie | Nombre |
|---|---|
| PASS | 502 |
| FAIL | 23 |
| SKIP | 0 |
| TODO | 0 |
| Échecs attendus vérifiés (manifeste) | 0 / 0 |

Couverture pg : non demandée.

Limite connue : backend/server.js est lancé dans des processus enfants arrêtés par signal ; sa couverture HTTP n'est pas collectée.

### FAIL (niveau fichier ou test racine)

- `backend/lib/communicationsC2.http.pg.test.js` — backend/lib/communicationsC2.http.pg.test.js : test failed
- `backend/lib/communicationsC3.http.pg.test.js` — backend/lib/communicationsC3.http.pg.test.js : test failed
- `backend/lib/communicationsC4.http.pg.test.js` — backend/lib/communicationsC4.http.pg.test.js : test failed
- `backend/lib/platformAnnouncements.http.pg.test.js` — backend/lib/platformAnnouncements.http.pg.test.js : test failed
- `backend/lib/rollCallRoles.http.pg.test.js` — backend/lib/rollCallRoles.http.pg.test.js : test failed
- `backend/lib/schoolLoginCode.pg.test.js` — backend/lib/schoolLoginCode.pg.test.js : test failed
- `backend/lib/secRbacRevoke01.pg.test.js` — migration légitime : un compte hérité sans user_roles reçoit ses rôles au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — rôle secondaire hérité révoqué via l'API : jamais recréé au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — rôle primaire hérité révoqué via l'API : jamais recréé au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — révocation enregistrée sans resynchroniser users.role : jamais recréée au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — compte créé via l'API : révocation du dernier rôle puis boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — nouvel octroi explicite après révocation : actif, unique, conservé au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — isolation tenant : une révocation dans l'école A ne touche ni un autre compte ni l'école B : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/secRbacRevoke01.pg.test.js` — rôle plateforme (sans établissement) révoqué : jamais recréé au boot : USER_ROLES_MIGRATION_AMBIGUOUS: rôles utilisateurs non déterministes. Conversion refusée.
- `backend/lib/studentAccessCards.attendance.pg.test.js` — backend/lib/studentAccessCards.attendance.pg.test.js : test failed
- `backend/lib/studentAccessCards.finance.pg.test.js` — backend/lib/studentAccessCards.finance.pg.test.js : test failed
- `backend/lib/studentAccessCards.scan.http.pg.test.js` — backend/lib/studentAccessCards.scan.http.pg.test.js : test failed
- `backend/lib/studentAdministrativeNotes.http.pg.test.js` — backend/lib/studentAdministrativeNotes.http.pg.test.js : test failed
- `backend/lib/studentCardEntry.http.pg.test.js` — backend/lib/studentCardEntry.http.pg.test.js : test failed
- `backend/lib/studentCardPhoto.http.pg.test.js` — backend/lib/studentCardPhoto.http.pg.test.js : test failed
- `backend/lib/studentCardVerification.http.pg.test.js` — backend/lib/studentCardVerification.http.pg.test.js : test failed
- `backend/lib/userRolesMigration.pg.test.js` — backend/lib/userRolesMigration.pg.test.js : test failed
- `backend/lib/usersTenant.http.pg.test.js` — backend/lib/usersTenant.http.pg.test.js : test failed
