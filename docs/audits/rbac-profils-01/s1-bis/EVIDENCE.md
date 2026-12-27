# RBAC-PROFILS-01 — S1-BIS — Preuves (LOT E, LOT F)

Environnement : PostgreSQL 16 local jetable (clusters dédiés, base marquée
`somafrik:disposable-test-cluster`), serveur `backend/server.js` réel en HTTP. Aucune base Supabase,
aucun déploiement Render, aucune préproduction ni production.

## Banc bloquant — `backend/lib/rbacProfilsAccountProtection.http.pg.test.js`

| ID | Scénario | Attendu | Base `5a40110` (RED) | HEAD (GREEN) |
|---|---|---|---|---|
| B01 | Directeur réinitialise le Proviseur | 403 | **200** | 403 `ACCOUNT_CONTROL_FORBIDDEN` |
| B02 | Directeur change l'email de connexion du Proviseur | 403 | **200** | 403 |
| B03 | Directeur change le téléphone de connexion du Proviseur (+ donnée civile 200) | 403 | **200** | 403 ; civil 200 |
| B04 | Cible Enseignant + Proviseur (reset Directeur ; email via module Enseignants par le Préfet) | 403 | **200 / 200** | 403 / 403 |
| B05 | Admin School (autorité S1) → reset Préfet, Proviseur, Enseignant ; email Préfet | 403 | **200 ×4** | 403 ×4 |
| B06 | Autre établissement | 403 / 404 | 404 | 404 |
| B07 | Autre pays (Admin School BI, Admin Pays BI) | refus | 404 | 404 |
| B08 | Acteur suspendu pendant l'opération | 403 | **200** | 403 `ACCOUNT_CONTROL_FORBIDDEN` |
| B09 | `Utilisateurs:UPDATE` retiré pendant l'opération | 403 | **200** | 403 `ACCOUNT_CONTROL_FORBIDDEN` |
| B10 | Rôle Proviseur attribué à la cible pendant l'opération | 403 | **200** | 403 `ACCOUNT_CONTROL_FORBIDDEN` |
| B11 | Surcharge rendant la cible plus privilégiée | 403 | **200** | 403 `ACCOUNT_CONTROL_FORBIDDEN` |
| B12 | Reset légitime (Admin School → Secrétaire ; Directeur → Enseignant ; Préfet → email Enseignant ; Admin School → téléphone Surveillant) | succès | 200 | 200, connexion avec le nouveau secret |
| B13 | Changement de son propre mot de passe | succès | 200 | 200 |
| B14 | Parent : reset par l'Admin School | succès | 200 | 200 |
| B15 | Plateforme : Superadmin → Admin School, Admin Pays CD → Admin School CD (200) ; Superadmin → Secrétaire, Admin School multirôle (refus) | conforme | **multirôle 200** | 200 / refus |
| B16 | Reset autorisé : anciennes sessions et ancien secret invalidés | PASS | PASS | PASS |
| B17 | Refus : hash, email, téléphone, statut, rôles, sessions, verrous inchangés | PASS | **écarts** | PASS |
| B18 | Refus journalisé après rollback, sans mot de passe ni jeton | PASS | **aucun journal** | PASS |

- RED, base `5a40110` + banc : **48 écarts** — `evidence/RED-base-5a40110.txt`.
- GREEN, HEAD : **10 groupes OK, 0 écart** — `evidence/GREEN-head.txt`.

## Non-régression (LOT F), HEAD

| Suite | Résultat |
|---|---|
| Banc S1 `rbacProfilsSecurity.http.pg.test.js` (22 groupes) | 22 OK — `evidence/S1-bench-on-head.txt` |
| Baseline backend unit (392 fichiers) | 3055 PASS / 0 FAIL / 4 SKIP (SKIP antérieurs, inchangés) |
| Baseline backend PG (186 fichiers, cluster neuf) | 648 PASS / 0 FAIL / 0 SKIP (inclut SECURITY-TENANT-01, SEC-AUTH-03/04/05, SEC-JWT-01, sessions, Parent/Élève, nouveau banc) |
| Test unitaire du garde `accountControlGuard.test.js` | 6 / 6 |
| `delegationGuard.test.js` | 6 / 6 (route de l'opération Enseignants testée à part) |
| `verify-admin-user-creation.js` (PostgreSQL, comme en CI) | OK — Superadmin → reset Admin School 200 conservé |
| `verify-*` comptes / RBAC (mémoire) : teacher-account-creation, rbac-s1-4, rbac-admin-01, users-tenant, clients-management, user-role-lifecycle, auth-sessions, functional-rbac, establishment-roles-management, tenant-revalidation, sanitize-user-responses, login-lockout-management, parent-linking, platform-personal-data-deny | 14 / 14 OK |
| Web (vitest) : AuthContext (logout, refresh, permissions), apiClient.authRefresh, domainLoaders.auth, userAccounts (×3), UsersPage.createTeacherIdentity, TeachersListPage | 10 fichiers, 66 tests OK |
| Mobile : authMobile01.login | OK |

Les autres `verify-*` en échec localement (accès, communications, finance, jwt-header, push, préprod…)
échouent à l'identique sur la base `5a40110` (dépendances d'environnement CI) : aucune régression.

## Contrats modifiés (arbitrage CTO « règle stricte »)

- `verify-teacher-account-creation.js` : Admin School → email Enseignant = 403 `ACCOUNT_CONTROL_FORBIDDEN`
  sans effet ; mise à jour civile 200 ; changement d'email légitime (200) et unicité (409) vérifiés avec le Préfet.
- `teacherLifecycleRepository.pg.test.js` : le dépôt reçoit un contrôle de compte injecté (enregistré et
  vérifié sur le compte lié) ; nouvelle assertion : sans contrôle injecté, changement d'identifiant = 403 (fail-closed).
  Aucune assertion existante assouplie.

## Risques résiduels

1. Matérialisation héritée `ensurePgUserForBackOfficeTeacher` : peut réécrire email / téléphone à partir de
   l'état back-office historique persisté (plus d'entrée client). À retirer avec le legacy back-office.
2. Comptes non couverts dans l'établissement (direction ; Secrétaire / Comptable pour le Directeur ;
   Enseignant pour l'Admin School) : pas de récupération interne tant que le parcours sécurisé
   (étude dans `SECURITY-RULES.md`) n'est pas autorisé — recours : exception plateforme bornée pour l'Admin School seulement.
3. Rôles d'une cible dans un autre établissement : refus systématique (`TARGET_ROLES_OUTSIDE_SCHOOL`) jusqu'à S2.
4. Suspension, archivage et retrait de rôles d'un compte plus privilégié : déni de service possible, hors
   prise de contrôle (S1 couvre les rôles ; le statut seul n'est pas couvert par S1-BIS).
5. Ordre de contrôle : un acteur non autorisé reçoit 403 avant tout contrôle d'unicité (pas d'énumération) ;
   un acteur autorisé obtient 409 sur doublon (inchangé).
