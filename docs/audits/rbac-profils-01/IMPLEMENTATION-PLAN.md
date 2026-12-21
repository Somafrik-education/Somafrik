# RBAC-PROFILS-01 — Plan de correction (révision 3)

> Aucune de ces PR n'est ouverte. Les PR correctives restent **interdites** tant que PR0 n'est pas validée et
> qu'un **mandat distinct** n'est pas donné pour chacune. Chaque PR : DRAFT / HOLD, base `develop`, revue
> indépendante, aucun déploiement, aucune migration ni aucun test hors base locale jetable (aucun test en
> préproduction ou production, aucune modification de données réelles).

Révision 3 : intégration des arbitrages CTO **D1–D6 décidés**
([commentaire officiel](https://github.com/Somafrik-education/Somafrik/pull/1234#issuecomment-7921475174), qui
fait foi), ordre de fusion CTO, portes A1/A2 complétées, description de l'index #1200 corrigée (index **partiel
non unique**), périmètre détaillé de S1 (§3, non ouverte). La délégation excessive (S-01) et le contournement
multirôle (S-03) restent **P0 sécurité** (D-7, M-3, M-4).

## 1. Arbitrages CTO D1 à D6 (décidés)

| # | Décision | Modalités qui s'imposent aux PR | PR concernées |
|---|---|---|---|
| D1 | Admission dynamique Web/Mobile, **fail-closed** | Profil scolaire interne admis seulement si : compte actif, établissement admissible, rôle détenu actif, entrée active du catalogue canonique, au moins une permission effective de **lecture** d'un module exposé sur le canal. Aucune liste blanche statique, aucune décision sur un libellé ; rôle inconnu, archivé, hors périmètre ou ambigu ⇒ refus. Contrats Parent, Élève, Superadmin, Admin Pays et règles d'abonnement, d'identification et de verrouillage **inchangés**. Ouverture Web et Mobile après S1, S2, S3 puis C1. | A1, A2 |
| D2 | Archivage : **409** tant qu'une affectation active existe | Refus transactionnel `409 ROLE_HAS_ACTIVE_ASSIGNMENTS`, **aucune cascade** : révocation explicite puis archivage. Toute clé archivée ou inconnue ⇒ aucun droit (hors rôles système protégés vérifiés), y compris sur une session antérieure. Un état historique archivé démarre sans réaccorder de droit ; une ambiguïté réelle est mise en quarantaine ou refusée, jamais réparée par élargissement automatique. Tests de concurrence attribution/archivage et de non-recréation au démarrage. | S3 |
| D3 | #1200 : **extraction contrôlée** | Pas de fusion de la PR monolithique en l'état (6 en avance / 60 en retard). Garde d'archivage ⇒ S3 ; changements d'identité ⇒ C1, sans ouverture d'accès ; A1 reconstruite sur un `develop` qualifié après S1, S2, S3, C1. SECURITY-TENANT-01 intégralement préservé (`scopeSql`, gardes de provenance). #1200 reste inchangée et HOLD ; chaque extraction fait l'objet d'un mandat séparé. | S3, C1, A1 |
| D4 | Délégation : **jamais au-delà de ses propres droits** | L'acteur ne peut attribuer un rôle dont un module/action ou la **portée effective** dépasse ses droits dans l'établissement cible. Comparaison sur la matrice canonique effective (global / pays / école), capacités héritées et portée métier comprises, jamais sur des nombres de permissions ou des libellés ; fail-closed si la résolution est ambiguë. Tous les chemins d'attribution/provisionnement et toute opération de délégation exposée. Contraintes des rôles protégés, interdiction d'auto-attribution et compétences légitimes Superadmin / Admin Pays / Admin School préservées ; aucun élargissement indirect par la matrice ; toute exception plateforme explicitement bornée et testée. | S1 |
| D5 | Multirôle : **union conservée**, portée par action et par rôle porteur | Portée calculée par permission/action et par rôle actif qui la porte, dans le tenant courant (le Comptable n'élargit jamais un `Élèves:READ` porté seulement par Enseignant). Un autre rôle n'élargit une portée que s'il détient explicitement la même action avec la portée supérieure légitime. Jamais de portée déduite de l'ordre du rôle primaire, de la sélection UI ou d'un libellé. Périmètres stricts Parent/Élève et plateforme préservés. Tests lecture/écriture, Web/Mobile, refresh, combinaisons. | S2 |
| D6 | Libellés **individualisés par établissement** | Table additive `school_id`/`role_id` ; repli local > global > canonique. `SCHOOL_ADMIN` « Directeur » en A, « Proviseur » en B, sans changement de `roleKey`, de JWT d'autorisation ni de droits. Admin School gère les libellés de son établissement par **permission dédiée**, non déléguée par défaut ; Superadmin conserve le catalogue global et peut consulter/configurer les libellés d'une école en console de configuration, sans accès aux données scolaires ; Admin Pays et autres rôles : pas de modification par défaut. Rôles plateforme non renommables par une école ; profils scolaires, Parent/Élève compris, renommables localement sans changer de nature. Collisions autorisées (#861), désambiguïsation par identité canonique dans les écrans d'administration, pas d'unicité du texte. Catalogue global conservé ; rôles locaux d'école hors mandat. Libellés présents dans les DTO d'affichage sans droit de configuration ; lecture/écriture de configuration strictement isolées. | L1, L2 |

## 2. Ordre de fusion et verrou de sécurité

Ordre CTO : **S1 → S2 → S3 → C1 → A1 → A2 → L1 → L2 → N**. Aucune ouverture d'accès dynamique avant intégration et
qualification de S1, S2, S3 et C1. L1 puis L2 après C1, sans ouverture implicite. N en dernier.

```
  S1 délégation contrôlée ─► S2 portée multirôle ─► S3 archivage/révocation ─► C1 identité canonique
                                                                                      │
                     ┌──────────────── VERROU (S1+S2+S3+C1 fusionnées ET qualifiées) ─┘
                     ▼
  A1 admission Web ─► A2 admission Mobile ─► L1 libellés locaux backend/Web ─► L2 libellés locaux Mobile ─► N nettoyage
```

Règles du verrou (critères d'acceptation **de A1 et A2**, vérifiés par le relecteur et la CI) :

1. `merge-base(A1, develop)` contient les commits de fusion de S1, S2, S3 et C1 ; sinon A1 reste HOLD.
2. La suite `backend/lib/rbacProfilsSecurity.http.pg.test.js` (créée par S1, complétée par S2, S3, C1) est
   présente, exécutée par la CI de A1/A2 et verte ; elle ne peut être ni ignorée, ni marquée `skip`/`todo`, ni
   sortie de la CI.
3. A1/A2 ajoutent à cette suite les cas **profil personnalisé** : un Directeur ne peut pas attribuer un rôle
   personnalisé plus large que lui ; Enseignant + rôle personnalisé sans portée établissement explicite reste
   borné aux classes affectées ; rôle personnalisé archivé ⇒ 403 sur un jeton déjà émis.
4. **Verrouillage normal** : tests de non-régression des règles de verrouillage existantes (échecs de mot de passe
   ⇒ verrouillage au seuil actuel ; refus d'admission pour rôle non admissible ⇒ **aucun** verrouillage ni
   incrément) sur Web et Mobile.
5. **Contrôle HTTP des surcharges** : O-11/O-12 rejoués en HTTP (surcharges A/B d'un profil personnalisé : 200 en
   A, 403 en B, et inversement), surcharge pays vs établissement, surcharge retirant la lecture ⇒ refus
   d'admission.
6. **Historique des migrations qualifié avant C1** : rejeu, sur base locale jetable, des états historiques (clés
   accentuées, doublons équivalents, clés archivées, seeds démo) ; aucune réconciliation sur base réelle ; tout
   inventaire en lecture seule d'une base réelle requiert un mandat distinct.
7. **Navigation réelle Web et Expo** (navigateur et émulateur/appareil, base locale) qualifiée avant la
   **clôture du chantier** ; aucun test en préproduction ou production, aucune modification de données.
8. Tant que le verrou n'est pas levé, aucune liste statique (`ESTABLISHMENT_BACKOFFICE_ROLES`,
   `managedMobileRoles`) n'est élargie, même pour `SUPERVISOR`.

## 3. PR proposées

### S1 — P0 — Délégation contrôlée (backend) — périmètre détaillé, **non ouverte**

Objet : appliquer D4 à tous les chemins d'attribution, sans aucune modification d'admission, de libellé ni
d'identité.

Chemins couverts (relevés dans `backend/server.js` sur `develop`, à re-vérifier à l'ouverture) :

| Chemin | Contrôle à ajouter |
|---|---|
| `POST /api/backoffice/users/:userId/roles/grant` | rôle cible ⊆ droits effectifs de l'acteur dans l'établissement cible (module × action × portée) |
| `POST /api/backoffice/users`, `/users/provision`, `/users/create-teacher` | même contrôle pour le rôle initial attribué à la création |
| `PATCH /api/backoffice/users/:userId`, `POST /users/:userId/reassign-school` | pas de changement de rôle ni d'établissement qui élargisse au-delà des droits de l'acteur |
| `POST /api/backoffice/users/:userId/roles/revoke` | pas de retrait d'un rôle plus large que soi (sauf compétence plateforme bornée) |
| `GET /api/establishment-roles/assignable` (`listAssignableRolesForPrincipal`) | ne liste que les rôles attribuables au sens D4 (cohérence UI/serveur) |
| Endpoints de matrice et de surcharges (`/api/backoffice/role-permissions`, `/rbac/permissions`, `/rbac/permissions/reset`, `/rbac/roles*`) | aucun élargissement indirect : refus si l'opération donne à un rôle attribuable par l'acteur un droit que l'acteur ne détient pas |

Règles :

- Comparaison sur la matrice canonique **effective** résolue par le moteur existant (`resolveEffectivePermissions`,
  précédence établissement > pays > global, O-0..O-4), capacités héritées et portée métier comprises ; jamais
  sur des nombres de permissions ni sur des libellés.
- Refus `403 PRIVILEGE_ESCALATION` listant les couples module/action (et portées) en excédent ; fail-closed si la
  résolution est ambiguë (clé non canonique, entrée de catalogue absente ou dupliquée).
- Préservés : `AUTO_GRANT_FORBIDDEN`, `PLATFORM_ROLE_FORBIDDEN`, contraintes des rôles protégés, compétences
  légitimes Superadmin / Admin Pays / Admin School ; toute exception plateforme explicitement bornée et testée.
- Audit de chaque refus (acteur, cible, excédent) via `recordAudit`, sans secret.

Critères d'acceptation : D-5 et G-10 ⇒ 403 `PRIVILEGE_ESCALATION` ; D-7 inatteignable (D-6/D-7 rejoués : aucune
mise à jour d'année académique par la Secrétaire) ; D-3 inchangé ; Admin School conserve ses attributions
actuelles (instantané avant/après) ; Superadmin et Admin Pays inchangés ; G-11, G-12, G-13 inchangés ; V-1/V-2
(PROVISEUR seul) inchangés.

Tests bloquants : D-3..D-8, G-10..G-13, V-1/V-2 convertis en assertions HTTP sur PostgreSQL jetable ; instantané
des attributions de l'Admin School ; tentative d'élargissement indirect par la matrice ; création d'utilisateur
avec rôle excédentaire. Hors périmètre S1 : admission (A1/A2), portée multirôle (S2), archivage (S3), clé
canonique (C1), libellés (L1/L2).

### S2 — P0 — Portée multirôle par rôle porteur (backend)

- D5 : supprimer les décisions de portée par libellé : `principal.role === "Enseignant"` (5 sites, §S-03) et
  `SCHOOL_WIDE_STUDENT_READ_ROLES` / `SCHOOL_WIDE_CLASS_READ_ROLES` ; portée d'une action = portées des rôles
  actifs **qui portent cette action** dans le tenant courant ; union conservée.
- Critères : M-3 et M-4 ⇒ liste limitée aux classes affectées (ou 403 « aucune classe affectée ») ; M-1, M-2
  inchangés ; V-3/V-4 (Enseignant + Préfet) inchangés en lecture (Préfet porte `Élèves:READ` établissement) ;
  Préfet, Proviseur, Directeur, Secrétaire, Admin School : liste complète inchangée ; Parent/Élève : P-* inchangés.
- Tests bloquants : M-1..M-4, V-3/V-4, P-*-5/6/6b/6c, écriture de notes en multirôle (`teacherNotesWriteAccess`,
  Enseignant + Préfet hors classe affectée), Web et Mobile, refresh.

### S3 — P0 — Archivage et révocation (backend)

- D2 : 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` transactionnel (garde extraite de #1200, `establishmentRolesArchiveGuard`,
  avec l'index partiel non unique qui sert son comptage) ; pas de cascade.
- Moteur : clé archivée ou absente du catalogue actif ⇒ aucun droit (hors rôles système protégés vérifiés),
  relue à chaque requête, y compris pour un jeton émis avant l'archivage.
- Démarrage : un état historique archivé ne bloque pas le boot et ne recrée/réaccorde rien ; ambiguïté réelle ⇒
  quarantaine ou refus explicite.
- Critères : C-ARCH-2 ⇒ 409 ou `after: []` ; C-BOOT-1 ⇒ démarrage OK sans réaccord ; jeton antérieur ⇒ 403 ;
  test de concurrence attribution/archivage (deux transactions) ; non-recréation au démarrage.

### C1 — P0 — Identité canonique et matrice (backend)

- Clé canonique unique (RC-04) ; libellé de session = `role_name` (RC-03) ; création de rôle atomique catalogue +
  grants (RC-05). Changements d'identité extraits de #1200 (`equivalentRoleKeys`, `notAlreadyHeldEquivalentSql`,
  `assertCatalogRoleStillGrantable`) **sans** la partie admission, en conservant `${scope}` (SECURITY-TENANT-01).
- Prérequis : historique des migrations qualifié (§2 règle 6) ; inventaire et réconciliation contrôlée des
  doublons équivalents, que l'index partiel non unique **n'empêche pas**.
- Critères : C-ACC-3 ⇒ clés identiques ; C-CONSPED-ENGINE et C-SUPERVISEUR-ENGINE ⇒ permissions déclarées ;
  instantané des droits des 12 rôles natifs identique à `develop`.

### A1 — P0 fonctionnel, VERROUILLÉE — Admission Web dynamique + navigation Web

- D1 pour `SUPERVISOR`, rôles personnalisés et multirôles ; navigation par permissions (RC-10). Reconstruite sur
  `develop` qualifié (D3), sans reprise monolithique de #1200.
- Critères : B-NAT-WEB-SUPERVISOR, C-*-WEB, B-MULTI-WEB-TEACHER+SUPERVISOR ⇒ 200 ; rôle sans lecture ⇒ 403 ; rôle
  archivé/inconnu/ambigu ⇒ 403 ; règles §2 (verrouillage normal, surcharges HTTP) respectées.

### A2 — P0 fonctionnel, VERROUILLÉE — Admission Mobile natif

- `/identify` et `/login` dynamiques (RC-02), slug générique pour rôle personnalisé, identité Mobile alignée
  (RC-11), `roleLabelFromMobileRole` complet (RC-13), message identify non énumérant (S-07).
- Critères : identify/login 200 pour Surveillant, Directeur adjoint, Superviseur ; refresh Mobile réel identique au
  login (B-NAT-MREFRESH-*, y compris stabilité du claim Comptable) ; verrouillage normal inchangé et aucun
  verrouillage sur refus de rôle ; surcharges HTTP.

### L1 / L2 — P1 — Libellés locaux (backend + Web, puis Mobile)

- D6 : table additive (`TARGET-ARCHITECTURE.md` §2), permission dédiée `Libellés des rôles:READ/UPDATE` (Admin
  School, non déléguée par défaut), console Superadmin, propagation DTO ; L2 : jointure Mobile et instantané hors
  ligne. Après C1, sans aucune décision d'autorisation sur le libellé ni ouverture implicite.
- Critères : A « Directeur », B « Proviseur » pour `SCHOOL_ADMIN` ; réinitialisation ⇒ libellé global ; B ne lit ni
  n'écrit les libellés de A ; Admin Pays ⇒ 403 en écriture ; rôles plateforme non renommables ; JWT et instantané
  des droits inchangés ; collision `SCHOOL_ADMIN`/`PRINCIPAL` = « Directeur » acceptée et désambiguïsée.

### N — P2 — Nettoyage

Rôles démo hors carte live (RC-16), `assertBackOfficeReader` mort, `normalizePlatformRole("")` fail-closed (S-06),
`CONTACT_MANAGER_ROLES` (S-05), menus serveur par permissions (RC-17), `packages/auth` (RC-18), parité Élève Web (S-08).

## 4. #1200 — analyse des conflits avec `develop` (aucune modification de la PR)

| Élément | Valeur |
|---|---|
| Tête #1200 | `a6a189fa43aa693dbc18816bb1b84ce109cc94e2` (DRAFT) |
| Base déclarée / merge-base | `05329844e67b1d8fc23ac8ca75cbf4c03a5e3cda` |
| `develop` | `5fe03152c882bf204782326df39eabc48f721c34` (analyse refaite après la fusion de #1215 ; résultat identique à celle sur `8f17f00`) |
| Écart | 60 commits de `develop` absents de #1200 ; 6 commits propres à #1200 |
| GitHub | `mergeable: false`, `mergeable_state: dirty` (relevé sur `8f17f00`) ; recalcul en cours (`null`, `unknown`) au relevé sur `5fe0315` |
| Méthode | `git merge-tree --write-tree origin/develop <tête #1200>` (aucune écriture dans la PR ni dans `develop`) |

Conflits textuels : **1 fichier, 1 zone**.

| Fichier | Zone | `develop` | #1200 | Résolution proposée |
|---|---|---|---|---|
| `backend/db/userRolesSchema.js` | `seedDeterministicUserRolesSql` (clause `WHERE`) | `ef7b6bc` (#1219, SECURITY-TENANT-01) : paramètre `scopeSql`, borne le seed démo aux comptes dont il est la provenance | ajoute `AND notAlreadyHeldEquivalentSql(...)` (pas de recréation d'une clé équivalente) | Conserver les deux clauses : `notExplicitlyRevoked`, puis `notAlreadyHeldEquivalent`, puis `${scope}` ; vérifier aussi `missingMappedUserRolesSql` (fusion automatique, même logique) |

Fichiers modifiés des deux côtés, fusion automatique sans conflit, **revue sémantique requise** :

| Fichier | `develop` | #1200 | Point de vigilance |
|---|---|---|---|
| `backend/db/postgresRepository.js` | +459/−179 (SECURITY-TENANT-01 : provenance, init) | +3 : création de l'index normalisé après `STUDENT_ROLE_LOCK_TRIGGER_SQL` | Ordre d'init conservé (l. 750-752 de l'arbre fusionné). L'index `idx_user_roles_active_normalized_key` est un **index partiel non unique** (`CREATE INDEX IF NOT EXISTS … ON user_roles (somafrik_normalize_role_code(role_key)) WHERE status = 'active' AND revoked_at IS NULL`) : il accélère le comptage des affectations actives de la garde d'archivage, mais **n'empêche pas** les doublons équivalents ; ceux-ci restent à inventorier et réconcilier de façon contrôlée (C1) |
| `backend/server.js` | +9 | +29 : `resolveDynamicWebRoleAccess`, `attachCustomRoleReadScope` sur `/api/classes`, `/api/classes/:code/students`, `/api/students` | `customRoleReadScope` ouvre la liste complète de l'établissement à tout rôle personnalisé lisant `students`/`classes` : acceptable seulement si la portée « établissement » du rôle personnalisé est explicite (D5) ; à rejouer avec M-3/M-4 version personnalisée |
| `package.json` | +1 script | +1 script | Aucun conflit ; vérifier l'affectation du nouveau test HTTP (942 lignes) aux shards CI (`scripts/ci-fast-01.test.js`, modifié par #1215 fusionnée : équilibre des shards PostgreSQL) |

Conflits fonctionnels avec le présent plan :

1. #1200 ouvre l'admission Web des profils personnalisés **sans** S1 (délégation) ni S2 (portée multirôle) :
   fusionnée seule, elle rendrait D-7 reproductible avec un rôle personnalisé et M-3 avec Enseignant + rôle
   personnalisé. ⇒ **ne pas fusionner avant S1–S3** (verrou §2).
2. #1200 recouvre C1 (clé canonique, index), une partie de S3 (garde d'archivage 409) et A1 (admission Web).
   Plan d'extraction contrôlée (D3), chaque extraction sur mandat séparé, #1200 inchangée et HOLD :
   garde d'archivage + index partiel ⇒ S3 ; `equivalentRoleKeys` / `notAlreadyHeldEquivalentSql` /
   `assertCatalogRoleStillGrantable` ⇒ C1 sans ouverture d'accès ; `customRoleWebAccess`,
   `resolveDynamicWebRoleAccess`, `attachCustomRoleReadScope` ⇒ **non repris tels quels**, A1 reconstruite après
   S1–S3 et C1 (la portée « établissement » de `customRoleReadScope` doit suivre D5).
3. #1200 ne traite pas : Mobile (A2), délégation (S1), portée multirôle (S2), libellés par établissement (L1/L2).
4. Toute réintégration préserve SECURITY-TENANT-01 : paramètre `scopeSql` et clause `${scope}` du seed
   déterministe, gardes de provenance des comptes démo (#1219) ; aucune extraction ne retire ni ne contourne ces
   gardes.
5. Les tests de #1200 n'ont pas été exécutés dans cet audit (la PR n'est pas modifiée et sa fusion simulée n'a
   pas été construite).

## 5. Risques de régression

| Zone | Risque | Garde |
|---|---|---|
| S1 sur l'Admin School | Perte d'attributions légitimes si sa matrice ne couvre pas un rôle attribuable | Instantané des attributions avant/après ; Admin School ⊇ rôles d'établissement natifs |
| S2 sur les rôles de direction | Perte de lecture établissement | Instantané des listes `/students`, `/classes` par rôle natif |
| S2 sur Parent/Élève | Perte d'accès aux enfants | P-*-5/6b en test bloquant |
| C1 sur les clés accentuées existantes | Perte de droits | Inventaire RO + réconciliation idempotente |
| A1/A2 | Ouverture avant sécurité | Verrou §2 |
| Mobile hors ligne | Instantané de droits périmé | Invalidation à la reconnexion |
