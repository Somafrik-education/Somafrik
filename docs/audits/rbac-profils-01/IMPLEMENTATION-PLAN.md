# RBAC-PROFILS-01 — Plan de correction proposé

> Aucune de ces PR n'est ouverte. Ouverture **uniquement après validation CTO**. Chaque PR : DRAFT / HOLD,
> base `develop`, revue indépendante, aucun déploiement, aucune migration exécutée hors base jetable.

## 1. Décisions préalables (CTO)

| # | Décision | Bloque |
|---|---|---|
| D1 | Critère d'admission Web/Mobile dynamique (recommandé) | PR1, PR2 |
| D2 | Archivage d'un rôle attribué : 409 (recommandé, déjà dans #1200) ou cascade | PR1 |
| D3 | Sort de #1200 : base de PR1 après rebase sur `8f17f00` et revue indépendante (recommandé) | PR1 |
| D4 | Règle de délégation (matrice effective) | PR3 |
| D5 | Multirôle : union + restrictions par détention (recommandé) ou rôle exclusif | PR4 |
| D6 | Libellés locaux : acteurs, rôles concernés, jeton dédié | PR5, PR6 |

## 2. Découpage

```
PR1 (backend identité + Web)  ──►  PR2 (Mobile admission)  ──►  PR6 (Mobile libellés locaux)
   │                                                           ▲
   ├──►  PR3 (délégation)                                      │
   ├──►  PR4 (périmètre multirôle)                             │
   └──►  PR5 (libellés par établissement, backend + Web) ──────┘
PR7 (nettoyage listes statiques / démo) après PR1..PR6
```

### PR1 — P0 — Identité canonique, admission Web, archivage (backend + Web)

Base recommandée : #1200 rebasée.

- Clé canonique unique (`upper(normalizeRoleCode)`) pour attribution, matrice, sessions, moteur (RC-04).
- `toRoleLabel` d'une clé personnalisée = `role_name` catalogue (RC-03), sans jamais servir à l'autorisation.
- Admission Web dynamique fail-closed (RC-01), y compris `SUPERVISOR` et multirôle `TEACHER+SUPERVISOR`.
- Création atomique catalogue + grants, ou conversion des permissions de création (RC-05).
- Moteur : clé absente du catalogue actif ⇒ aucun droit (S-02).
- Garde d'archivage + démarrage tolérant (RC-06).
- Navigation Web pilotée par permissions pour un rôle école non listé (RC-10).
- **Migration** : index d'expression (#1200 `20261123_user_roles_active_normalized_key_index.sql`) ; script
  **d'inventaire en lecture seule** des `user_roles.role_key` accentuées/dupliquées ; réconciliation écrite
  seulement après revue CTO sur l'inventaire préprod (#1218).

Critères d'acceptation (HTTP réel, PostgreSQL jetable) :

| ID | Scénario | Attendu |
|---|---|---|
| PR1-A1 | Surveillant natif `POST /backoffice/login` | 200, `roleKeys:["SUPERVISOR"]`, permissions = matrice |
| PR1-A2 | Directeur adjoint, Superviseur, Conseiller pédagogique créés puis attribués par API | 200 Web ; droits = permissions déclarées |
| PR1-A3 | `TEACHER+SUPERVISOR` Web | 200 ; restrictions Enseignant conservées (cf. PR4-A1 si PR4 non fusionnée : test marqué bloquant) |
| PR1-A4 | Rôle sans aucun droit de lecture | 403 explicite, aucun JWT |
| PR1-A5 | Archivage d'un rôle attribué | 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` (ou cascade selon D2) ; redémarrage OK |
| PR1-A6 | Rôle archivé par SQL direct (état hérité) | aucun droit, démarrage OK |
| PR1-A7 | Libellé démo « Directeur adjoint » de `data.js` | **jamais** hérité par un rôle personnalisé homonyme |
| PR1-A8 | Superadmin / Admin Pays | aucun changement ; G-7, G-9 toujours 403 |
| PR1-A9 | Instantané des droits Admin School, Enseignant, Parent, Proviseur, Directeur, Préfet, Secrétaire, Comptable | identique à `develop` |

Tests bloquants : banc `docs/audits/rbac-profils-01/repro` converti en test `*.http.pg.test.js` (les statuts FAIL
du présent audit deviennent des assertions PASS) ; SEC-AUTH-05 ; usersTenant ; finance live RBAC ; mobileSync.

### PR2 — P0 — Admission Mobile natif (backend `/identify`, `/login` + Expo)

- Remplacer `managedMobileRoles` par l'admission dynamique (RC-02) ; `identify` renvoie la liste des rôles
  admissibles `{roleKey, effectiveLabel, slug}`.
- Slug générique (`school_role`) pour un rôle personnalisé ; `supervisor` émis pour `SUPERVISOR`.
- Mobile : clé `DIRECTEUR_ADJOINT` (supprimer l'alias `ADJOINT`), coque d'accueil par permissions pour un rôle
  inconnu, onglets par permissions (RC-11).
- `roleLabelFromMobileRole` complet ou supprimé (RC-13).
- Aucun changement de mot de passe/PIN : même politique que les autres rôles staff (PIN ou mot de passe).

Critères : identify 200 + login 200 pour Surveillant, Directeur adjoint, Superviseur ; JWT `role` = libellé
canonique (jamais slug) ; refresh identique au login ; multirôle : choix du rôle proposé si plusieurs
admissibles ; pas de verrouillage de compte sur refus de rôle (refus ≠ échec de mot de passe).
Tests bloquants : tests Mobile `mobileCanonicalRoleIdentity`, `roleHomeConfig`, `roleLabelsMobile01`,
nouveau test Expo d'admission ; banc HTTP PR1 étendu au Mobile.

### PR3 — P1 — Délégation contrôlée

- `grantRole` : `grants(rôle cible) ⊆ grants effectifs(attributeur)` dans l'établissement (S-01).
- Erreur `403 PRIVILEGE_ESCALATION` avec le module/action en cause.
- Critères : G-10 → 403 ; Admin School conserve ses attributions actuelles ; Superadmin inchangé.

### PR4 — P1 — Périmètre multirôle par détention

- Remplacer `principal.role === "Enseignant"` par la détention du rôle dans l'établissement (S-03),
  fichiers listés dans `SECURITY-ANALYSIS.md` §S-03.
- Critères : `TEACHER+SUPERVISOR`, `TEACHER+PREFET_ETUDES`, `TEACHER+rôle personnalisé` : saisie de notes limitée
  aux classes affectées ; lectures école ouvertes uniquement par un grant explicite de l'autre rôle.

### PR5 — P1 — Libellés par établissement (backend + Web)

- Migration additive `school_role_labels` (cf. `TARGET-ARCHITECTURE.md` §2.1), API §2.3, propagation §2.4.
- Critères : A renomme `SCHOOL_ADMIN` « Directeur », B « Proviseur » : chaque école voit son libellé (login,
  identify, utilisateurs, messages) ; réinitialisation ⇒ libellé global ; B ne lit ni n'écrit les libellés de A
  (403/404) ; JWT inchangé ; aucune décision d'autorisation modifiée (instantané des droits identique).
- Migration : jouée sur base jetable, rollback `DROP TABLE school_role_labels` documenté ; **aucune exécution
  Render/Supabase** sans GO CTO.

### PR6 — P1 — Libellés locaux Mobile natif

- Jointure Mobile sur `/api/school/role-labels`, instantané hors ligne, invalidation au retour en ligne.

### PR7 — P2 — Nettoyage

- Retirer les rôles démo de `rolePermissionsForLiveRbac` (RC-16) ; supprimer `assertBackOfficeReader` mort ;
  `normalizePlatformRole("")` fail-closed (S-06) ; `CONTACT_MANAGER_ROLES` → matrice (S-05) ; menus serveur par
  permissions (RC-17) ; alignement `packages/auth` (RC-18) ; message identify non énumérant (S-07).

## 3. Risques de régression

| Zone | Risque | Garde |
|---|---|---|
| Comptes legacy sans `user_roles` | Perte d'accès si l'admission exige `user_roles` | Conserver le statut `legacy` de `liveRoleState` |
| Clés accentuées existantes | Perte de droits après normalisation | Inventaire RO préalable + réconciliation idempotente |
| Enseignants multirôles | Changement de périmètre | PR4 avant tout ajout de `SUPERVISOR` au chemin Web si D5 ≠ union |
| Mobile hors ligne | Instantané de droits périmé | `offlinePermissionsSnapshot` invalidé à la reconnexion |
| Démarrage préprod | Échec `USER_ROLES_MIGRATION_AMBIGUOUS` existant | Diagnostic RO avant déploiement PR1 |
