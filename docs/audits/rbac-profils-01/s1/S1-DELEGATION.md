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
| Autorité de l'acteur relue sous verrou (révision 4) | Dans la transaction, **avant toute décision et toute écriture** (provisionnement compris) : compte de l'acteur verrouillé (`FOR UPDATE`) puis relu — statut **actif** exigé (`ACTOR_INACTIVE`) ; Admin Pays : pays relu en base, égal à celui de la session et à celui de l'établissement visé (`ACTOR_SCOPE_CHANGED`) ; l'acteur doit **encore détenir le droit d'effectuer l'opération** (clé de route HTTP de l'opération, même règle `canAccess` que la porte HTTP, appliquée aux rôles et à la matrice relus sous verrou : `ACTOR_NOT_AUTHORIZED`) |
| Périmètre de la cible relu sous verrou (révision 4) | Attribution, retrait, réactivation, réaffectation : contrôle de tenant rejoué sur la ligne **verrouillée** de la cible (une réaffectation concurrente donne `TENANT_MISMATCH`, sans écriture) |
| Portées restreintes (révision 4, LOT C) | Une portée restreinte (classes affectées, famille, soi) **ne couvre rien**, même une portée de même catégorie : l'égalité des catégories ne prouve pas l'inclusion des périmètres réels (classes de l'acteur ⊇ classes de la cible), qu'aucune donnée de S1 ne permet de démontrer. Refus `EXCEEDS_ACTOR` (fail-closed), sans anticiper S2 |
| Fail-closed | Refus si : établissement cible non résolu (ou résolu sur un autre identifiant), acteur sans rôle dans l'établissement, rôle cible absent / archivé / ambigu (saisie désignant plusieurs entrées ou une autre entrée), primitive transactionnelle absente |

Motifs (`details.reason`) : `EXCEEDS_ACTOR` (avec `details.excess[]`), `ACTOR_NOT_IN_TARGET_SCHOOL`, `ACTOR_UNRESOLVED`,
`ACTOR_INACTIVE`, `ACTOR_NOT_AUTHORIZED`, `ACTOR_SCOPE_CHANGED` (révision 4), `TARGET_UNRESOLVED`, `TARGET_SCHOOL_UNRESOLVED`,
`RESOLUTION_UNAVAILABLE`.

Droit d'opération exigé (`OPERATION_ROUTE_KEYS`) : attribution, retrait, réactivation, réaffectation → clé de route de
`POST /backoffice/users/:id/roles/grant` (`Utilisateurs:UPDATE`, …) ; provisionnement → clé de `POST /backoffice/users/provision`
(`Utilisateurs:CREATE`, …). Le catalogue (lecture) n'en exige aucun. Conséquence documentée : la création d'un enseignant
depuis un compte (`create-teacher`) attribue TEACHER, donc exige aussi le droit d'attribution ; tous les rôles natifs qui ont
`Utilisateurs:CREATE` ont aussi `Utilisateurs:UPDATE` (mesuré) — aucun changement de comportement pour eux.

Révision 5 : `create-teacher` exige **les deux** droits — création (clé de route `POST /api/backoffice/users/create-teacher`,
`Utilisateurs:CREATE`) **et** attribution (`Utilisateurs:UPDATE`) —, revalidés **ensemble**, dans la même transaction, après
acquisition des verrous (option serveur `alsoRequire: ["createTeacher"]`, jamais lue dans la requête ; chaque droit doit être
détenu, jamais l'un ou l'autre). Une surcharge d'établissement peut en effet retirer CREATE en laissant UPDATE.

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
   (même verrou côté révocation) est sérialisée ; ordre stable, pas d'interblocage. Révision 4 : le compte de l'acteur est
   verrouillé et relu (statut, pays) au début de **chaque** décision, provisionnement compris ; la cible est revalidée sur sa
   ligne verrouillée.
2. `pg_advisory_xact_lock_shared` sur chaque portée RBAC concernée (rôles de l'acteur et rôle cible × global / pays /
   établissement) ; l'écriture de matrice prend le même verrou en **exclusif** (`lockFunctionalRbacScope`).
3. `establishment_roles … FOR SHARE` : archivage ou modification concurrente du catalogue sérialisé.
4. Lecture des rôles et des droits effectifs **après** ces verrous, puis comparaison, puis écriture, puis COMMIT.

Preuves : S1-13a (rôle de l'acteur retiré pendant l'attente → 403, aucune attribution) ; S1-13b (matrice élargie pendant l'attente
→ 403). Sur la base, les deux attributions étaient accordées (RED).

Révision 4 (S1-17, HTTP réel sur PostgreSQL jetable) : chaque scénario tient une transaction concurrente, **constate que la
requête attend son verrou** (`pg_stat_activity`), modifie l'état, valide, puis vérifie le refus, le motif, l'audit conservé et
l'absence d'écriture :

| Scénario | Résultat attendu (HEAD) | Sur `b3b981f` (révision 3) |
|---|---|---|
| S1-17a retrait de `Utilisateurs:UPDATE` à l'Admin School (surcharge écrite sous le verrou exclusif de matrice) pendant une attribution | 403 `ACTOR_NOT_AUTHORIZED`, cible inchangée ; droit rétabli → même attribution 200 | 200 (attribution accordée) |
| S1-17b suspension de l'Admin School pendant une attribution | 403 `ACTOR_INACTIVE`, aucune écriture | 200 |
| S1-17c retrait du rôle `COUNTRY_ADMIN` pendant un provisionnement | 403 `ACTOR_NOT_IN_TARGET_SCHOOL`, aucun compte créé | 201 (compte créé) |
| S1-17d suspension de l'Admin Pays pendant un provisionnement | 403 `ACTOR_INACTIVE`, aucun compte créé | 201 |
| S1-17e pays de l'Admin Pays modifié (CD → BI) pendant un provisionnement en CD | 403 `ACTOR_SCOPE_CHANGED`, aucun compte créé | 201 |
| S1-17f cible réaffectée à un autre établissement pendant une attribution | 403 `TENANT_MISMATCH`, aucun rôle | 403 `PRIVILEGE_ESCALATION` (refus, motif non exact) |
| S1-17g (LOT C) enseignant doté par surcharge de la gestion des utilisateurs attribue TEACHER | 403 `EXCEEDS_ACTOR`, excédent en portée « classes affectées », aucune écriture | 200 |

Relevé rouge : `evidence/red-r4-on-b3b981f.txt` (31 écarts, tous dans S1-17).

Révision 5 (S1-18, même protocole) :

| Scénario | Résultat attendu (HEAD) | Sur `c6f6bfb` (révision 4) |
|---|---|---|
| S1-18 création d'enseignant par l'Admin School ; retrait concurrent de `Utilisateurs:CREATE` (UPDATE conservé, vérifié) | 403 `ACTOR_NOT_AUTHORIZED` ; `users`, `user_roles`, `teachers` inchangés ; refus journalisé avec son motif, conservé après rollback ; droit rétabli → 201 avec rôle TEACHER | 201 (compte, rôle et profil enseignant persistés) |

Relevé rouge : `evidence/red-r5-on-c6f6bfb.txt` (8 écarts, tous dans S1-18).

**Défaut mis au jour par S1-18 et corrigé (révision 5).** Dans `create-teacher`, l'attribution s'exécute dans la transaction
englobante, qui tient le verrou `FOR UPDATE` du compte de l'acteur. Le journal de refus, écrit sur une connexion distincte
**avant** le rollback de cette transaction, attendait ce verrou (contrôle de clé étrangère `audit_logs.user_id`) pendant que la
transaction attendait le journal : interblocage applicatif, invisible pour PostgreSQL ; la requête restait bloquée jusqu'au délai
HTTP. Tout refus D4 d'une création d'enseignant était concerné (révision 4 incluse). Correctif : dans ce chemin, le refus est
journalisé **après** le rollback de la transaction englobante (verrous libérés), toujours sur une connexion distincte ; les autres
chemins (transaction propre) sont inchangés.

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
| S1-17 (révision 4) | Acteur verrouillé et revalidé (droit d'opération, suspension, rôle, pays), cible revalidée, portées restreintes fail-closed (§5) |
| S1-18 (révision 5) | Création d'enseignant : CREATE et UPDATE revalidés ensemble sous verrou ; retrait concurrent de CREATE refusé sans écriture, refus journalisé après rollback (§5) |
| G-13 / G-13b, FAM-1..4, S1-16, AUDIT | Secrétaire, rôles famille, Superadmin / Admin Pays, journal sans secret |

RED (base `4ede7f6`, mode relevé, banc de la révision 5) : `evidence/red-base-4ede7f6.txt` — 180 écarts (138 avant S1-17, 33 dans S1-17, 9 dans S1-18).
RED révision 4 (`b3b981f`, mode relevé) : `evidence/red-r4-on-b3b981f.txt` — 31 écarts.
RED révision 5 (`c6f6bfb`, mode relevé) : `evidence/red-r5-on-c6f6bfb.txt` — 8 écarts. GREEN au HEAD : `evidence/green-head.txt` (22 groupes).

Tests unitaires : `delegationGuard.test.js` (portées restreintes fail-closed, droit d'opération par clé de route). Les fixtures
mémoire inscrivent un compte **actif** minimal pour chaque acteur (jamais un compte existant modifié) ; seule assertion de
fixture ajustée : le pays `CD` de l'Admin Pays des fixtures, égal à celui de sa session.

## 7. Risques résiduels

1. **Réinitialisation de mot de passe** (`POST /api/users/:id/reset-password`) et modification d'identité d'un compte de rang
   supérieur dans le même établissement : prise de contrôle possible d'un compte plus privilégié sans attribution. **Risque P0
   reconnu par le CTO**, hors D4 (pas d'attribution de rôle) : traité par une PR distincte « S1-BIS — Protection des comptes
   privilégiés » sous mandat séparé, **non ouverte** dans S1.
2. **Acteur à rôle personnalisé** : sa portée n'est pas garantie (S2) ; il ne couvre aucun jeton, donc ne délègue rien (fail-closed).
   Sans effet pratique tant que la connexion des rôles personnalisés est fermée (#1200, A1/A2).
3. **Surcharges existantes** : une surcharge pays / établissement qui retire un droit à SCHOOL_ADMIN restreint ses délégations
   (refus documentés, sans dérogation).
4. **Valeurs par défaut Web** (`web/src/lib/internalRoleDefaults.ts`) : non alignées sur les cinq droits ; utilisées seulement sans
   source canonique ; le serveur fait autorité.
5. **Catalogue mémoire** : l'archivage concurrent n'est sérialisé qu'en PostgreSQL (`FOR SHARE`) ; le mode mémoire est mono-processus.
6. **Rôles famille** (PARENT, STUDENT) hors D4 par arbitrage : gouvernés par leurs contrôles métier.
7. **Portées restreintes** (révision 4) : un acteur dont le seul rôle couvrant est TEACHER ne peut déléguer aucun jeton de portée
   « classes affectées ». Aucun rôle natif concerné aujourd'hui (TEACHER n'a pas de droit de gestion des utilisateurs) ; une
   délégation entre portées restreintes exigera la preuve d'inclusion des périmètres (S2).
8. **Mode démo mémoire** : le compte acteur est relu dans les comptes amorcés (même source que la connexion) ; sans compte, refus.

## 8. Preuves d'exécution (HEAD final, révision 5)

Environnement local identique à la CI (`NODE_ENV=test`, `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`, `JWT_SECRET` de CI), cluster
PostgreSQL 16 jetable **neuf**, boucle locale uniquement. Code mesuré : `4820dc3` (révision 5 fusionnée avec les deux commits
poussés sur la branche par un autre auteur après `c6f6bfb` : revalidation de `school_assignable` sous verrou de catalogue,
scénario S1-17h). Les commits suivants ne touchent que la documentation et les preuves.

| Contrôle | Résultat |
|---|---|
| Banc S1 (HTTP réel, PostgreSQL jetable) | 22 groupes OK (`evidence/green-head.txt`) ; base `4ede7f6` : 180 écarts ; `b3b981f` : 31 écarts (S1-17) ; `c6f6bfb` : 8 écarts (S1-18) |
| Baseline unit | 3046 PASS, 0 FAIL, 4 SKIP (les 4 préexistants sur la base) |
| Baseline PostgreSQL complète | 647 PASS, 0 FAIL, 0 SKIP (banc S1 inclus : 22 groupes OK) |
| Scripts `verify-*` (7) | OK, scripts inchangés |
| CI GitHub au SHA `4820dc3` | verte : Required et les 3 shards PostgreSQL en succès |
