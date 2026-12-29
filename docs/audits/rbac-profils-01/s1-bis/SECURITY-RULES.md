# RBAC-PROFILS-01 — S1-BIS — Règle canonique de contrôle de compte (LOT B, C, D)

Module : `backend/lib/accountControlGuard.js` (réutilise le moteur canonique et les primitives S1 de
`backend/lib/delegationGuard.js` ; aucun moteur parallèle).

## Opérations protégées

| Opération | Route | Déclencheur |
|---|---|---|
| `resetPassword` | `POST /api/users/:id/reset-password` | toujours (compte tiers) |
| `updateLoginIdentity` | `PATCH /api/backoffice/users/:userId` | email ou téléphone réellement modifié |
| `updateTeacherLoginIdentity` | `PATCH /api/teachers/:teacherCode` | email ou téléphone du compte lié réellement modifié |

Conservés : changement de son propre mot de passe (`POST /api/auth/change-password`) ; données civiles
sans effet d'authentification (nom, prénom, genre, naissance, photo, spécialité) ; réactivation et
rôles (S1).

## Règle (dans la transaction de l'écriture, avant toute écriture)

1. Verrouillage de l'acteur et de la cible, ordre stable (`lockUsersForDelegation`, `ORDER BY id FOR UPDATE`).
2. Acteur actif, relu sous verrou (`getDelegationActorState`).
3. Rôles actifs de l'acteur relus en base dans l'établissement de la cible (jamais JWT, client, libellé, hiérarchie numérique).
4. Droit effectif d'exécuter l'opération : clé de route de l'opération (`OPERATION_ROUTE_KEYS`), même règle que la porte HTTP (`canAccess`).
5. Cible dans le périmètre : contrôle tenant rejoué sur la ligne verrouillée, avec tous ses rôles (codes tenant existants conservés).
6. Droits effectifs **complets** de la cible : tous ses rôles actifs (`listActiveUserRoleScopes`) ; rôles portés dans un autre établissement ⇒ refus (`TARGET_ROLES_OUTSIDE_SCHOOL`, inclusion non démontrable avant S2).
7. Pour chaque rôle de la cible : permissions et portées ⊆ capacités d'**exécution** de l'acteur (`evaluateDelegation(..., { executionOnly: true })` : catalogue `FOR SHARE`, portées RBAC verrouillées, surcharges école / pays / globales, portées métier ; seule la portée établissement couvre).
8. Cible sans rôle actif (révision 2, P0-01, SEC-AUTH-05 / `lib/liveRoleState.js`), lu sous le verrou de la cible :
   - historique `user_roles` présent ⇒ rôles réellement révoqués, aucun droit : l'acteur doit seulement détenir le droit d'opération dans l'établissement (`evaluateActorAuthority`) ;
   - absence d'historique établie (`userHasRoleHistory` = `false` exactement) ⇒ compte historique : son rôle de connexion (`users.role`) est évalué comme un rôle actif (règle 7, exception plateforme comprise) ;
   - lecture absente, en échec, réponse non booléenne (`TARGET_ROLE_STATE_UNAVAILABLE`) ou rôle de connexion inconnu (`TARGET_LEGACY_ROLE_UNRESOLVED`) ⇒ refus.
   Son propre compte ne dépend pas de cette lecture.

**Admin School** : l'autorité de délégation S1 (`SCHOOL_ADMIN_DELEGATION_AUTHORITY`) n'est **pas** un
droit d'exécution et n'ouvre aucun contrôle de compte (`executionOnly`).

## Exception plateforme bornée (arbitrage CTO)

- Superadmin → Admin Pays, Admin School ; Admin Pays → Admin School de **son** pays (pays relu en base).
- Uniquement si la cible ne détient **aucun autre rôle** ; sinon `TARGET_MULTIROLE_PLATFORM_EXCEPTION`.
- Superadmin cible : refusé sauf soi-même. Hors exception, un acteur plateforme n'a aucun accès implicite
  aux comptes d'école (garde des données personnelles existante : 403 / 404 inchangés).

## Règle stricte côté établissement (arbitrage CTO) — effets

- Admin School ne réinitialise plus et ne change plus l'identifiant d'un Enseignant (Notes:CREATE), ni d'un Directeur, Proviseur, Préfet.
- Directeur ne réinitialise plus Secrétaire (Abonnements:READ) ni Comptable (Impayés:READ) ; continue pour Enseignant, Surveillant, Parent, Élève.
- Personne dans l'établissement ne réinitialise Proviseur, Directeur, Préfet.
- Préfet : couvre l'Enseignant (identifiant modifiable via le module Enseignants).
- Contrat `verify-teacher-account-creation.js` ajusté (arbitrage CTO) : Admin School → email Enseignant = 403 sans effet ; mise à jour civile 200 ; changement d'email légitime et unicité (409) vérifiés avec le Préfet.

## Transaction (LOT C)

- `PATCH /api/backoffice/users/:userId` (révision 2, P0-02) : acteur et cible verrouillés dans un ordre stable **avant** toute lecture ; email, téléphone, statut et champs civils écrits depuis la ligne verrouillée ; périmètre, rôle hérité et validation en attente rejoués sous verrou. Aucune écriture obsolète, aucune réactivation involontaire.

- Contrôle et écriture dans la même transaction ; acteur et cible verrouillés ; rôles, statuts, permissions et portées relus sous verrou ; catalogue `FOR SHARE` ; verrous consultatifs des portées RBAC (mêmes clés que l'administration RBAC).
- Refus ⇒ exception ⇒ rollback complet (hash, identifiants, sessions, verrous de connexion inchangés).
- Journal `account_control_refused` écrit **après** le rollback, sur une connexion distincte (`recordAuditDetached`) : pas d'interblocage avec le verrou `FOR UPDATE` de l'acteur (même schéma que S1 rév. 5). Aucun secret journalisé (opération, raison, rôle, excès, acteur, horodatage).

## Codes

| Cas | Code |
|---|---|
| Contrôle du compte refusé (droits, acteur inactif ou déchu, cible multirôle plateforme, rôles hors établissement) | `403 ACCOUNT_CONTROL_FORBIDDEN` (`details.reason`, `details.excess`) |
| Tenant (autre école / pays) | codes existants (403 / 404) |
| Permission de route | codes existants (403) |
| Corps invalide (reset sans secret) | 400 existant (vérifié avant le contrôle) |

## Récupération sécurisée (étude, LOT D — non implémentée)

Les comptes que personne ne couvre dans l'établissement (Proviseur, Directeur, Préfet ; Secrétaire et
Comptable pour le Directeur) n'ont plus de réinitialisation interne. Proposition sans nouveau fournisseur :

1. Code de récupération à usage unique généré par un acteur plateforme habilité (exception bornée) ou par
   l'Admin School pour les comptes couverts, remis hors bande en présentiel ; le titulaire choisit
   lui-même son mot de passe (aucun secret connu de l'administrateur).
2. Code haché en base, durée courte, tentatives limitées (`login_lockouts`), révocation de toutes les
   sessions à l'usage, audit sans secret.
3. Pour un compte de direction : double validation (Superadmin ou Admin Pays du pays) — à arbitrer.
Hors S1-BIS ; à autoriser séparément.
