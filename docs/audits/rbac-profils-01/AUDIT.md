# RBAC-PROFILS-01 — Audit des profils, de l'authentification, des permissions et du renommage

> **Statut : DRAFT / HOLD / NO MERGE.** PR0 documentaire. Aucune correction produit, aucune migration exécutée,
> aucune base réelle touchée, aucun déploiement. STOP après livraison : attente du diff GitHub indépendant et
> des arbitrages CTO.

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Base | `develop` @ `8f17f001acea68741cc0e0fd35ccd49dcdf096a3` (merge #1218, 2026-12-21) ; exécution initiale sur `398290d` (merge #1211), code produit identique, banc rejoué sans différence (`EVIDENCE.md` §1) |
| Branche | `audit/rbac-profils-01` |
| Date | 2026-12-21 |
| Priorité | P0 (chantier Pédagogie gelé) |
| Banc | PostgreSQL 16 local jetable (loopback, base `somafrik_rbac_profils_01_repro`, garde `disposableTestDatabaseGuard`) |
| Preuve brute | [`evidence/repro-run.json`](evidence/repro-run.json) — 134 relevés HTTP/SQL |
| Script | [`repro/rbacProfils01.repro.pg.js`](repro/rbacProfils01.repro.pg.js) |

## 1. Synthèse exécutive

Les trois anomalies signalées par le CTO sont **reproduites sur PostgreSQL réel** et leurs causes sont identifiées
avec précision.

1. **Surveillant, Directeur adjoint, Superviseur (et tout profil personnalisé) ne peuvent pas se connecter**,
   ni sur Web ni sur Mobile, alors que l'attribution réussit (HTTP 200, ligne `user_roles` active).
   - Web : `POST /api/backoffice/login` → **403 « Ce compte n'a pas accès à la plateforme »**.
     Cause : liste statique `canAccessWebPlatformRole()` (`backend/lib/establishmentRoles.js:3-24`) appliquée dans
     `backend/services/backOfficeAccessService.js:100`. `SUPERVISOR` n'y figure pas ; un rôle personnalisé y figure
     encore moins (son libellé de session est sa clé technique, p. ex. `DIRECTEUR_ADJOINT`).
   - Mobile : `POST /api/identify` → **403** puis `POST /api/login` → **401**.
     Cause : table statique `managedMobileRoles` (`backend/services/authService.js:24-37`), sans Surveillant ni
     rôle personnalisé.
   - Effet de bord multirôle : un **Enseignant à qui l'on ajoute « Surveillant » perd l'accès Web** (403), car le
     rôle principal est recalculé par ordre de privilège (`SUPERVISOR` avant `TEACHER`).
2. **Un profil personnalisé créé n'est pas réellement utilisable**, même en contournant la connexion :
   - les permissions saisies à la création (`establishment_role_permissions`) **ne produisent aucun droit effectif**
     tant que la matrice `role_module_permissions` n'est pas configurée séparément (Superviseur → `[]`) ;
   - un nom accentué produit **deux clés différentes** (`user_roles.role_key = CONSEILLER_PÉDAGOGIQUE`,
     grants `CONSEILLER_PEDAGOGIQUE`) : droits effectifs `[]` même après configuration de la matrice ;
   - **archiver un rôle personnalisé encore attribué empêche le redémarrage suivant du backend**
     (`USER_ROLES_MIGRATION_AMBIGUOUS`) ;
   - l'archivage **ne retire aucun droit** : `user_roles` et grants restent actifs, le moteur continue de
     résoudre les permissions.
3. **Le renommage n'est pas individualisé par établissement** : `establishment_roles.display_label` est global ;
   renommer `PREFET_ETUDES` en « Censeur » change le libellé dans les écoles A **et** B (preuve E-1 à E-3).

Points sains vérifiés : isolation inter-établissements sur l'attribution et la connexion, refus Superadmin/Admin
Pays sur les données scolaires, révocation effective des rôles avec session active, refresh fail-closed, création
et matrice de rôles réservées au Superadmin.

Un défaut de sécurité supplémentaire est établi : **la délégation n'est pas contrôlée**. Un Directeur
(`PRINCIPAL`, « Gérer utilisateurs ») peut attribuer `PROVISEUR` à un autre compte (200, G-10), alors que
`PROVISEUR` porte des capacités absentes de `PRINCIPAL` (« Valider bulletins », « Valider examens », « Voir rapports
financiers »). `assertPermissionsWithinDelegation()` existe mais n'est jamais appelée.

## 2. Classement des anomalies

| ID | Prio | Titre | Preuve | Document |
|---|---|---|---|---|
| RC-01 | **P0** | Connexion Web refusée par liste statique (Surveillant, personnalisés, multirôle Enseignant+Surveillant) | B-NAT-WEB-SUPERVISOR, C-*-WEB, B-MULTI-WEB-TEACHER+SUPERVISOR | ROOT-CAUSES §RC-01 |
| RC-02 | **P0** | Connexion Mobile refusée par table statique `managedMobileRoles` | B-NAT-IDENTIFY/MOB-SUPERVISOR, C-*-IDENTIFY, C-*-MOB-* | ROOT-CAUSES §RC-02 |
| RC-03 | **P0** | Rôle personnalisé : libellé de session = clé technique (`DIRECTEUR_ADJOINT`) | C-DIRADJ-GRANT, C-DIRADJ-DB | ROOT-CAUSES §RC-03 |
| RC-04 | **P0** | Clé dérivée divergente (accents) : `user_roles` ≠ grants | C-ACC-3, C-CONSPED-ENGINE | ROOT-CAUSES §RC-04 |
| RC-05 | **P0** | Permissions de création ignorées par le moteur | C-SUPERVISEUR-ENGINE, INV-1, INV-2 | ROOT-CAUSES §RC-05 |
| RC-06 | **P0** | Archivage d'un rôle attribué → redémarrage impossible | C-BOOT-1 | ROOT-CAUSES §RC-06 |
| RC-07 | P1 | Archivage sans révocation (droits conservés) | C-ARCH-2 | SECURITY-ANALYSIS §S-02 |
| RC-08 | P1 | Délégation non contrôlée (escalade par complice) | G-10 | SECURITY-ANALYSIS §S-01 |
| RC-09 | P1 | Libellé global, sans dimension établissement | E-1, E-2, E-3 | TARGET-ARCHITECTURE |
| RC-10 | P1 | Navigation Web filtrée par liste statique `isInternalSchoolRole` | code | ROOT-CAUSES §RC-10 |
| RC-11 | P1 | Identité Mobile divergente (`ADJOINT`, `supervisor`, coques statiques) | code | ROOT-CAUSES §RC-11 |
| RC-12 | P1 | Restrictions de périmètre indexées sur le libellé primaire alors que les droits sont l'union | code (latent) | SECURITY-ANALYSIS §S-03 |
| RC-13 | P2 | JWT Mobile Comptable `role = "accountant"` (alias brut), refresh `Comptable` | B-NAT-MOB-ACCOUNTANT, B-NAT-REFRESH-ACCOUNTANT | ROOT-CAUSES §RC-13 |
| RC-14 | P2 | Multirôle : pas de sélecteur explicite ; rôle de session cosmétique pour les droits | B-MULTI-* | ROOT-CAUSES §RC-14 |
| RC-15 | P2 | Web : `normalizePlatformRole("")` → Super Admin (UI) | code | SECURITY-ANALYSIS §S-06 |
| RC-16 | P2 | Rôles démo injectés dans la carte de repli live | code | ROLE-INVENTORY §4 |
| RC-17 | P2 | Menus / tableaux de bord serveur statiques par libellé | code | ROOT-CAUSES §RC-17 |
| RC-18 | P2 | `packages/auth` V2 : liste canonique figée (10 rôles, sans Surveillant) | code | ROLE-INVENTORY §3 |

## 3. Périmètre couvert

| Lot | Couverture | Document |
|---|---|---|
| A — Catalogue | Inventaire natifs, alias, démo, personnalisés ; 19 listes statiques | `ROLE-INVENTORY.md` |
| B — Authentification | Identify, login Web/Mobile, JWT, refresh, multirôle, redirection | `ROOT-CAUSES.md`, `COVERAGE-MATRIX.md` |
| C — Création/attribution | Chaîne complète en HTTP réel, retrait, archivage, redémarrage | `EVIDENCE.md` |
| D — RBAC effectif | Moteur `resolveEffectivePermissionsForPrincipal`, surcharges, contournements | `SECURITY-ANALYSIS.md` |
| E — Renommage | PR #861/#872/#873/#874/#1183, architecture additive | `TARGET-ARCHITECTURE.md` |
| F — Parité Web/Mobile natif | Connexion, sélecteur, navigation, 401/403, actualisation | `COVERAGE-MATRIX.md` §3 |
| G — Sécurité | Isolation, escalade, fail-closed, révocation, périmètre plateforme | `SECURITY-ANALYSIS.md` |

Non couvert par exécution dans ce PR0 (déclaré **NON TESTÉ** dans la matrice) : connexion Parent et Élève (les
bancs existants forgent leurs jetons sans passer par `/login`), rendu réel des écrans Web/Mobile (aucun
navigateur ni émulateur lancé ; analyse de code uniquement), surcharges RBAC par établissement sur rôle
personnalisé, comportement en préproduction.

## 4. Interactions avec les PR ouvertes

| PR | Objet | Interaction |
|---|---|---|
| #1200 `fix/rbac-login-01-custom-roles` (DRAFT/HOLD) | Connexion Web des rôles personnalisés, clés canoniques, garde d'archivage | **Recouvre RC-01 (Web), RC-04, RC-05 partiel, RC-06, RC-07.** Base `0532984` : à rebaser sur `8f17f00`. Ne traite **pas** RC-02 (Mobile), RC-08 (délégation), RC-09 (libellé par établissement), RC-11, RC-12. Le constat de #1200 (doublon de clé recréé au démarrage) n'a pas pu être rejoué ici : le démarrage échoue avant (RC-06). Recommandation : faire de #1200 la base des PR1/PR2 du plan, après revue indépendante. |
| #1195 PARITE-WEB-MOBILE-RECOVERY-01 | Refresh Élève, parité | Touche `issueRefreshedAccessToken` (même zone que RC-13). Ordonner après PR1. |
| #1215 / #1217 / #1220 SECURITY-TENANT-01 (#1218 fusionnée dans `develop@8f17f00`, documentaire) | FK composites, `user_code`, rôle RO | Aucune collision de fichier attendue avec les PR proposées ; la migration de libellés par établissement (PR5) doit suivre leurs conventions de FK composites `(school_id, …)`. |
| #1202, #1194 | Mobile Notes, NFC | Aucune interaction directe. |

## 5. Gouvernance Git

Voir `EVIDENCE.md` §1 (SHA de base, HEAD, merge-base, ahead/behind, diffstat).

## 6. Arbitrages demandés au CTO

Voir `TARGET-ARCHITECTURE.md` §7 et `IMPLEMENTATION-PLAN.md` §1. En résumé :

1. Accès Web/Mobile d'un profil : critère **dynamique** (rôle actif + catalogue actif + au moins un droit de
   lecture) ou **liste blanche administrable** ?
2. Archivage d'un rôle attribué : **refus 409** (proposition #1200) ou **révocation en cascade** ?
3. Libellés par établissement : qui peut renommer (Admin School seul, ou aussi Superadmin pour le compte d'une
   école) ? Contraintes de collision avec un autre rôle ?
4. Délégation : règle « on ne délègue que ce que l'on détient » sur la **matrice effective** ?
5. Multirôle : union des droits (comportement actuel) ou **rôle actif exclusif** par session ?
