# RBAC-PROFILS-01 — Inventaire des profils (LOT A)

Base : `develop@8f17f00` (code produit audité identique à `398290d` et à `5fe0315`). Sources : code, schéma, banc PostgreSQL (`evidence/repro-run.json`, entrée `INV-1`, `INV-2`).

## 1. Modèle de données

| Objet | Rôle | Remarques |
|---|---|---|
| `establishment_roles` | Catalogue global (Superadmin) : `role_code` UNIQUE, `role_name` UNIQUE, `display_label`, `scope` (`school`/`platform`/`country`), `status` (`active`/`archived`), `school_assignable` | **Aucune colonne `school_id`** (`backend/db/establishmentRolesSchema.js:7-24`). `role_code` des rôles créés par API = `normalizeRoleCode(roleName)` : minuscules, sans accents (`establishmentRolesManagement.js:26-33`). |
| `establishment_role_permissions` | Jetons hérités (« Élèves:READ », « Gérer utilisateurs »…) par rôle catalogue | Alimentée à la création ; **non lue par le moteur** dès qu'au moins un grant existe (RC-05). |
| `establishment_role_delegation_permissions` | Jetons délégables | **Jamais lue lors d'une attribution** (RC-08). |
| `role_module_permissions` | Matrice CRUD par `role_key` × module × portée (`global`/`country`/`school`) | Autorité live (`functionalRbacService.js:829-881`). `role_key` stocké en majuscules **sans accents** (clé catalogue). |
| `user_roles` | Attributions `(user_id, school_id, role_key, status, revoked_at)` | `role_key = toRoleKey(role_name)` : majuscules **avec accents** pour un rôle personnalisé (RC-04). |
| `users.role` | Rôle primaire dénormalisé (`syncPrimaryRole`) | Recalculé par ordre de privilège ; sert au contrôle de démarrage `USER_ROLES_MIGRATION_AMBIGUOUS` (RC-06). |
| `sessions` | `role` (libellé), `session_role`, `school_id` | Le refresh relit `user_roles` (SEC-AUTH-05). |

## 2. Catalogue des profils

Légende : **Déclaré** = présent dans une source de configuration ; **Assignable** = accepté par
`POST /api/backoffice/users/:id/roles/grant` ; **Authentifiable** = obtient un JWT ; **Utilisable** = droits
effectifs non vides et navigation exploitable.

### 2.1 Profils natifs plateforme

| roleKey | Libellé | Déclaré | Assignable | Auth Web | Auth Mobile | Utilisable | Preuve |
|---|---|---|---|---|---|---|---|
| `SUPER_ADMIN` | Super Administrateur Somafrik | oui (`canonicalSystemRoles.js:37-44`) | non (jamais, `userRoleLifecycleService.js:276`) | oui | oui (`super_admin`, sans code école) | périmètre plateforme uniquement | SETUP-1, G-7 |
| `COUNTRY_ADMIN` | Admin Pays | oui | Superadmin seulement | oui | oui (`country_admin`) | pays uniquement, aucune donnée scolaire | G-8, G-9 |
| `SCHOOL_ADMIN` | Admin School | oui | Superadmin / Admin Pays | oui | oui (`school_admin`) | oui | SETUP-2/3 |

### 2.2 Profils natifs établissement

| roleKey | Libellé | Assignable | Auth Web | Auth Mobile (slug) | Droits effectifs | Preuve |
|---|---|---|---|---|---|---|
| `PROVISEUR` | Proviseur | oui | **oui** | **oui** (`principal`) | 75 | B-NAT-*-PROVISEUR |
| `PRINCIPAL` | Directeur | oui | **oui** | **oui** (`principal`, partagé avec Proviseur) | 80 | B-NAT-*-PRINCIPAL |
| `PREFET_ETUDES` | Préfet des études | oui | **oui** | **oui** (`prefet`) | 76 | B-NAT-*-PREFET_ETUDES, C-PREFET-* |
| `SECRETARY` | Secrétaire | oui | **oui** | **oui** (`secretary`) | 39 | B-NAT-*-SECRETARY |
| `ACCOUNTANT` | Comptable | oui | **oui** | **oui** (`accountant`) ; JWT `role="accountant"` (RC-13) | 7 | B-NAT-*-ACCOUNTANT |
| `SUPERVISOR` | Surveillant | **oui** | **NON — 403** | **NON — identify 403 / login 401** | 6 (moteur) | B-NAT-*-SUPERVISOR, C-SURVEILLANT-* |
| `TEACHER` | Enseignant | oui | **oui** | **oui** (`teacher`) | 28 | B-NAT-*-TEACHER |
| `PARENT` | Parent | non (Comptes utilisateurs) | non testé | non testé (`parent_student`) | — | NON TESTÉ |
| `STUDENT` | Élève / Étudiant | non (verrou `studentRoleLock`) | non testé | non testé (`student`) | — | NON TESTÉ |

### 2.3 Alias et libellés historiques (non canoniques)

`Super Administrateur OKAFRIK` → `SUPER_ADMIN` ; `Sécretaire` (faute historique, `establishmentRoles.js:5`) ;
`Proviseur / Directeur` → `PRINCIPAL` ; `Élève`, `Étudiant`, `Élève / Etudiant` → `STUDENT` ;
`DIRECTEUR` → `PRINCIPAL`, `SURVEILLANT` → `SUPERVISOR` (`userRoleLifecycle.js:77-94`).
Côté Mobile, `DIRECTEUR_ADJOINT` → `ADJOINT` (`Mobile/src/lib/canonicalRoleIdentity.ts:133`) : **clé inconnue du
backend** (RC-11).

### 2.4 Profils personnalisés (créés par API sur le banc)

| Nom saisi | `role_code` catalogue | Clé catalogue exposée | `user_roles.role_key` après attribution | Libellé de session | Auth Web | Auth Mobile | Droits effectifs | Preuve |
|---|---|---|---|---|---|---|---|---|
| Directeur adjoint | `directeur_adjoint` | `DIRECTEUR_ADJOINT` | `DIRECTEUR_ADJOINT` | `DIRECTEUR_ADJOINT` | **403** | **403 / 401** | 3 (après PATCH matrice) | C-1, C-3, C-DIRADJ-* |
| Superviseur | `superviseur` | `SUPERVISEUR` | `SUPERVISEUR` | `SUPERVISEUR` | **403** | **403 / 401** | **0** (permissions de création ignorées) | C-2, C-SUPERVISEUR-* |
| Conseiller pédagogique | `conseiller_pedagogique` | `CONSEILLER_PEDAGOGIQUE` | **`CONSEILLER_PÉDAGOGIQUE`** | `CONSEILLER_PÉDAGOGIQUE` | **403** | **403 / 401** | **0** (clé ≠ grants) | C-ACC-*, C-CONSPED-* |

« Superviseur » n'existe dans **aucune** source du dépôt : c'est nécessairement un profil personnalisé en
production (hypothèse non vérifiable dans ce PR0 : aucun accès aux bases réelles ; tout inventaire en lecture seule
relève d'un mandat distinct, cf. #1218). « Directeur adjoint » n'est
pas un rôle système : il n'existe que comme rôle démo (`backend/data.js:1205`) et comme entrée de listes statiques
Web/Mobile/backend.

### 2.5 Profils archivés, désactivés, orphelins

| Cas | Comportement observé | Preuve |
|---|---|---|
| Rôle personnalisé archivé encore attribué | `user_roles` reste `active`, grants restent `active`, moteur conserve les droits | C-ARCH-2 |
| Même cas, redémarrage | `repository.init()` échoue `USER_ROLES_MIGRATION_AMBIGUOUS` (`users.role = DIRECTEUR_ADJOINT` sans catalogue actif) | C-BOOT-1 |
| Rôle retiré (dernier rôle) | `roleKeys: []`, session conservée mais 403 partout ; refresh → « Sans affectation » | C-REVOKE-1..4, suite SEC-AUTH-05 |
| Utilisateur désactivé | 401 + refresh 401 | suite SEC-AUTH-05 (AUTH5-04) |
| Grants orphelins (clé sans catalogue) | Restent actifs : `role_module_permissions` n'a pas de FK vers `establishment_roles` | INV-2 (`DIRECTEUR_ADJOINT` après archivage) |
| Clé `user_roles` sans catalogue ni grant | Rôle conservé par `applyEstablishmentCatalogFailClosed` (catalogue `undefined` ⇒ conservé), droits vides | `functionalRbacService.js:251-258` |

## 3. Listes statiques empêchant l'intégration de nouveaux profils

| # | Fichier:ligne | Liste | Effet sur un profil hors liste | Bloquant |
|---|---|---|---|---|
| L1 | `backend/lib/establishmentRoles.js:3-24` | `ESTABLISHMENT_BACKOFFICE_ROLES`, `WEB_PLATFORM_DEMO_ROLES`, `canAccessWebPlatformRole` | Connexion Web 403 (RC-01) ; `assertBackOfficeWriter`, `contactProvisionRules`, `contactRegistrySync`, `backOfficeWritableEntities` | **P0** |
| L2 | `backend/services/authService.js:24-37` | `managedMobileRoles` | identify 403 / login 401 (RC-02) | **P0** |
| L3 | `backend/lib/clientsManagement.js:37-57` | `ROLE_TO_DB` / `ROLE_FROM_DB` | `toRoleLabel(clé inconnue) = clé` : libellé de session technique (RC-03) | **P0** |
| L4 | `backend/lib/userRoleLifecycle.js:60-94` | `ROLE_PRIVILEGE_ORDER`, alias | Rôle personnalisé toujours classé dernier ; `SUPERVISOR` avant `TEACHER` (multirôle RC-01) | P1 |
| L5 | `backend/db/userRolesSchema.js:33-44` | `KNOWN_ROLE_KEYS_SQL`, `KNOWN_ROLE_LABELS_SQL` | Contrôle de démarrage dépendant du catalogue actif (RC-06) | **P0** |
| L6 | `backend/server.js:7684-7695` | `roleLabelFromMobileRole` | `accountant`/`supervisor` non traduits (RC-13) | P2 |
| L7 | `backend/services/backOfficeAccessService.js:403-541` | `getMenus`, `getDashboard` | Menu `["Dashboard"]`, tableau « Administrateur École » par défaut (RC-17) | P2 |
| L8 | `backend/lib/mvpAccess.js:10-23` | `canAccessMvpRoutes` | `/api/mvp/*` 403 | P2 |
| L9 | `backend/services/rbacService.js:8-17` | `roleAliases` (repli `permissionsFor`) | Aucun repli pour profil inconnu (fail-closed, sain) | — |
| L10 | `backend/lib/canonicalSystemRoles.js:24-62` | `REQUIRED_*_SYSTEM_ROLES` | Seed/réconciliation ; n'empêche pas les personnalisés | — |
| L11 | `web/src/lib/format.ts:222-243` | `isInternalSchoolRole` | Navigation école masquée (`schoolOnly`), vue `establishment` refusée (RC-10) | P1 |
| L12 | `web/src/lib/format.ts:253-263` | `getEstablishmentChartProfile` | Profil de graphique `default` | P2 |
| L13 | `web/src/lib/permissions.ts:32-48` | `CONTACT_MANAGER_ROLES` | Accès CRM **accordé par libellé**, hors matrice (côté UI) | P2 |
| L14 | `web/src/lib/orgHierarchy.ts:36-39, 56-61` | `normalizePlatformRole`, `PLATFORM_BACKOFFICE_ROLES` | Rôle vide ⇒ Super Admin côté UI (RC-15) | P2 |
| L15 | `web/src/lib/internalRoleDefaults.ts` | Défauts par libellé | Utilisés seulement sans matrice canonique | P2 |
| L16 | `Mobile/src/lib/canonicalRoleIdentity.ts:32-140` | `ROLE_KEY_LABELS`, `SESSION_ALIAS_TO_ROLE_KEY`, `ROLE_PRIVILEGE_ORDER` | Clé `ADJOINT` divergente ; ordre différent du backend (RC-11) | P1 |
| L17 | `Mobile/src/lib/roleHomeConfig.ts:207-237` | `BY_ROLE`, `HOME_KEY_BY_ROLE_KEY` | `SUPERVISOR` et personnalisés → coque `unknown` | P1 |
| L18 | `Mobile/src/navigation/roleTabCatalog.ts:59-70` | `getRoleTabCatalog` | Repli `secretaryTabs` filtré par permissions (sain, mais arbitraire) | P2 |
| L19 | `packages/auth/src` (test `packages/auth/test/roles.test.js:5-20`) | `CANONICAL_ROLES` (10) | V2 inactive en production ; exclut Surveillant et personnalisés (RC-18) | P2 |

## 4. Contamination de la carte de repli

`backend/data.js:1204-1230` ajoute 14 rôles démo (dont « Directeur adjoint ») et « Rôle métier démo 27…50 » à
`rolePermissions`, exposés par `rolePermissionsForLiveRbac()` et fusionnés dans `loadLegacyRolePermissionMaps()`
(`functionalRbacService.js:187-215`). Aujourd'hui la recherche par libellé `toRoleLabel(clé)` ne retrouve pas ces
entrées pour un rôle personnalisé (clé ≠ libellé), donc **aucune fuite observée** ; mais toute correction qui
résoudrait le libellé d'un rôle personnalisé (RC-03) ferait hériter « Directeur adjoint » des jetons démo
(« Voir tableau de bord », « Consulter rapports », « Créer demande », « Voir historique »). **Test bloquant** dans
C1 (cf. `IMPLEMENTATION-PLAN.md` §3).
