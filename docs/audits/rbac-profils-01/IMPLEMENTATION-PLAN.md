# RBAC-PROFILS-01 — Plan de correction (révision 2)

> Aucune de ces PR n'est ouverte. Ouverture **uniquement après validation CTO**. Chaque PR : DRAFT / HOLD,
> base `develop`, revue indépendante, aucun déploiement, aucune migration exécutée hors base locale jetable.

Changement de fond par rapport à la révision 1 : la délégation excessive (S-01) et le contournement multirôle
(S-03) sont **P0 sécurité**, prouvés par opération métier (D-7, M-3, M-4). Le plan est réordonné pour
qu'**aucune PR ouvrant l'accès dynamique aux profils ne puisse être fusionnée tant qu'une escalade ou un
contournement de restriction métier subsiste** (§2).

## 1. Arbitrages CTO D1 à D6

Le texte des arbitrages D1–D6 ne figure ni dans la demande de révision ni sur GitHub (#1234, #1200) à la date de
livraison. Sont intégrés ci-dessous : les décisions **explicites** de la revue CTO (reclassement P0, verrou
d'ouverture, #1200 inchangée) et, pour le reste, la recommandation de l'audit, marquée « à confirmer ». Une
PR dépendant d'un arbitrage « à confirmer » ne sera pas ouverte avant confirmation.

| # | Question | Décision intégrée | Source | Statut | PR bloquées |
|---|---|---|---|---|---|
| D1 | Admission Web/Mobile : critère dynamique ou liste blanche administrable | Critère dynamique fail-closed : rôle actif dans l'établissement + catalogue actif + au moins une permission de lecture ; **ouverture verrouillée derrière S1–S3** | Recommandation ; verrou = revue CTO | Critère : **à confirmer** ; verrou : **décidé** | A1, A2 |
| D2 | Archivage d'un rôle attribué | Refus 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` ; un rôle archivé ou absent du catalogue ne produit aucun droit ; démarrage tolérant | Recommandation (#1200 implémente le 409) | **À confirmer** (409 vs cascade) ; « aucun droit » : exigence de sécurité | S3 |
| D3 | Sort de #1200 | Inchangée, HOLD ; conflits analysés (§4) ; ne peut pas être fusionnée en l'état car elle ouvre l'admission Web avant S1–S3 ; réutilisable comme base de C1 + A1 après rebase | Revue CTO (analyse sans modification) ; base = recommandation | Gel : **décidé** ; réutilisation : **à confirmer** | C1, A1 |
| D4 | Règle de délégation | `permissions(rôle attribué, établissement) ⊆ permissions effectives(attributeur, établissement)`, sur la matrice effective (globale + pays + établissement) ; s'applique aux rôles natifs et personnalisés, à l'attribution et à la modification de matrice | Revue CTO (P0) + recommandation | P0 : **décidé** ; formule : **à confirmer** | S1 |
| D5 | Multirôle | Union des rôles conservée ; la **portée** de chaque permission est celle du rôle qui la porte (permission Enseignant ⇒ classes affectées) ; plus aucune portée déduite du libellé primaire ni d'une liste de libellés | Revue CTO (P0) + recommandation | P0 : **décidé** ; union vs rôle exclusif : **à confirmer** | S2 |
| D6 | Libellés par établissement | Table additive `school_role_labels` ; renommage par l'Admin School de l'établissement (+ Superadmin en lecture) ; unicité du libellé dans l'établissement ; aucune décision d'autorisation sur le libellé | Recommandation (`TARGET-ARCHITECTURE.md`) | **À confirmer** | L1, L2 |

## 2. Ordre de fusion et verrou de sécurité

```
Phase S — sécurité (aucune ouverture d'accès)        Phase C — identité          Phase A — ouverture d'accès (VERROUILLÉE)
  S1 délégation contrôlée  (P0) ─────────────┐
  S2 portée multirôle      (P0) ─────────────┼──►  C1 clé canonique  ──►  A1 admission Web dynamique ──► A2 admission Mobile
  S3 archivé/inconnu = 0 droit, 409, boot (P0)┘        + matrice                                              │
                                                                                                             ▼
                                                     Phase L — libellés : L1 backend+Web ──► L2 Mobile     Phase N — nettoyage (P2)
```

Règles du verrou (critères d'acceptation **de A1 et A2**, vérifiés par le relecteur et la CI) :

1. `merge-base(A1, develop)` contient les commits de fusion de S1, S2, S3 et C1 ; sinon A1 reste HOLD.
2. La suite `backend/lib/rbacProfilsSecurity.http.pg.test.js` (créée par S1, complétée par S2, S3) est présente,
   exécutée par la CI de A1/A2 et verte ; elle ne peut être ni ignorée, ni marquée `skip`/`todo`, ni sortie de la CI.
3. La PR A1 ajoute à cette suite les cas **profil personnalisé** : un Directeur ne peut pas attribuer un rôle
   personnalisé plus large que lui ; Enseignant + rôle personnalisé sans portée établissement explicite reste
   borné aux classes affectées ; rôle personnalisé archivé ⇒ 403 sur un jeton déjà émis.
4. Tant que le verrou n'est pas levé, aucune liste statique (`ESTABLISHMENT_BACKOFFICE_ROLES`,
   `managedMobileRoles`) n'est élargie, même pour `SUPERVISOR`.

## 3. PR proposées

### S1 — P0 — Délégation contrôlée (backend)

- `assertGrantableRole` / `grantRole` : comparaison des permissions effectives (D4) ; refus
  `403 PRIVILEGE_ESCALATION` listant les permissions en excédent. Même contrôle sur `revokeRole` (pas de retrait
  d'un rôle plus large que soi) et sur tout endpoint de matrice ouvert à un non-Superadmin.
- Critères : D-5 et G-10 ⇒ 403 ; D-7 inatteignable ; Admin School conserve ses attributions actuelles (matrice ⊆
  Admin School) ; Superadmin inchangé ; G-11, G-12, G-13 inchangés.
- Tests bloquants : D-3..D-8 et G-10..G-13 convertis en assertions ; instantané des attributions de l'Admin School.

### S2 — P0 — Portée multirôle par rôle porteur (backend)

- Supprimer les décisions de portée par libellé : `principal.role === "Enseignant"` (5 sites, §S-03) et
  `SCHOOL_WIDE_STUDENT_READ_ROLES` / `SCHOOL_WIDE_CLASS_READ_ROLES` ; portée = union des portées des rôles **qui
  portent la permission exigée par la route**.
- Critères : M-3 et M-4 ⇒ 403 « aucune classe affectée » (ou liste limitée aux classes affectées) ; M-1, M-2 inchangés ;
  Préfet, Proviseur, Directeur, Secrétaire, Admin School : liste complète inchangée ; Parent/Élève : P-* inchangés.
- Tests bloquants : M-1..M-4, P-*-5/6/6b/6c, TEACHER+PREFET_ETUDES (écriture de notes hors classe), écriture de
  notes `teacherNotesWriteAccess` en multirôle.

### S3 — P0 — Rôle archivé ou inconnu sans droit ; archivage ; démarrage (backend)

- Moteur : clé absente du catalogue actif ⇒ aucun droit (hors rôles système protégés) ; relu à chaque requête.
- Archivage : 409 si attribué (D2) ; démarrage tolérant (`USER_ROLES_MIGRATION_AMBIGUOUS` ne bloque plus pour une
  clé catalogue archivée) ; garde reprise de #1200 (`establishmentRolesArchiveGuard`).
- Critères : C-ARCH-2 ⇒ `after: []` (ou archivage 409) ; C-BOOT-1 ⇒ démarrage OK ; jeton émis avant archivage ⇒ 403.

### C1 — P0 — Identité canonique et matrice (backend)

- Clé canonique unique `upper(normalizeRoleCode)` (RC-04) ; libellé de session = `role_name` (RC-03) ; création
  de rôle atomique catalogue + grants (RC-05).
- **Migration** : index d'expression de #1200 ; script d'inventaire **lecture seule** des clés accentuées ;
  réconciliation écrite seulement après revue CTO de l'inventaire préprod (procédure RO #1218).
- Critères : C-ACC-3 ⇒ clés identiques ; C-CONSPED-ENGINE et C-SUPERVISEUR-ENGINE ⇒ permissions déclarées ;
  instantané des droits des 12 rôles natifs identique à `develop`.

### A1 — P0 fonctionnel, VERROUILLÉE — Admission Web dynamique + navigation Web

- Admission (D1) pour `SUPERVISOR`, rôles personnalisés et multirôles ; navigation par permissions (RC-10).
  Base possible : partie admission de #1200 après rebase (§4).
- Critères : B-NAT-WEB-SUPERVISOR, C-*-WEB, B-MULTI-WEB-TEACHER+SUPERVISOR ⇒ 200 ; rôle sans lecture ⇒ 403 ; O-11/O-12
  rejoués **en HTTP** (surcharges A/B d'un profil personnalisé) ; verrou §2 respecté.

### A2 — P0 fonctionnel, VERROUILLÉE — Admission Mobile natif

- `/identify` et `/login` dynamiques (RC-02), slug générique pour rôle personnalisé, identité Mobile alignée
  (RC-11), `roleLabelFromMobileRole` complet (RC-13), message identify non énumérant (S-07).
- Critères : identify/login 200 pour Surveillant, Directeur adjoint, Superviseur ; refresh Mobile réel identique au
  login (B-NAT-MREFRESH-*) ; aucun verrouillage de compte sur refus de rôle.

### L1 / L2 — P1 — Libellés par établissement (backend + Web, puis Mobile)

- Migration additive `school_role_labels` (`TARGET-ARCHITECTURE.md` §2), API, propagation ; L2 : jointure Mobile
  et instantané hors ligne. Indépendant du verrou (aucune décision d'autorisation), mais après C1 (clé canonique).
- Critères : A « Directeur », B « Proviseur » pour `SCHOOL_ADMIN` ; réinitialisation ⇒ libellé global ; B ne lit ni
  n'écrit les libellés de A ; JWT et instantané des droits inchangés.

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
| `backend/db/postgresRepository.js` | +459/−179 (SECURITY-TENANT-01 : provenance, init) | +3 : création de l'index normalisé après `STUDENT_ROLE_LOCK_TRIGGER_SQL` | Ordre d'init conservé (l. 750-752 de l'arbre fusionné) ; l'index unique peut échouer sur une base contenant déjà des doublons équivalents : inventaire RO préalable (C1) |
| `backend/server.js` | +9 | +29 : `resolveDynamicWebRoleAccess`, `attachCustomRoleReadScope` sur `/api/classes`, `/api/classes/:code/students`, `/api/students` | `customRoleReadScope` ouvre la liste complète de l'établissement à tout rôle personnalisé lisant `students`/`classes` : acceptable seulement si la portée « établissement » du rôle personnalisé est explicite (D5) ; à rejouer avec M-3/M-4 version personnalisée |
| `package.json` | +1 script | +1 script | Aucun conflit ; vérifier l'affectation du nouveau test HTTP (942 lignes) aux shards CI (`scripts/ci-fast-01.test.js`, modifié par #1215 fusionnée : équilibre des shards PostgreSQL) |

Conflits fonctionnels avec le présent plan :

1. #1200 ouvre l'admission Web des profils personnalisés **sans** S1 (délégation) ni S2 (portée multirôle) :
   fusionnée seule, elle rendrait D-7 reproductible avec un rôle personnalisé et M-3 avec Enseignant + rôle
   personnalisé. ⇒ **ne pas fusionner avant S1–S3** (verrou §2).
2. #1200 recouvre C1 (clé canonique, index), une partie de S3 (garde d'archivage 409) et A1 (admission Web).
   Découpage recommandé après validation CTO : extraire C1 + garde d'archivage dans une PR sans ouverture
   d'accès ; conserver la partie admission pour A1.
3. #1200 ne traite pas : Mobile (A2), délégation (S1), portée multirôle (S2), libellés par établissement (L1/L2).
4. Les tests de #1200 n'ont pas été exécutés dans cet audit (la PR n'est pas modifiée et sa fusion simulée n'a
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
