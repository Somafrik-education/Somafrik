# RBAC-PROFILS-01 — Causes racines (LOT B / C)

Chaque cause cite la requête HTTP, le code de réponse observé sur PostgreSQL 16 jetable
(`evidence/repro-run.json`, identifiant entre crochets) et la référence source sur `develop@8f17f00` (code produit audité identique à `398290d` et à `5fe0315` : les numéros de ligne restent valides).

---

## RC-01 — P0 — Connexion Web refusée par une liste statique

**Symptôme**

```
POST /api/backoffice/login {schoolCode, identifier, password}
→ 403 {"message":"Ce compte n'a pas accès à la plateforme"}
```

[B-NAT-WEB-SUPERVISOR] Surveillant natif · [C-SURVEILLANT-WEB] Surveillant attribué par API ·
[C-DIRADJ-WEB] Directeur adjoint · [C-SUPERVISEUR-WEB] Superviseur · [C-CONSPED-WEB] Conseiller pédagogique ·
[B-MULTI-WEB-TEACHER+SUPERVISOR] Enseignant + Surveillant.

Témoins PASS sur le même banc : Proviseur, Directeur, Préfet, Secrétaire, Comptable, Enseignant (200).

**Chaîne causale**

1. `backend/db/postgresRepository.js:6847-6913` (`mapUser`) : `role = displayRoles(roleKeys).role` (libellé du rôle
   de plus haut privilège) et **`accessChannel: "Application"` forcé** (l. 6899).
2. `backend/services/backOfficeAccessService.js:98-102` :
   ```js
   if (!unaffect && !canAccessWebPlatformRole(user.role) && user.accessChannel !== "BackOffice") {
     throw new BusinessError(403, "Ce compte n'a pas accès à la plateforme");
   }
   ```
   La dérogation `accessChannel === "BackOffice"` est donc **inatteignable** pour un compte PostgreSQL.
3. `backend/lib/establishmentRoles.js:3-24` : `canAccessWebPlatformRole` = `ESTABLISHMENT_BACKOFFICE_ROLES`
   (Admin School, Secrétaire, Sécretaire, Préfet, Proviseur, Directeur, **Directeur adjoint**, Comptable) +
   plateforme + `WEB_PLATFORM_DEMO_ROLES` (Enseignant, Parent, Élève). **`Surveillant` absent.**
4. Pour un rôle personnalisé, `user.role` vaut la clé technique (`DIRECTEUR_ADJOINT`, cf. RC-03) : même
   « Directeur adjoint », pourtant listé, ne correspond jamais.
5. Multirôle : `ROLE_PRIVILEGE_ORDER` (`userRoleLifecycle.js:60-73`) place `SUPERVISOR` avant `TEACHER`. Ajouter
   « Surveillant » à un Enseignant fait basculer son rôle primaire sur `Surveillant` ⇒ 403 Web. Inversement
   `ACCOUNTANT + SUPERVISOR` passe (Comptable primaire) [B-MULTI-WEB-ACCOUNTANT+SUPERVISOR].

**Pourquoi « malgré l'attribution des droits »** : l'attribution (`grantRole`) et la matrice
(`role_module_permissions`) sont correctes pour `SUPERVISOR` (moteur : 6 permissions [C-SURVEILLANT-ENGINE]) ; le
refus intervient **avant** toute évaluation RBAC, sur le libellé.

---

## RC-02 — P0 — Connexion Mobile refusée par `managedMobileRoles`

**Symptôme**

```
POST /api/identify {schoolCode, identifier}
→ 403 {"message":"Ce compte utilisateur n'est pas autorisé sur l'application mobile."}
POST /api/login {role:"supervisor"|"adjoint"|"principal"|"school_admin", identifier, pin, schoolCode}
→ 401 {"message":"Identifiant ou mot de passe incorrect."}
```

[B-NAT-IDENTIFY-SUPERVISOR], [B-NAT-MOB-SUPERVISOR], [C-*-IDENTIFY], [C-*-MOB-*] pour Surveillant, Directeur
adjoint, Superviseur, Conseiller pédagogique. Le Mobile n'atteint jamais l'écran de mot de passe (identify
préalable obligatoire, `Mobile/src/screens/LoginScreen.tsx:95-128`).

**Chaîne causale**

- `backend/services/authService.js:24-37` : table `managedMobileRoles` (12 libellés), sans `Surveillant` ni
  rôle personnalisé.
- `identify` (l. 337-372) : `getManagedMobileRole()` → `null` ⇒ 403.
- `login` (l. 391-436) : `managedMobileRole.role !== role` ⇒ `recordFailedLoginAttempt` + 401 **générique**
  (le compte s'expose au verrouillage après 5 essais légitimes).
- Le client Mobile connaît pourtant `supervisor` et `adjoint` (`Mobile/src/lib/canonicalRoleIdentity.ts:76-90`,
  `Mobile/src/lib/orgHierarchy.ts:48-49`) : **contrat divergent** (RC-11).
- Multirôle `TEACHER + SUPERVISOR` : identify renvoie `teacher` (premier rôle connu), connexion Enseignant 200,
  connexion `supervisor` 401 [B-MULTI-*-TEACHER+SUPERVISOR].

---

## RC-03 — P0 — Rôle personnalisé : libellé = clé technique

`toRoleLabel(clé)` (`userRoleLifecycle.js:112-116`) renvoie `ROLE_FROM_DB[clé] ?? clé`. `ROLE_FROM_DB`
(`clientsManagement.js:37-57`) ne contient que les 12 rôles système. Pour `DIRECTEUR_ADJOINT`,
`users.role = "DIRECTEUR_ADJOINT"`, `principal.role = "DIRECTEUR_ADJOINT"`, JWT `role = "DIRECTEUR_ADJOINT"`
[C-DIRADJ-GRANT, C-DIRADJ-DB]. Le libellé catalogue (`role_name`, `display_label`) n'est utilisé que pour
`effectiveRoleLabel` (décoration d'affichage). Toute logique comparant `principal.role` à un libellé échoue
(RC-01, RC-10, RC-17) et la recherche dans la carte de repli par libellé échoue (RC-05).

---

## RC-04 — P0 — Deux dérivations de clé incompatibles (accents)

| Étape | Fonction | Résultat pour « Conseiller pédagogique » |
|---|---|---|
| Création catalogue | `normalizeRoleCode()` (`establishmentRolesManagement.js:26-33`) | `conseiller_pedagogique` |
| Clé exposée (`assignable-roles`, matrice) | `applyRoleDisplayContract` / `toRoleKey(roleCode)` | `CONSEILLER_PEDAGOGIQUE` |
| Grant matrice | `PATCH /backoffice/rbac/permissions` | `role_module_permissions.role_key = CONSEILLER_PEDAGOGIQUE` |
| Attribution | `assertGrantableRole` → `toRoleKey(role_name)` (`userRoleLifecycleService.js:242-256`) | `user_roles.role_key = CONSEILLER_PÉDAGOGIQUE` |
| Moteur | `listGrantsForRoles(["CONSEILLER_PÉDAGOGIQUE"])` (`functionalRbacPgStore.js:64-73`, `upper(role_key) = ANY`) | aucun grant ⇒ `permissions: []` |

Preuve : [C-ACC-1..3], [C-CONSPED-ENGINE]. Quel que soit le format envoyé par le client (clé ou libellé),
`assertEstablishmentRoleAssignable` renvoie `role.roleName` et la clé est recalculée depuis le nom accentué.

---

## RC-05 — P0 — Permissions déclarées à la création non appliquées

`POST /api/backoffice/rbac/roles {roleName:"Superviseur", permissions:["Élèves:READ","Présences:READ"]}` → 201,
`establishment_role_permissions` = 2 lignes [C-2, INV-1]. Aucun grant `role_module_permissions` n'est créé
(`establishmentRolesService.js:73-112`).

Moteur (`functionalRbacService.js:829-881`) : la matrice compte des grants (`grantCount > 0`) ⇒ chemin
`listGrantsForRoles` ; pour les clés sans grant, repli `syntheticGrantsFromLegacyMap` (l. 801-827) qui cherche
`legacyMap[toRoleLabel(clé)]` puis `legacyMap[clé]`, soit `legacyMap["SUPERVISEUR"]`, alors que la carte est
indexée par `role_name` (« Superviseur ») et `role_code` (« superviseur ») (`establishmentRolesPgStore.js:193-214`).
⇒ `permissions: []` [C-SUPERVISEUR-ENGINE].

Pour « Directeur adjoint », le PATCH explicite de la matrice rend le moteur correct (3 permissions
[C-DIRADJ-ENGINE]) : la configuration en deux temps (catalogue puis matrice) est **implicite et non documentée
dans l'UI**.

---

## RC-06 — P0 (disponibilité) — Archiver un rôle attribué empêche le redémarrage

Séquence : attribution de « Directeur adjoint » (200) → `POST /api/backoffice/rbac/roles/:id/archive` (200,
aucune garde) → nouvel `repository.init()` :

```
bootError: "USER_ROLES_MIGRATION_AMBIGUOUS"
```

[C-ARCH-1, C-BOOT-1]. Cause : `backend/db/postgresRepository.js:703-740` exécute
`inventoryUnknownUsersRoleSql(catalogAvailable)` (`backend/db/userRolesSchema.js:153-166`) : `users.role =
DIRECTEUR_ADJOINT` n'est ni statique (`KNOWN_ROLE_KEYS_SQL`) ni présent **une seule fois parmi les rôles
`active`** du catalogue ⇒ exception au démarrage. Un geste Superadmin légitime rend le prochain déploiement
impossible. Constat également rapporté par #1200 ; reproduit ici indépendamment.

---

## RC-10 — P1 — Navigation Web filtrée par libellé

Une fois la connexion rétablie, `visibleNavItemsForRole` (`web/src/components/layout/useVisibleNavItems.ts:19-35`)
masque les entrées `schoolOnly` si `canAccessSchoolBackOffice(role)` est faux ; celui-ci délègue à
`isInternalSchoolRole` (`web/src/lib/format.ts:222-243`) : liste de libellés, sans `DIRECTEUR_ADJOINT`,
`SUPERVISEUR`, etc. La vue `establishment` est refusée de même (`web/src/lib/permissions.ts:572-574`).
Résultat attendu : un profil personnalisé connecté verrait un tableau de bord vide malgré des droits. Non exécuté
(bloqué par RC-01) ; #1200 introduit `customSchoolRoleSession.ts` pour ce point.

## RC-11 — P1 — Identité de rôle Mobile divergente

- `DIRECTEUR_ADJOINT` → `ADJOINT` côté Mobile (`canonicalRoleIdentity.ts:133`) ; le backend émet
  `DIRECTEUR_ADJOINT`.
- Slugs `adjoint` et `supervisor` attendus par le Mobile, jamais émis par `/api/identify`.
- Ordres de privilège différents (Mobile : `ADJOINT` avant `SUPERVISOR` ; backend : `ADJOINT` absent).
- Coques d'accueil statiques : `SUPERVISOR` et personnalisés → `unknown` (`roleHomeConfig.ts:207-237`).
- Onglets : sélection par slug, puis filtre par permissions (`roleTabCatalog.ts:59-77`) : sûr mais arbitraire.

## RC-13 — P2 — JWT Mobile du Comptable

`POST /api/login {role:"accountant"}` → JWT `role = "accountant"` [B-NAT-MOB-ACCOUNTANT] ;
`POST /api/auth/refresh` → `role = "Comptable"` [B-NAT-REFRESH-ACCOUNTANT]. Cause :
`roleLabelFromMobileRole` (`server.js:7684-7695`) ne traduit pas `accountant` ; `buildPrincipal`
(`server.js:7546-7554`) retient alors le slug brut comme libellé. Tout contrôle `principal.role === "Comptable"`
diverge entre la session initiale et la session rafraîchie.

## RC-14 — P2 — Multirôle

- Web : aucun sélecteur ; rôle primaire imposé par l'ordre de privilège.
- Mobile : `identify` renvoie un seul slug (le rôle primaire connu) ; aucune liste de rôles à choisir.
- Dans tous les cas les **permissions sont l'union de tous les rôles actifs** de l'établissement
  ([B-MULTI-MOB-TEACHER+PREFET_ETUDES-teacher] : session « Enseignant » avec 76 permissions, celles du Préfet).
  Le « rôle de session » ne restreint que les règles de périmètre indexées sur le libellé (cf. SECURITY-ANALYSIS
  §S-03). Révision 2 : l'union permet un contournement exécuté (Comptable + Enseignant lit tous les élèves sans
  classe affectée, M-3/M-4) — reclassé **P0 sécurité** (RC-12).

## RC-17 — P2 — Menus et tableaux de bord serveur par libellé

`BackOfficeAccessService.getMenus/getDashboard` (`backOfficeAccessService.js:403-541`) : profils hors liste →
menu `["Dashboard"]` et tableau « Administrateur École / SCHOOL_PRIVILEGES » (libellé trompeur).

---

## Redirection après connexion

- Web : `AuthContext.login` → `hydrateEffectivePermissions()` ; tout 401/403 sur
  `/auth/effective-permissions` **efface la session** (`web/src/context/AuthContext.tsx:147-156`) : comportement
  fail-closed correct, mais un profil sans droit de lecture boucle sur `/connexion` sans message explicite.
- Mobile : `resolveMobilePostLoginNavigation` puis `Home` ; l'accueil de configuration n'est proposé qu'à
  l'administration scolaire (`LoginScreen.tsx:184-223`).
