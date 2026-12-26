# RBAC-PROFILS-01 — S1 — Délégation contrôlée (arbitrage CTO D4)

> Statut : DRAFT / HOLD / NO MERGE. Base : `develop@4ede7f602e521b518ad98c5111e7f068a1c7b7d8` (fusion PR0 #1234).
> Hors périmètre : S2, S3, C1, A1, A2, L1/L2, N, chantier Pédagogie, PR #1200.

## 1. Règle

Un acteur ne peut **attribuer, retirer, réactiver, provisionner ou réaffecter** un rôle que si :

```
droits effectifs (rôle cible, établissement cible) ⊆ droits effectifs (rôles actifs de l'acteur, même établissement)
```

Sinon : **HTTP 403 `PRIVILEGE_ESCALATION`**, aucune écriture (transaction annulée), refus journalisé hors transaction.

| Exigence D4 | Mise en œuvre (`backend/lib/delegationGuard.js`) |
|---|---|
| Moteur canonique, pas de moteur parallèle | `resolveEffectivePermissionsForPrincipal` (précédence établissement > pays > global, héritage, `ALL/COUNTRY_PRIVILEGES`), évalué **rôle par rôle** dans la transaction de l'écriture |
| Module × action × capacités | Comparaison jeton par jeton `Module:ACTION` (et capacités spécifiques, ex. appel NFC/QR) ; jamais un décompte |
| Périmètre | Portée métier par **clé** de rôle (D5 réutilisée, non refondue) : TEACHER = classes affectées, PARENT = famille, STUDENT = soi, autres rôles natifs = établissement. Rôle personnalisé : établissement côté cible (majorant), **non garanti** côté acteur (ne couvre rien). Un jeton n'est couvert que par un rôle acteur de portée couvrante |
| Jamais les libellés | Identité = clé canonique du catalogue (`role_code`, ou nom canonique pour un rôle personnalisé, comme `assertGrantableRole`) |
| Jamais le client ni le JWT seul | Rôles de l'acteur relus dans `user_roles` actifs de l'établissement cible ; aucun repli sur les claims (un compte sans rôle en base est refusé) |
| Fail-closed | Refus si : établissement cible non résolu (ou résolu sur un autre identifiant), acteur sans rôle dans l'établissement, rôle cible absent / archivé / ambigu (saisie désignant plusieurs entrées ou une autre entrée), primitive transactionnelle absente |

Motifs (`details.reason`) : `EXCEEDS_ACTOR` (avec `details.excess[]`), `ACTOR_NOT_IN_TARGET_SCHOOL`, `ACTOR_UNRESOLVED`,
`TARGET_UNRESOLVED`, `TARGET_SCHOOL_UNRESOLVED`, `RESOLUTION_UNAVAILABLE`.

## 2. Exceptions — explicites, bornées, testées

| Exception | Bornes | Preuve |
|---|---|---|
| Superadmin → `COUNTRY_ADMIN`, `SCHOOL_ADMIN` | Rôle `SUPER_ADMIN` **relu en base** (jamais le libellé de session) ; aucun autre rôle | S1-16 |
| Admin Pays → `SCHOOL_ADMIN` | `COUNTRY_ADMIN` relu en base ; pays et validation Superadmin inchangés | S1-07, S1-16 |
| **Autorité administrative de délégation** SCHOOL_ADMIN (arbitrages CTO, révisions 2 et 3) | Acteur : `SCHOOL_ADMIN` actif **dans l'établissement cible**. Cibles : `PROVISEUR`, `PRINCIPAL` → `Affectations:DELETE`, `Bulletins:DELETE`, `Notes:CREATE` ; `PREFET_ETUDES` → les mêmes + `Enseignants:DELETE` ; `TEACHER` → `Notes:CREATE`. Clé native exacte (code catalogue), jamais un rôle personnalisé. Aucun autre jeton excusé. **Aucun droit d'exécution** : l'Admin School ne peut toujours ni supprimer affectations, enseignants ou bulletins, ni créer d'évaluations | S1-15X (attributions, 403 d'exécution dont `POST /evaluations`, audit `delegation.delegatedByAuthority`, 8 contournements refusés) |

L'autorité de délégation est **distincte des permissions d'exécution** : elle n'apparaît ni dans la matrice, ni dans
`/auth/effective-permissions`, ni dans les jetons. Les règles canoniques de pédagogie (`pedagogyGovernanceService` : pas de
suppression d'enseignants ni d'affectations) et de bulletins (`reportCardRbacCanonical` : C+R+U) et leurs scripts de vérification
sont **inchangés**.

## 3. Alignement de la matrice SCHOOL_ADMIN (arbitrage CTO)

Mesure sur `develop` : SCHOOL_ADMIN ne couvrait **aucun** rôle de personnel. `schoolAdminDelegationAlignment.js` ajoute au niveau
**global** uniquement cinq jetons sans conflit canonique ni test existant : `Notes:DELETE`, `Présences:CREATE`, `Présences:DELETE`,
`Abonnements:READ`, `Impayés:READ`.

`Notes:CREATE`, initialement retenu (révision 2), a été **retiré** (révision 3) : il ouvrait à l'Admin School la création
d'évaluations (`POST /api/evaluations` → 201), contraire au contrat existant (`monoT1.notesPresences` : « admin établissement
(pas de permission de création) : 403 » ; référence `MONO-T1-RBAC-MATRIX`, seule cellule modifiée). Conflit détecté par la CI,
remonté au CTO, résolu par l'extension bornée de l'autorité de délégation ci-dessus. Aucun test existant modifié.

- Union de drapeaux, jamais de retrait, sur les seules lignes encore détenues par l'amorçage (`updatedBy` vide, `bootstrap*`) :
  un retrait ultérieur par le Superadmin rend la ligne humaine et n'est jamais annulé au redémarrage. Aucune table ni marqueur
  ajouté (la base reste « vierge » pour le seed démo #1219).
- Surcharges pays / établissement existantes inchangées (prioritaires ; D4 s'applique avec elles).
- Après alignement : excédent de chaque rôle natif sur SCHOOL_ADMIN = exactement les jetons de l'autorité ci-dessus (mesuré).

## 4. LOT A — Inventaire des chemins d'attribution (avant / après)

| # | Point d'entrée | Service | Avant S1 | Après S1 |
|---|---|---|---|---|
| 1 | `POST /api/backoffice/users/:id/roles/grant` | `grantRole` | `assertGrantableRole` (catalogue, rôles plateforme/famille), tenant, auto-attribution — **aucune comparaison de droits** (S-01, G-10/D-5) | + D4 dans la transaction, avant l'écriture ; verrous acteur+cible |
| 2 | `POST /api/backoffice/users/:id/roles/revoke` | `revokeRole` | Seuls les rôles plateforme exigeaient le Superadmin : un Directeur retirait un Proviseur | + D4 : retrait limité aux rôles dans l'autorité de l'acteur |
| 3 | `POST /api/backoffice/users` | `createUser` | `role/roles/secondaryRoles/permissions` refusés (400 `ROLE_NOT_ALLOWED_ON_CREATE`) ; compte sans rôle | Inchangé (déjà sans rôle) ; la chaîne création → attribution passe par #1 |
| 4 | `POST /api/backoffice/users/provision` | `provisionUser` | Superadmin / Admin Pays, sur le **libellé** de session | + exception plateforme **vérifiée en base** dans la transaction |
| 5 | `POST /api/backoffice/users/create-teacher` | `createTeacherIdentityFromUsers` → `grantRole` | Contrôlé par #1, sans D4 | D4 via #1, création + attribution atomiques (rollback total) |
| 6 | `PATCH /api/backoffice/users/:id` | `updateUser` | Rôles et permissions refusés ; **réactivation** d'un compte suspendu de rang supérieur possible | + D4 sur chaque rôle (hors famille) lors du passage à `active` |
| 7 | `POST /api/backoffice/users/:id/reassign-school` | `reassignUserSchool` | Superadmin / Admin Pays, cible SCHOOL_ADMIN | + D4 (exception plateforme vérifiée en base) dans l'établissement d'arrivée |
| 8 | `GET /api/backoffice/users/assignable-roles` | `listAssignableRolesForPrincipal` | Catalogue établissement, sans filtre de droits | Filtré par D4 (lecture seule) ; l'écriture reste seule décisive |
| 9 | `GET /api/establishment-roles/assignable` (Web, Mobile) | route | Catalogue complet | Filtré par D4 |
| 10 | Matrice : `PUT role-permissions`, `PATCH/GET rbac/permissions`, `POST rbac/permissions/reset`, surcharges pays/établissement | `functionalRbacService` | `assertSuperAdmin` | Inchangé (Superadmin seul) ; D4 lit la matrice effective sous verrou partagé de portée (S1-09, S1-13b) |
| 11 | Catalogue : `rbac/roles` et `establishment-roles` POST/PATCH/archive, libellés | `establishmentRolesService` | `assertSuperAdmin` | Inchangé ; rôle archivé ou ambigu refusé par D4 (S1-08) |
| 12 | `POST /api/backoffice/contacts/:id/provision-account` (PARENT) | `provisionContactAccount` | `Contacts:CREATE` (SCHOOL_ADMIN seul) | **Hors D4** (arbitrage CTO : rôles famille liés à l'objet métier), restrictions testées (FAM-3) |
| 13 | `POST /api/parents/link` (PARENT) | `parentLinking.ensureParentRole` | `Relations:CREATE` | **Hors D4**, testé (FAM-4) |
| 14 | Inscription élève (STUDENT) | `classStudentsRepository` | Métier | **Hors D4** ; PARENT / STUDENT jamais attribuables (FAM-1/2) |
| 15 | Amorçages (`userRolesSchema`, `demoCanonicalRoleRepair`, backfill mémoire) | boot / démo | Hors HTTP | Hors D4 (aucun acteur) ; backfill mémoire aligné sur PostgreSQL pour les rôles plateforme |

Chemins qui contournaient `assertGrantableRole` : #4 (insertion directe, contrôlée seulement par le libellé de session), #6
(réactivation), #7 (déplacement des rôles), #12–#14 (rôles famille). Aucun batch d'attribution n'existe.

## 5. LOT D — Atomicité et concurrence

Dans la transaction de l'écriture, avant celle-ci :

1. `SELECT … FROM users WHERE id = ANY(acteur, cible) ORDER BY id FOR UPDATE` : une révocation concurrente du rôle de l'acteur
   (même verrou côté révocation) est sérialisée ; ordre stable, pas d'interblocage.
2. `pg_advisory_xact_lock_shared` sur chaque portée RBAC concernée (rôles de l'acteur et rôle cible × global / pays /
   établissement) ; l'écriture de matrice prend le même verrou en **exclusif** (`lockFunctionalRbacScope`).
3. `establishment_roles … FOR SHARE` : archivage ou modification concurrente du catalogue sérialisé.
4. Lecture des rôles et des droits effectifs **après** ces verrous, puis comparaison, puis écriture, puis COMMIT.

Preuves : S1-13a (rôle de l'acteur retiré pendant l'attente → 403, aucune attribution) ; S1-13b (matrice élargie pendant l'attente
→ 403). Sur la base, les deux attributions étaient accordées (RED).

Refus : `delegation_refused` écrit sur une **connexion distincte** (`recordAuditDetached`), donc conservé malgré le ROLLBACK ;
contenu : opération, motif, clé du rôle, jetons excédentaires, acteur, cible, horodatage — aucun jeton ni secret (vérifié).
Chaque refus du banc vérifie l'empreinte de `users`, `user_roles`, `role_module_permissions`, `establishment_roles`,
`academic_years`, `teachers` avant / après.

## 6. Tests

`backend/lib/rbacProfilsSecurity.http.pg.test.js` (HTTP réel, PostgreSQL jetable, protections PR0 : URL de maintenance loopback,
identifiant système déclaré, base fixture à nonce unique refusée si existante, marqueur, suppression de cette seule base sans FORCE ;
aucun SKIP). Inclus d'office par `ci-pg-select` (`SECURITY_CORE`).

| Groupe | Contenu |
|---|---|
| D-3, D-4, V-1, V-2 | Droits propres inchangés |
| S1-01, G-10, G-11, D-5..D-8 | Directeur → PROVISEUR / PREFET / SECRETARY / ACCOUNTANT : 403, excédent nommé, Secrétaire inchangée, année académique non modifiable |
| S1-02 | Création avec rôle 400 ; provisionnement 403 ; création puis attribution 403, compte sans rôle |
| S1-03 | PATCH rôles/permissions refusé ; réactivation d'un Proviseur suspendu 403 ; réaffectation 403 |
| S1-04 | TEACHER, SUPERVISOR, création d'enseignant : succès |
| S1-05 | Auto-attribution et auto-retrait : `AUTO_GRANT_FORBIDDEN` |
| S1-06 / S1-07 | Inter-établissements, inter-pays : `TENANT_MISMATCH` / 403 |
| S1-08 | Inconnu (400 `ROLE_UNKNOWN`), ambigu (403 `TARGET_UNRESOLVED`), archivé |
| S1-09 | Matrice réservée au Superadmin ; rôle cible élargi par la matrice → délégation refusée au Directeur, acceptée à l'Admin School |
| S1-10 | Surcharges établissement et pays retirant un droit à l'acteur |
| S1-11 | Rôles personnalisés couverts / excédentaires |
| S1-12 | Retrait au-delà de l'autorité refusé ; aucune écriture, audit conservé |
| S1-13 | Concurrence (rôle de l'acteur, matrice) |
| S1-14 | Catalogues (Web et Mobile) = écriture |
| S1-15, S1-15X | Admin School : tous les rôles natifs ; autorité de délégation bornée, sans exécution, contournements |
| G-13 / G-13b, FAM-1..4, S1-16, AUDIT | Secrétaire, rôles famille, Superadmin / Admin Pays, journal sans secret |

RED (base `4ede7f6`, mode relevé) : `evidence/red-base-4ede7f6.txt` — 138 écarts. GREEN au HEAD : `evidence/green-head.txt`.

## 7. Risques résiduels

1. **Réinitialisation de mot de passe** (`POST /api/users/:id/reset-password`) et modification d'identité d'un compte de rang
   supérieur dans le même établissement : prise de contrôle possible d'un compte plus privilégié sans attribution. Hors D4
   (pas d'attribution de rôle) ; à traiter dans un lot dédié.
2. **Acteur à rôle personnalisé** : sa portée n'est pas garantie (S2) ; il ne couvre aucun jeton, donc ne délègue rien (fail-closed).
   Sans effet pratique tant que la connexion des rôles personnalisés est fermée (#1200, A1/A2).
3. **Surcharges existantes** : une surcharge pays / établissement qui retire un droit à SCHOOL_ADMIN restreint ses délégations
   (refus documentés, sans dérogation).
4. **Valeurs par défaut Web** (`web/src/lib/internalRoleDefaults.ts`) : non alignées sur les cinq droits ; utilisées seulement sans
   source canonique ; le serveur fait autorité.
5. **Catalogue mémoire** : l'archivage concurrent n'est sérialisé qu'en PostgreSQL (`FOR SHARE`) ; le mode mémoire est mono-processus.
6. **Rôles famille** (PARENT, STUDENT) hors D4 par arbitrage : gouvernés par leurs contrôles métier.

## 8. Preuves d'exécution (HEAD final)

Environnement local identique à la CI (`NODE_ENV=test`, `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`), cluster PostgreSQL 16 jetable
neuf, boucle locale uniquement :

| Contrôle | Résultat |
|---|---|
| Baseline unit | 3039 PASS, 0 FAIL, 4 SKIP (les 4 préexistants sur la base) |
| Baseline PostgreSQL complète | 643 PASS, 0 FAIL, 0 SKIP (banc S1 inclus : 20 groupes OK) |
| Scripts `verify-*` (7) | OK, scripts inchangés |
| CI GitHub au même SHA | verte (shards PostgreSQL 288 + 335 + 20 PASS, 0 FAIL) |

