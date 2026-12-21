# RBAC-PROFILS-01 — Analyse de sécurité (LOT D / LOT G)

> Révision 2 (revue CTO de #1234) : G-5 et G-13 rejoués avec des comptes valides, délégation et multirôle prouvés
> par opération métier et **reclassés P0 sécurité**, isolation à deux pays, Parent/Élève, surcharges par
> établissement. Identifiants : `evidence/repro-run.json` (banc principal) et `evidence/complements-run.json`
> (banc complémentaire, préfixes `K-`, `V-`, `P-`, `X-`, `O-`, `D-`, `M-`).
> Révision 3 : exigences alignées sur les arbitrages CTO **D1–D6 décidés**
> ([commentaire officiel](https://github.com/Somafrik-education/Somafrik/pull/1234#issuecomment-7921475174)) ;
> PROVISEUR seul requalifié (V-1/V-2) ; Enseignant + Préfet qualifié par opération (V-3/V-4).

Principe directeur : **aucune décision d'autorisation ne doit dépendre d'un libellé visible**, et l'attribution
d'un droit fonctionnel ne doit jamais lever une restriction de périmètre (Enseignant, Parent, Élève) ni ouvrir
le périmètre scolaire au Superadmin ou à l'Admin Pays.

## 1. Contrôles vérifiés en exécution (PASS)

Un contrôle n'est PASS que si le refus (ou l'accès) est observé **et** qu'un contrôle positif montre que le même
compte, avec les mêmes identifiants, obtient l'accès légitime.

| Contrôle | Requête | Contrôle positif | Contrôle négatif | Preuve |
|---|---|---|---|---|
| Création de rôle réservée Superadmin | `POST /api/backoffice/rbac/roles` | Superadmin 201 [C-1] | Admin School 403 [G-1] | G-1, C-1 |
| Matrice réservée Superadmin (global, pays, établissement) | `PATCH /api/backoffice/rbac/permissions` | Superadmin 200 [O-1, O-3] | Admin School 403, y compris sur sa propre école [G-2, O-5] | G-2, O-5 |
| Libellé global réservé Superadmin | `PATCH …/display-label` | Superadmin 200 [E-1] | Admin School 403 [G-6] | G-6 |
| Rôles plateforme non délivrables par une école | grant `SCHOOL_ADMIN` | — | Admin School 403, Directeur 403 `PLATFORM_ROLE_FORBIDDEN` | G-3, G-11 |
| Auto-attribution interdite | Directeur → lui-même | — | 403 `AUTO_GRANT_FORBIDDEN` | G-12 |
| Route d'attribution protégée | Secrétaire **distincte** (SECRETARY seul, vérifié SQL) | Connexion 200 [G-13-LOGIN] | grant PROVISEUR 403, grant Comptable 403 | G-13, G-13b |
| Isolation établissement — attribution | Admin School B → compte A ; Admin School C (BI) → compte A (CD) | — | 403 `TENANT_MISMATCH` | G-4, X-12 |
| Isolation établissement — connexion | Préfet A, identifiants valides | Web A 200, identify A 200, Mobile A 200 [G-5a/c/e] | Web B 401, identify B 404, Mobile B 401, sans code 400 [G-5b/d/f/g] | G-5a..g |
| Isolation pays — connexion | Préfet C (BI), identifiants valides | Web C 200 [X-13] | Web A (CD) 401 [X-14] | X-13, X-14 |
| Isolation pays — Admin Pays | Admin Pays CD / BI | listes limitées à leur pays [X-3..X-6] | lecture/écriture d'une école de l'autre pays 403, aucune écriture SQL [X-9..X-11, X-15] | X-3..X-15 |
| Superadmin / Admin Pays sans données scolaires | `GET /api/students` | connexions 200 [SETUP-1, G-8] | 403 `PLATFORM_PERSONAL_DATA_DENIED` | G-7, G-9 |
| Parent / Élève : isolement | Mobile et Web | élève lié lisible 200 [P-*-6b], liste = enfant/soi [P-*-5, P-PARENT-7b] | élève non lié de A 404, élève de B 404, back-office utilisateurs 403 [P-*-6, P-*-6c, P-*-7c] | P-* |
| Parent / Élève : authentification | `/identify`, `/login` | 200 avec école A | école B 404/401, mauvais mot de passe 401, rôle `teacher` 401 | P-*-1..11 |
| Révocation effective avec session active | retrait `PREFET_ETUDES` | accès 200 avant [C-STUDENTS-*] | 403 et `roleKeys: []` après [C-REVOKE-3/4] | C-REVOKE-2..4 |
| Refresh : rotation et réutilisation | jetons **Mobile réels** | refresh 200, rôle et droits conservés [B-NAT-MREFRESH-*] | rejeu après la fenêtre de grâce (15 s) 401 `REFRESH_REUSE_DETECTED` puis session révoquée [B-MREFRESH-REUSE-TEACHER*] | B-NAT-MREFRESH-*, B-MREFRESH-* |
| Surcharges pays / établissement isolées | `PREFET_ETUDES` | Préfet C (BI) inchangé 200 [O-2-C] ; B rétabli 200 [O-4-B] | A et B 403 après surcharge CD [O-2-A/B] ; A reste 403 [O-4-A] | O-0..O-4 |
| Rôle personnalisé hors de son établissement | moteur, compte A évalué en B | — | `roleKeys: []`, aucune permission | O-13 |

Rejeu dans la fenêtre de grâce (B-NAT-MREFRESH-REPLAY-*) : 200 renvoyant le jeton **courant** sans nouvelle rotation
(`lib/sessionRefreshService.js`, `REFRESH_REUSE_GRACE_MS = 15 s`) — comportement voulu, non compté comme écart.

## 2. Écarts de sécurité

### S-01 — **P0 sécurité** — Délégation non contrôlée (escalade par compte complice)

- Route : `POST /api/backoffice/users/:userId/roles/grant`, accessible à « Gérer utilisateurs » (Directeur).
- `assertGrantableRole` (`backend/lib/userRoleLifecycleService.js:242-323`) ne compare jamais les droits du rôle
  attribué à ceux de l'attributeur ; `assertPermissionsWithinDelegation()` (`establishmentRolesManagement.js:124`)
  et `establishment_role_delegation_permissions` ne sont jamais appelées.
- **Preuve par permissions effectives** (`GET /api/auth/effective-permissions`, D-6) : Directeur 80 permissions ;
  Secrétaire 39 avant, **79 après** attribution de `PROVISEUR` par le Directeur [D-5]. Excédent de la Secrétaire
  sur le Directeur : **`Années Académiques:UPDATE`, `Abonnements:READ`**.
- **Preuve par opération métier** (`PATCH /api/v2/academic-years/:id`, permission `Années Académiques:UPDATE`) :
  Directeur **403** [D-3] ; Secrétaire avant attribution **403** [D-4] ; Secrétaire promue par le Directeur **200**
  [D-7] ; base modifiée et journal d'audit `academic_year_update` écrit [D-8].
- Correction de la révision 1 : la liste « Publier communications, Valider bulletins, Valider examens… » provenait
  du catalogue `establishment_role_permissions` ; les **permissions effectives** mesurées ne diffèrent que de
  deux entrées. La conclusion (escalade réelle) est inchangée et désormais démontrée par une écriture.
- Règle cible (**D4, décidé**) : l'acteur ne peut attribuer un rôle dont un module/action ou la portée effective
  dépasse ses propres droits dans l'établissement cible ; comparaison sur la matrice canonique effective (global /
  pays / école), jamais sur des nombres ou des libellés ; fail-closed si ambigu ; tous chemins d'attribution.
- Aggravation à l'ouverture des profils personnalisés : un rôle personnalisé peut porter n'importe quelle
  matrice ; tant qu'il n'existe aucune règle de délégation, l'admettre à la connexion (RC-01/RC-02) donne à tout
  détenteur de « Gérer utilisateurs » la capacité d'attribuer des droits arbitraires.

### S-02 — P1 — Archivage sans révocation (fail-open latent)

- `archiveRole` (`establishmentRolesService.js:214-240`) archive le catalogue sans toucher `user_roles`,
  `role_module_permissions` ni les sessions ; `applyEstablishmentCatalogFailClosed` conserve une clé absente du
  catalogue (`catalog === undefined ⇒ true`).
- Exécution : droits identiques avant/après archivage [C-ARCH-2]. Masqué aujourd'hui par RC-01/RC-02 ; **devient
  P0 dès que la connexion des profils personnalisés est ouverte** (traité par S3, avant toute ouverture).
- Règle cible (**D2, décidé**) : `409 ROLE_HAS_ACTIVE_ASSIGNMENTS` transactionnel tant qu'une affectation active
  existe, sans cascade ; clé archivée ou inconnue ⇒ aucun droit (hors rôles système protégés vérifiés), y compris
  pour une session antérieure ; démarrage sans réaccord de droit ; ambiguïté réelle mise en quarantaine ou refusée.

### S-03 — **P0 sécurité** — Contournement des restrictions métier par union multirôle

- Les droits sont l'**union** des rôles actifs ; les restrictions de périmètre reposent soit sur le libellé primaire
  (`principal.role === "Enseignant"` : `tenantScopeService.js:170`, `classStudentsAuthz.js:329`,
  `teacherNotesWriteAccess.js:19`, `studentCardRollCall.js:746`, `fallbackRepository.js:1077`), soit sur une
  **liste de libellés à lecture établissement** (`SCHOOL_WIDE_STUDENT_READ_ROLES`, `classStudentsAuthz.js:13-21`)
  évaluée indépendamment de la permission qui a ouvert la route.
- **Preuve par opération** (`GET /api/students`, école A, aucune classe affectée) :
  - Enseignant seul : **403** « aucune classe affectée » [M-1] ;
  - Comptable seul : **403** `PERMISSION_DENIED` (pas d'`Élèves:READ`) [M-2] ;
  - **Comptable + Enseignant : 200, tous les élèves de l'école** [M-3] ; idem en session Mobile « teacher » [M-4].
  Aucun des deux rôles n'ouvre seul cette lecture : `Élèves:READ` vient de l'Enseignant (franchit
  `requirePermission`), la portée « tout l'établissement » vient du libellé Comptable.
- Même mécanisme attendu pour `TEACHER + SUPERVISOR` (« Surveillant » est dans la même liste) dès que RC-01 sera
  levé, et pour toute combinaison Enseignant + rôle personnalisé si la portée est déduite du libellé.
- Contre-exemple conforme exécuté : Enseignant + Préfet sans classe affectée lit la liste complète en Web [V-3]
  et en session Mobile « teacher » [V-4] ; légitime selon D5, car le Préfet porte lui-même `Élèves:READ` avec la
  portée établissement. L'écriture (notes hors classe affectée) reste NON TESTÉ.
- Règle cible (**D5, décidé**) : union des droits conservée ; la portée est calculée par action et par rôle actif
  qui porte cette action, dans le tenant courant ; un autre rôle n'élargit une portée que s'il porte
  explicitement la même action avec la portée supérieure légitime ; jamais de portée déduite de l'ordre du rôle
  primaire, de la sélection UI ou d'un libellé.

### S-04 — P2 — Libellé brut dans le JWT Mobile

Comptable : `role = "accountant"` à la connexion Mobile, `"Comptable"` après refresh du jeton Mobile réel
[B-NAT-MOB-ACCOUNTANT, B-NAT-MREFRESH-ACCOUNTANT]. Pas d'escalade observée ; divergence de contrôles par libellé.

### S-05 — P2 — Accès CRM accordé par libellé côté Web

`CONTACT_MANAGER_ROLES` (`web/src/lib/permissions.ts:32-48`) : UI seulement, le serveur reste l'autorité.

### S-06 — P2 — `normalizePlatformRole("")` ⇒ Super Admin (UI)

`web/src/lib/orgHierarchy.ts:36-39` ; UI seulement (G-7 reste refusé côté serveur).

### S-07 — Information — Messages d'erreur

Identify : 403 « non autorisé sur l'application mobile » (compte existant) vs 404 « aucun compte » (G-5d, P-*-8) :
permet l'énumération. Préexistant.

### S-08 — Information — Parité Élève Web / Mobile

Élève : liste élèves Mobile = sa propre fiche [P-ELEVE-5], session Web = liste vide [P-ELEVE-7b]. Fail-closed
(aucune fuite), mais divergence fonctionnelle. Hors périmètre sécurité.

## 3. Fail-closed pour rôles inconnus — synthèse

| Couche | Rôle inconnu / personnalisé | Fail-closed ? |
|---|---|---|
| Connexion Web | 403 | oui (mais bloque aussi les rôles légitimes) |
| Connexion Mobile | 403/401 | oui (idem) |
| Moteur de route | permissions `[]` si aucun grant | oui |
| Rôle hors de son établissement | `[]` [O-13] | oui |
| Rôle archivé | **droits conservés** | **non** (S-02) |
| Démarrage serveur | **échec global** | non proportionné (RC-06) |
| UI Web rôle vide | Super Admin | **non** (S-06, UI seulement) |

## 4. Exigences de sécurité pour les PR correctives (bloquantes, arbitrages D1–D6)

1. **D1** : admission fail-closed sur `roleKeys` actifs + catalogue canonique actif + permission effective de
   lecture d'un module exposé ; aucune liste blanche ni libellé ; contrats Parent, Élève, Superadmin, Admin Pays,
   abonnement, identification et verrouillage inchangés.
2. Superadmin et Admin Pays ne passent jamais par le chemin « rôle personnalisé » ; G-7, G-9, X-9..X-11 restent des
   tests bloquants. La console de libellés Superadmin (D6) n'expose aucune donnée scolaire.
3. **D2** : un rôle archivé ou inconnu au catalogue ne produit **aucun** droit (sauf rôles système protégés
   vérifiés), y compris sur session antérieure ; archivage refusé en 409 tant qu'une affectation active existe.
4. **D4** : délégation bornée par la matrice canonique effective de l'acteur (module × action × portée) dans
   l'établissement cible, contrôlée côté serveur sur tous les chemins ; D-5 et G-10 deviennent 403
   `PRIVILEGE_ESCALATION`, D-7 inatteignable.
5. **D5** : M-3 et M-4 deviennent conformes (liste limitée aux classes affectées ou 403) sans régression de M-1,
   M-2, V-3, V-4, Parent, Élève.
6. **D6** : aucune décision d'autorisation sur un libellé local ; JWT d'autorisation et droits inchangés par un
   renommage ; configuration des libellés isolée par établissement.
7. **Aucune ouverture d'accès dynamique (Web ou Mobile) avant intégration et qualification de S1, S2, S3 et C1**
   (cf. `IMPLEMENTATION-PLAN.md` §2) ; SECURITY-TENANT-01 (`scopeSql`, gardes de provenance) préservé dans toute
   réintégration de #1200 (D3).
