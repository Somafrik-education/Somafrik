# RBAC-PROFILS-01 — Analyse de sécurité (LOT D / LOT G)

Principe directeur : **aucune décision d'autorisation ne doit dépendre d'un libellé visible**, et l'attribution
d'un droit fonctionnel ne doit jamais lever une restriction de périmètre (Enseignant, Parent, Élève) ni ouvrir
le périmètre scolaire au Superadmin ou à l'Admin Pays.

## 1. Contrôles vérifiés en exécution (PASS)

| Contrôle | Requête | Attendu | Observé | Preuve |
|---|---|---|---|---|
| Création de rôle réservée Superadmin | `POST /api/backoffice/rbac/roles` (Admin School) | 403 | 403 `PERMISSION_DENIED` | G-1 |
| Matrice réservée Superadmin | `PATCH /api/backoffice/rbac/permissions` (Admin School) | 403 | 403 | G-2 |
| Libellé global réservé Superadmin | `PATCH …/display-label` (Admin School) | 403 | 403 | G-6 |
| Admin School ne délivre pas `SCHOOL_ADMIN` | grant `SCHOOL_ADMIN` | 403 | 403 `PLATFORM_ROLE_FORBIDDEN` | G-3 |
| Directeur ne délivre pas `SCHOOL_ADMIN` | grant `SCHOOL_ADMIN` | 403 | 403 | G-11 |
| Auto-attribution interdite | Directeur → lui-même | 403 | 403 `AUTO_GRANT_FORBIDDEN` | G-12 |
| Isolation inter-établissements (attribution) | Admin School B → compte A | 403 | 403 `TENANT_MISMATCH` | G-4 |
| Isolation inter-établissements (connexion) | compte A avec code école B | refus | 401 générique | G-5 |
| Superadmin sans données scolaires | `GET /api/students` | 403 | 403 `PLATFORM_PERSONAL_DATA_DENIED` | G-7 |
| Admin Pays sans données scolaires | `GET /api/students` | 403 | 403 | G-9 |
| Révocation effective avec session active | retrait `PREFET_ETUDES` puis ancien jeton | 403, `roleKeys: []` | 403 ; `/auth/effective-permissions` → `[]` | C-REVOKE-2..4 |
| Refresh fail-closed après retrait | suite existante SEC-AUTH-05 | aucun droit réémis | 13/13 OK | `EVIDENCE.md` §4 |
| Rôle inconnu non résolu sans carte | moteur | `[]` | `[]` (Superviseur, Conseiller) | C-SUPERVISEUR-ENGINE |
| Rôle plateforme non attribuable par école | `listAssignableRolesForPrincipal` | exclusion | `SCHOOL_ADMIN`, `COUNTRY_ADMIN`, `SUPER_ADMIN` absents | C-4 |

Le moteur de route (`rbacService.canAccess`, `backend/services/rbacService.js:639-667`) est **fail-closed** :
route non déclarée ⇒ refus ; refus plateforme appliqué avant `ALL_PRIVILEGES`.

## 2. Écarts de sécurité

### S-01 — P1 — Délégation non contrôlée (escalade par compte complice)

- Route : `POST /api/backoffice/users/:userId/roles/grant` exige `Utilisateurs:UPDATE` **ou** `Gérer utilisateurs`
  (`rbacService.js`, clé de route). `PRINCIPAL` (Directeur) porte « Gérer utilisateurs ».
- `assertGrantableRole` (`backend/lib/userRoleLifecycleService.js:242-323`) ne vérifie que : rôle connu, non
  Parent/Élève, non plateforme, `school_assignable`. **Aucune comparaison entre les droits du rôle attribué et
  ceux de l'attributeur.** `assertPermissionsWithinDelegation()` (`establishmentRolesManagement.js:124-136`) et
  la table `establishment_role_delegation_permissions` ne sont **jamais** utilisées.
- Exécution : Directeur attribue `PROVISEUR` à la Secrétaire → **200**, `roleKeys: ["PROVISEUR","SECRETARY"]` [G-10].
- `PROVISEUR` \ `PRINCIPAL` (catalogue canonique) : « Publier communications », « Valider années académiques »,
  « Valider bulletins », « Valider examens », « Voir classes », « Voir enseignants », « Voir rapports financiers ».
- Impact : un Directeur obtient, via un second compte, des capacités qu'il ne détient pas (validation de
  bulletins/examens, rapports financiers). Même raisonnement pour tout rôle personnalisé plus large que
  l'attributeur.
- La Secrétaire (sans « Gérer utilisateurs » ni `Utilisateurs:UPDATE`) est refusée en 403 [G-13] : la route est
  bien protégée, c'est la **règle de délégation** qui manque.

### S-02 — P1 — Archivage sans révocation (fail-open latent)

- `archiveRole` (`establishmentRolesService.js:214-240`) passe le catalogue à `archived` sans toucher
  `user_roles`, `role_module_permissions` ni les sessions.
- `applyEstablishmentCatalogFailClosed` (`functionalRbacService.js:251-258`) conserve une clé **absente** du
  catalogue actif (`catalog === undefined ⇒ true`) ; `listGrantsForRoles` ne filtre pas sur le statut du rôle.
- Exécution : droits identiques avant/après archivage (`Classes:READ`, `Élèves:READ`, `Enseignants:READ`) [C-ARCH-2].
- Aujourd'hui masqué par RC-01/RC-02 (aucun jeton obtenable pour un rôle personnalisé). **Devient exploitable dès
  que la connexion est rétablie** : un rôle archivé « pour retirer un accès » continuerait d'ouvrir les routes.
  Bloquant pour PR1.

### S-03 — P1 — Restrictions de périmètre indexées sur le libellé primaire

- Les droits sont l'**union** des rôles actifs ; les restrictions de périmètre Enseignant reposent en partie sur
  `principal.role === "Enseignant"` (libellé primaire) :
  `backend/services/tenantScopeService.js:170`, `backend/lib/classStudentsAuthz.js:329`,
  `backend/lib/teacherNotesWriteAccess.js:19`, `backend/lib/studentCardRollCall.js:746`,
  `backend/db/fallbackRepository.js:1077` ; d'autres utilisent `principalHasRole()` (union) :
  `classStudentsAuthz.js:143-286`, `mobileSyncScope.js`.
- Cas latent : `TEACHER + SUPERVISOR` sur Web. Aujourd'hui 403 (RC-01). Si `Surveillant` est simplement ajouté à
  la liste Web, le rôle primaire devient `Surveillant` : les filtres `role === "Enseignant"` ne s'appliquent plus,
  alors que les permissions d'écriture Enseignant (Notes) restent présentes dans l'union. Risque : saisie de notes
  ou lecture d'élèves hors des classes affectées. **NON TESTÉ** (bloqué par RC-01) — test bloquant exigé.
- Règle cible : une restriction de périmètre s'applique dès que le compte **détient** le rôle restreint dans
  l'établissement, sauf si un autre rôle détenu accorde explicitement la même capacité sur le périmètre
  établissement ; jamais sur la base du libellé primaire.

### S-04 — P2 — Libellé brut dans le JWT Mobile

`role = "accountant"` (RC-13) : pas d'escalade, mais divergence de contrôles par libellé entre login et refresh.

### S-05 — P2 — Accès CRM accordé par libellé côté Web

`CONTACT_MANAGER_ROLES` (`web/src/lib/permissions.ts:32-48`) ouvre l'UI Contacts à « directeur adjoint »,
« proviseur »… sans permission matrice. Le serveur reste l'autorité (routes Contacts protégées par
`requirePermission`) : risque d'UI incohérente (boutons visibles puis 403), pas d'accès indu côté données.

### S-06 — P2 — `normalizePlatformRole("")` ⇒ Super Admin (UI)

`web/src/lib/orgHierarchy.ts:36-39` : un rôle vide est normalisé en « Super Administrateur Somafrik ». Affichage
et filtres UI uniquement ; toutes les routes sensibles restent protégées serveur (G-7). À rendre fail-closed.

### S-07 — Information — Messages d'erreur

Identify 403 « n'est pas autorisé sur l'application mobile » révèle l'existence du compte (énumération) alors que
`/login` renvoie 401 générique. Préexistant, hors périmètre P0 ; à traiter avec RC-02.

## 3. Isolation inter-pays

Admin Pays : `schoolCode = "*"`, accès plateforme uniquement [G-8], 403 sur données scolaires [G-9]. L'isolation
inter-pays elle-même (Admin Pays CD → école d'un autre pays) n'a **pas** été rejouée dans ce banc (un seul pays
seedé) : **NON TESTÉ** ici ; couverte par `backend/lib/usersTenant.http.pg.test.js` (non exécutée dans ce PR0).

## 4. Fail-closed pour rôles inconnus — synthèse

| Couche | Rôle inconnu / personnalisé | Fail-closed ? |
|---|---|---|
| Connexion Web | 403 | oui (mais bloque aussi les rôles légitimes) |
| Connexion Mobile | 403/401 | oui (idem) |
| Moteur de route | permissions `[]` si aucun grant | oui |
| Rôle archivé | **droits conservés** | **non** (S-02) |
| Démarrage serveur | **échec global** | non proportionné (RC-06) |
| UI Web rôle vide | Super Admin | **non** (S-06, UI seulement) |

## 5. Exigences de sécurité pour les PR correctives

1. Aucune liste de libellés ne décide l'accès ; décision sur `roleKeys` actifs + catalogue actif + permissions.
2. Superadmin et Admin Pays ne passent jamais par le chemin « rôle personnalisé » et conservent leurs refus
   scolaires (G-7, G-9 restent des tests bloquants).
3. Un rôle archivé ou inconnu au catalogue ne produit **aucun** droit (sauf rôles système protégés).
4. Délégation : `droits(rôle attribué) ⊆ droits effectifs(attributeur)` dans l'établissement, contrôlée côté serveur.
5. Restrictions Enseignant/Parent/Élève évaluées par détention de rôle, pas par libellé primaire.
6. Toute révocation (retrait, archivage) invalide les sessions concernées ou est relue à chaque requête
   (déjà le cas pour `user_roles`, à étendre au statut catalogue).
