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

## Révision 2 — constats du diff CTO

| Constat | Chemin | Défaut (HEAD `e806ffc`) | Correctif |
|---|---|---|---|
| **P0-01** | garde de contrôle de compte, toutes opérations | Une cible sans rôle actif était traitée comme « sans droit » : un compte **historique** (jamais migré dans `user_roles`, droits portés par `users.role`, SEC-AUTH-05 « legacy ») pouvait être réinitialisé par tout détenteur d'`Utilisateurs:UPDATE` — Directeur ou Admin School → Proviseur historique. Rôle de connexion non canonique : idem. | Distinction SEC-AUTH-05 sous verrou : historique présent ⇒ « révoqué », aucun droit ; absence d'historique établie ⇒ rôle de connexion évalué intégralement ; incertitude ou rôle inconnu ⇒ refus. |
| **P0-02** | `clientsService.updateUser` (`PATCH /api/backoffice/users/:userId`) | Hors réactivation, la cible était lue **sans verrou** ; toutes les colonnes (email, téléphone, statut, nom) étaient réécrites depuis cette lecture : une mise à jour civile concurrente écrasait un changement d'email / téléphone et **réactivait** un compte suspendu entre-temps. | Acteur et cible verrouillés (ordre stable) avant toute lecture ; décision et écriture depuis la ligne verrouillée ; périmètre, rôle hérité et validation rejoués sous verrou ; primitive de verrou absente ⇒ 503. |

Quand un compte historique existe-t-il en PostgreSQL ? Le démarrage rétro-remplit `user_roles` à partir de
`users.role` (`db/userRolesSchema.js`), sauf : rôle de connexion non canonique, compte lié à un élève
actif, rôle explicitement révoqué ; et tout compte écrit après le démarrage reste sans historique jusqu'au
démarrage suivant. Le banc crée donc ses comptes historiques serveur démarré (B19).

## Reproduction (avant correctif)

Banc `backend/lib/rbacProfilsAccountProtection.http.pg.test.js`, HTTP réel, PostgreSQL local jetable.
Sur la base `5a40110` : **48 écarts** (voir `evidence/RED-base-5a40110.txt`), dont :

- B01 Directeur → reset du Proviseur : 200 ; B02 / B03 email / téléphone : 200 ;
- B04 cible Enseignant + Proviseur : 200 (reset et module Enseignants) ;
- B05 Admin School → reset Préfet, Proviseur, Enseignant : 200 ;
- B08 – B11 concurrence : opération acceptée malgré suspension, droit retiré, rôle supérieur ou surcharge (B09, B11 : aucune attente de verrou) ;
- B15 Superadmin / Admin Pays → Admin School multirôle : 200 ;
- B18 aucun refus journalisé.
- Révision 2 (B19 – B23) : sur `5a40110` **65 écarts** au total ; sur le HEAD précédent `d9ef626`
  (= `e806ffc` + `develop`) **17 écarts** — `evidence/RED-rev2-previous-head-d9ef626.txt` :
  B19 Proviseur historique réinitialisé (Directeur, Admin School) et email modifié : 200 ;
  B19c rôle de connexion inconnu : 200 ; B21 / B22 email / téléphone concurrents écrasés ;
  B23 compte suspendu réactivé et identifiants écrasés par une mise à jour civile.
