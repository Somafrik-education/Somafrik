# RBAC-PROFILS-01 — S1-BIS — Audit des chemins de prise de contrôle de compte (LOT A)

Base auditée : `develop` @ `5a40110fd4694a432b7c6124f35f289daa222ee5` (contient S1, #1239 → `483c749`).
Principe : pouvoir administrer un compte ne signifie pas pouvoir prendre le contrôle de ce compte.

Identifiants de connexion (`services/authService.userMatchesIdentifier`) : `identifier`, `phone`,
`publicId`, `email`. Il n'existe aucun parcours de récupération en libre-service (pas de « mot de
passe oublié ») : la seule récupération est la réinitialisation par un tiers.

## Inventaire

| # | Chemin | Permission de route | Périmètre (avant S1-BIS) | Contrôles existants (avant) | Risque (avant) | S1-BIS |
|---|---|---|---|---|---|---|
| 1 | `POST /api/users/:id/reset-password` (`server.js`) | `Utilisateurs:UPDATE` / `Gérer utilisateurs` / privilèges plateforme ; permissions relues en base | tenant (`assertUsersTargetAccess`), validation en attente (409) | corps validé (`validateAccountSecret`), tx : hash + `must_change_password`, révocation des sessions, purge des verrous de connexion, notification | **Critique** : aucun contrôle des droits de la cible — Directeur → Proviseur, Admin School → Préfet / Proviseur, cible multirôle, plateforme → Admin School multirôle | **Protégé** (`resetPassword`) |
| 2 | `PATCH /api/backoffice/users/:userId` → `clientsService.updateUser` | `Utilisateurs:UPDATE` | tenant ; `assertWritableUserTarget` sur le **rôle principal hérité** seulement | allowlist de champs, délégation S1 pour la réactivation | **Élevé** : email / téléphone (identifiants) d'un compte plus privilégié modifiables | **Protégé** (`updateLoginIdentity`) quand email ou téléphone change ; données civiles inchangées |
| 3 | `PATCH /api/teachers/:teacherCode` → `teacherLifecycleRepository.update` (PG et mémoire) | `Enseignants:UPDATE` | établissement de l'enseignant | verrous module, unicité des identifiants | **Élevé** : modifie email / téléphone du compte lié, même multirôle (Enseignant + Proviseur) | **Protégé** (`updateTeacherLoginIdentity`) quand email ou téléphone change |
| 4 | `POST /api/auth/change-password` | session propre | soi-même | mot de passe actuel, révocation des autres sessions (SEC-AUTH-03) | aucun (propre compte) | **Conservé** |
| 5 | `POST /api/backoffice/login`, `POST /api/login`, verrous de connexion | — | — | lockout, hash fail-closed (P0-02) | hors prise de contrôle tierce | inchangé |
| 6 | Réactivation (`PATCH users` statut → actif) | `Utilisateurs:UPDATE` | tenant | délégation S1 (`reactivate`) | couvert par S1 | inchangé |
| 7 | Attribution / retrait / création / réaffectation de rôles | routes S1 | tenant | délégation S1 | couvert par S1 | inchangé |
| 8 | `ensurePgUserForBackOfficeTeacher` (matérialisation héritée : `upsertEvaluationFromLegacy`, `syncPedagogyStaffDomainFromBackOffice`, `materializeBackOfficeAssignment`) | interne | — | `COALESCE` email / téléphone depuis l'état back-office persisté | **Résiduel** : plus d'entrée client (écriture `PUT state` retirée) ; ré-écrit des valeurs historiques | documenté, hors périmètre de code |
| 9 | `executePrivacyErasure` | soi-même uniquement | soi-même | — | aucun | inchangé |
| 10 | Archivage élève, contacts, `touchUserLastLogin`, seed (hashs absents seulement), `superadminBootstrap` (démarrage) | — | — | — | aucun effet d'accès tiers | inchangé |

Équivalents clients : Web (`web/src/lib/userAccounts.ts` → reset-password, PATCH users) et Mobile
(`Mobile/src/services/api.ts` : `/users/:id/reset-password`, `/backoffice/users/:id`, `/auth/change-password` ;
inventaire `mobileMutationInventory.ts`) appellent les mêmes routes : la protection serveur les couvre.
Aucun contournement client n'existe (aucune écriture d'identifiant hors de ces routes).

## Reproduction (avant correctif)

Banc `backend/lib/rbacProfilsAccountProtection.http.pg.test.js`, HTTP réel, PostgreSQL local jetable.
Sur la base `5a40110` : **48 écarts** (voir `evidence/RED-base-5a40110.txt`), dont :

- B01 Directeur → reset du Proviseur : 200 ; B02 / B03 email / téléphone : 200 ;
- B04 cible Enseignant + Proviseur : 200 (reset et module Enseignants) ;
- B05 Admin School → reset Préfet, Proviseur, Enseignant : 200 ;
- B08 – B11 concurrence : opération acceptée malgré suspension, droit retiré, rôle supérieur ou surcharge (B09, B11 : aucune attente de verrou) ;
- B15 Superadmin / Admin Pays → Admin School multirôle : 200 ;
- B18 aucun refus journalisé.
