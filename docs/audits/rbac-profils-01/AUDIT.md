# RBAC-PROFILS-01 — Audit des profils, de l'authentification, des permissions et du renommage

> **Statut : DRAFT / HOLD / NO MERGE.** PR0 documentaire. Aucune correction produit, aucune migration exécutée,
> aucune base réelle touchée, aucun déploiement. **Révision 2** : compléments demandés par la revue CTO du
> diff indépendant (§7). STOP après livraison.

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Base | `develop` @ `5fe03152c882bf204782326df39eabc48f721c34` (merge #1215, intégré par merge) ; révision 1 sur `8f17f00` et `398290d` ; code produit audité identique, bancs rejoués sans différence (`EVIDENCE.md` §1) |
| Branche | `audit/rbac-profils-01` |
| Date | 2026-12-21 |
| Priorité | P0 (chantier Pédagogie gelé) |
| Banc | PostgreSQL 16 local jetable (loopback strict, bases `somafrik_rbac_profils_01_repro` et `_compl`, garde renforcée [`repro/benchGuard.js`](repro/benchGuard.js), cf. `EVIDENCE.md` §2) |
| Preuves brutes | [`evidence/repro-run.json`](evidence/repro-run.json) — 163 relevés ; [`evidence/complements-run.json`](evidence/complements-run.json) — 84 relevés ; [`evidence/bench-guard-selftest.json`](evidence/bench-guard-selftest.json) — 9 refus |
| Scripts | [`repro/rbacProfils01.repro.pg.js`](repro/rbacProfils01.repro.pg.js), [`repro/rbacProfils01.complements.pg.js`](repro/rbacProfils01.complements.pg.js), [`repro/benchGuard.selftest.js`](repro/benchGuard.selftest.js) |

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

Points sains vérifiés avec contrôle positif et négatif : isolation inter-établissements et inter-pays (attribution,
connexion avec identifiants valides, Admin Pays), refus Superadmin/Admin Pays sur les données scolaires,
authentification et isolement Parent/Élève, révocation effective avec session active, refresh avec les jetons
Mobile réels et détection de réutilisation, surcharges RBAC pays/établissement isolées, création et matrice de
rôles réservées au Superadmin.

Deux défauts de **sécurité P0** sont démontrés par opération métier :

4. **Délégation non contrôlée** (S-01) : un Directeur, qui ne peut pas modifier une année académique (403, D-3),
   attribue `PROVISEUR` à une Secrétaire (200, D-5) ; la Secrétaire modifie alors l'année académique (200, D-7),
   écriture et journal d'audit confirmés en base (D-8). Excédent mesuré sur les permissions effectives :
   `Années Académiques:UPDATE`, `Abonnements:READ` (D-6).
5. **Contournement des restrictions métier par union multirôle** (S-03) : sans classe affectée, Enseignant seul
   403 et Comptable seul 403 sur `GET /api/students` ; **Comptable + Enseignant : 200, tous les élèves de
   l'école**, sur Web et en session Mobile « teacher » (M-1..M-4).

Ces deux défauts conditionnent l'ordre des corrections : aucune ouverture d'accès dynamique avant leur correction
(`IMPLEMENTATION-PLAN.md` §2).

## 2. Classement des anomalies

| ID | Prio | Titre | Preuve | Document |
|---|---|---|---|---|
| RC-01 | **P0** | Connexion Web refusée par liste statique (Surveillant, personnalisés, multirôle Enseignant+Surveillant) | B-NAT-WEB-SUPERVISOR, C-*-WEB, B-MULTI-WEB-TEACHER+SUPERVISOR | ROOT-CAUSES §RC-01 |
| RC-02 | **P0** | Connexion Mobile refusée par table statique `managedMobileRoles` | B-NAT-IDENTIFY/MOB-SUPERVISOR, C-*-IDENTIFY, C-*-MOB-* | ROOT-CAUSES §RC-02 |
| RC-03 | **P0** | Rôle personnalisé : libellé de session = clé technique (`DIRECTEUR_ADJOINT`) | C-DIRADJ-GRANT, C-DIRADJ-DB | ROOT-CAUSES §RC-03 |
| RC-04 | **P0** | Clé dérivée divergente (accents) : `user_roles` ≠ grants | C-ACC-3, C-CONSPED-ENGINE | ROOT-CAUSES §RC-04 |
| RC-05 | **P0** | Permissions de création ignorées par le moteur | C-SUPERVISEUR-ENGINE, INV-1, INV-2 | ROOT-CAUSES §RC-05 |
| RC-06 | **P0** | Archivage d'un rôle attribué → redémarrage impossible | C-BOOT-1 | ROOT-CAUSES §RC-06 |
| RC-07 | P1 (P0 dès l'ouverture d'accès) | Archivage sans révocation (droits conservés) | C-ARCH-2 | SECURITY-ANALYSIS §S-02 |
| RC-08 | **P0 sécurité** | Délégation non contrôlée : escalade prouvée par écriture | G-10, D-3..D-8 | SECURITY-ANALYSIS §S-01 |
| RC-09 | P1 | Libellé global, sans dimension établissement | E-1, E-2, E-3 | TARGET-ARCHITECTURE |
| RC-10 | P1 | Navigation Web filtrée par liste statique `isInternalSchoolRole` | code | ROOT-CAUSES §RC-10 |
| RC-11 | P1 | Identité Mobile divergente (`ADJOINT`, `supervisor`, coques statiques) | code | ROOT-CAUSES §RC-11 |
| RC-12 | **P0 sécurité** | Union multirôle : portée déduite des libellés, restriction Enseignant contournée | M-1..M-4 | SECURITY-ANALYSIS §S-03 |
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

Non couvert par exécution (déclaré **NON TESTÉ** dans la matrice) : rendu réel des écrans Web/Mobile (aucun
navigateur ni émulateur lancé ; analyse de code uniquement), surcharges RBAC d'un profil personnalisé **en HTTP**
(connexion impossible, RC-01 : vérifiées sur le moteur seulement), isolation des profils sans contrôle positif
(Proviseur, Directeur, Secrétaire, Comptable, Enseignant), comportement en préproduction. Limites des preuves :
`EVIDENCE.md` §5.

## 4. Interactions avec les PR ouvertes

| PR | Objet | Interaction |
|---|---|---|
| #1200 `fix/rbac-login-01-custom-roles` (DRAFT/HOLD, non modifiée) | Connexion Web des rôles personnalisés, clés canoniques, garde d'archivage | **Recouvre RC-01 (Web), RC-04, RC-05 partiel, RC-06, RC-07.** 60 commits de retard sur `5fe0315` ; 1 conflit textuel (`userRolesSchema.js`, avec #1219) ; ouvre l'admission **avant** la correction de RC-08/RC-12 : ne doit pas être fusionnée en l'état. Analyse : `IMPLEMENTATION-PLAN.md` §4. |
| #1195 PARITE-WEB-MOBILE-RECOVERY-01 | Refresh Élève, parité | Touche `issueRefreshedAccessToken` (même zone que RC-13). Ordonner après A2. |
| #1217 / #1220 SECURITY-TENANT-01 (#1218 et #1215 fusionnées ; #1215 : migrations FK composites livrées non activées) | FK composites, `user_code`, rôle RO | Aucune collision de fichier attendue avec les PR proposées ; la migration de libellés par établissement (L1) doit suivre leurs conventions de FK composites `(school_id, …)`. |
| #1202, #1194 | Mobile Notes, NFC | Aucune interaction directe. |

## 5. Gouvernance Git

Voir `EVIDENCE.md` §1 (SHA de base, HEAD, merge-base, ahead/behind, diffstat).

## 6. Arbitrages CTO

Intégrés dans `IMPLEMENTATION-PLAN.md` §1 (D1–D6) : décisions explicites de la revue (P0 délégation et multirôle,
verrou d'ouverture, #1200 inchangée) et points restant **à confirmer** (critère d'admission, 409 ou cascade,
formule de délégation, union ou rôle exclusif, gouvernance des libellés). Le texte d'arbitrage D1–D6 n'a pas été
trouvé dans la demande ni sur GitHub.

## 7. Révision 2 — réponse à la revue CTO

| # | Demande | Traitement | Preuves |
|---|---|---|---|
| 1 | G-5 avec compte authentifiable, école autorisée vs interdite | Préfet A, identifiants valides : Web/identify/Mobile en A 200 ; en B 401/404/401 ; sans code 400 | G-5a..g |
| 2 | G-13 avec Secrétaire distincte | `RP-SEC-2` (SECRETARY seul, vérifié SQL) : grant PROVISEUR 403, grant Comptable 403 | G-13-LOGIN, G-13, G-13b |
| 3 | Refresh avec jetons Mobile réels | 6 rôles natifs : refresh 200, claims et droits identiques (Comptable corrigé au refresh) ; rejeu en grâce 200 (jeton courant) ; hors grâce 401 `REFRESH_REUSE_DETECTED` puis session révoquée | B-NAT-MREFRESH-*, B-MREFRESH-REUSE-TEACHER* |
| 4 | Authentification Parent et Élève | identify, login Mobile, refresh Mobile, Web, refus école B / mot de passe / rôle, isolement des données | P-PARENT-*, P-ELEVE-* |
| 5 | Deux pays, plusieurs établissements | CD (A, B) et BI (C) ; Admin Pays CD/BI ; Admin School C ; Préfet C | X-1..X-15 |
| 6 | Surcharges par établissement, profil personnalisé | Pays + établissement en HTTP sur Préfet ; profil personnalisé : global + A + B sur le moteur (HTTP impossible, RC-01) | O-0..O-15 |
| 7 | Délégation : permissions effectives + opération métier | D-6 (excédent), D-7/D-8 (écriture réussie à tort) | D-1..D-8 |
| 8 | Statuts PASS insuffisants | Critères durcis, 9 corrections tracées | `COVERAGE-MATRIX.md` §0, §5 |
| 9 | Banc destructif et limites des preuves | `benchGuard.js` (opt-in, nom, loopback strict, marqueur, sessions, env enfant) ; auto-test 9/9 refus ; limites documentées | `EVIDENCE.md` §2, §5 |
| 10 | Délégation et multirôle en P0 | RC-08, RC-12 reclassés ; contournement multirôle prouvé (M-3, M-4) | §2, `SECURITY-ANALYSIS.md` |
