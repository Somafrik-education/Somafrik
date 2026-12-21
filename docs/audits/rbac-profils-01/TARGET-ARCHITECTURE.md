# RBAC-PROFILS-01 — Architecture cible (LOT E et socle des correctifs)

Architecture **additive**, sans migration exécutée dans ce PR0, alignée sur les arbitrages CTO **D1–D6 décidés**
([commentaire officiel](https://github.com/Somafrik-education/Somafrik/pull/1234#issuecomment-7921475174), qui fait
foi ; synthèse §7). Toute migration sera livrée dans une PR dédiée, mandatée séparément, rejouée sur PostgreSQL
jetable ; aucune intervention sur une base réelle sans mandat.

## 1. Historique du renommage (PR #861, #872, #873, #874, #1183)

| PR | Fusion | Apport | Limite constatée |
|---|---|---|---|
| #861 ADMIN-02B | 2026-10-01 | `establishment_roles.display_label` nullable, non unique ; `effectiveLabel = trim(display_label) ‖ role_name` ; endpoints Superadmin `PATCH/POST reset/GET` | **Global** : une seule valeur par rôle pour toute la plateforme |
| #872 ROLE-LABELS-API-01 | 2026-10-04 | Contrat DTO `effectiveRoleLabel`, `effectiveRoleLabels[]` ; index request-scoped (`roleDisplayLabels.js`) ; libellés Messages | L'index est chargé sans dimension établissement (`SELECT role_code, role_name, display_label FROM establishment_roles`) |
| #873 ROLE-LABELS-WEB-01 | 2026-10-04 | Web consomme `effectiveRoleLabel` ; liste attribuable autoritaire | Idem |
| #874 ROLE-LABELS-MOBILE-01 | 2026-10-04 | Mobile joint `GET /api/backoffice/rbac/role-display-labels` par `roleKey` | Idem ; Mobile maintient sa propre table `ROLE_KEY_LABELS` de repli |
| #1183 | 2026-11-17 | Création Admin School fiable avec rôle canonique (Web) | Hors renommage |

Invariant conservé par toutes ces PR et à préserver : **le libellé est DISPLAY ONLY** ; l'identité est
`roleKey` ; aucun `toRoleKey(displayLabel)`.

Preuve de la limite : renommage `PREFET_ETUDES → « Censeur »` visible dans les écoles A et B [E-1..E-3]. Le JWT
garde `role = "Préfet des études"` (correct : pas d'autorisation par libellé).

## 2. Modèle cible des libellés par établissement

### 2.1 Schéma additif

```sql
-- Migration proposée (NON exécutée) : 2027MMDD_school_role_labels.sql
CREATE TABLE IF NOT EXISTS school_role_labels (
  school_id     UUID        NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  role_id       UUID        NOT NULL REFERENCES establishment_roles(id) ON DELETE CASCADE,
  display_label TEXT        NOT NULL CHECK (btrim(display_label) <> '' AND char_length(display_label) <= 80),
  updated_by    UUID        NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_school_role_labels_school ON school_role_labels (school_id);
```

- `role_id` (FK) plutôt que `role_code` texte : un renommage du code ne casse rien, la suppression d'un rôle
  supprime ses libellés.
- **Aucune modification** de `establishment_roles`, `user_roles`, `role_module_permissions` ni des JWT.
- Compatibilité : table vide ⇒ comportement strictement identique à aujourd'hui.

### 2.2 Résolution

```
effectiveLabel(schoolId, roleKey) =
    school_role_labels.display_label (school_id = schoolId vérifié)
  ‖ establishment_roles.display_label            (libellé global ADMIN-02B)
  ‖ establishment_roles.role_name                (libellé catalogue)
```

- `schoolId` = établissement **canonique vérifié** de la session (`req.principal.schoolId` après
  `requireAuth`/SEC-TENANT-02), jamais un paramètre client.
- Sessions plateforme (`schoolCode = "*"`) : libellé global uniquement, sauf vue explicite d'un établissement
  (Superadmin lisant la configuration d'une école ⇒ index de cette école).
- Index chargé par requête et par établissement (`Map<schoolId, Map<roleKey, contract>>`), même mécanisme
  `AsyncLocalStorage` que `roleDisplayLabels.js`, **sans cache process** (fidèle à ADMIN-02B).
- Contrat DTO étendu : `{ roleKey, defaultLabel, globalLabel, schoolLabel, effectiveLabel, labelSource:
  "school"|"global"|"default" }`.

### 2.3 API

| Méthode | Route | Portée | Permission |
|---|---|---|---|
| GET | `/api/school/role-labels` | établissement de la session | permission dédiée `Libellés des rôles:READ` |
| PUT | `/api/school/role-labels/:roleKey` `{displayLabel}` | idem | permission dédiée `Libellés des rôles:UPDATE` |
| DELETE | `/api/school/role-labels/:roleKey` | idem — **réinitialisation** (retour au global) | idem |
| GET / PUT / DELETE | `/api/backoffice/schools/:schoolId/role-labels[/:roleKey]` | Superadmin, console de configuration d'une école | rôle `SUPER_ADMIN` ; aucune donnée scolaire exposée (G-7 inchangé) |

Règles (D6) :

1. Permission dédiée accordée à `SCHOOL_ADMIN` de son établissement, **non déléguée par défaut** (absente de la
   matrice des autres rôles ; toute attribution ultérieure soumise à S1). Admin Pays et autres rôles : aucune
   modification par défaut.
2. `:roleKey` résolu contre le catalogue **actif** ; `SUPER_ADMIN`, `COUNTRY_ADMIN` : **non renommables par une
   école**. Les profils scolaires, **y compris `PARENT` et `STUDENT`**, peuvent recevoir un libellé local sans
   changer de nature.
3. `SCHOOL_ADMIN` : « Directeur » en A, « Proviseur » en B, sans changement de `roleKey`, de JWT d'autorisation
   ni de droits.
4. Chaîne vide ⇒ 400 (la réinitialisation passe par `DELETE`, contrat explicite).
5. Audit `ROLE_SCHOOL_LABEL_UPDATE` / `ROLE_SCHOOL_LABEL_RESET` (ancien/nouveau libellé, `roleKey`, `schoolId`,
   acteur) via `recordAudit` dans la même transaction.
6. **Pas d'unicité du texte affiché** : collisions autorisées conformément à #861 (`SCHOOL_ADMIN` = Directeur,
   `PRINCIPAL` = Directeur) ; les écrans d'administration (attribution, matrice, libellés) désambiguïsent par
   l'identité canonique (`roleKey` / nom catalogue).
7. Les libellés locaux sont inclus dans les DTO nécessaires à l'affichage des utilisateurs concernés (liste
   d'utilisateurs, messages, session) **sans exiger de droit de configuration** ; seules les routes de
   configuration exigent la permission dédiée, strictement isolées par établissement.
8. Catalogue des rôles **global conservé** ; rôles personnalisés propres à une école : **hors mandat**.

### 2.4 Propagation

| Surface | Point d'injection | Remarque |
|---|---|---|
| `POST /api/backoffice/login`, `POST /api/login` | `sendAuthenticatedResponse` (`server.js:7418`) : décoration `user` après émission du JWT | Index de l'établissement de connexion |
| `POST /api/identify` | `decorateIdentifyRole` | Établissement issu du code saisi, validé par `assertSchoolCanConnect` |
| `POST /api/auth/refresh` / `GET /api/auth/effective-permissions` | ajouter `effectiveRoleLabels` à la réponse | Permet au client de rafraîchir sans reconnexion |
| Utilisateurs, attribution, assignable-roles | `decorateUserWithRoleDisplay` / `listAssignableRolesForPrincipal` | Index de l'établissement cible |
| Messages, annonces, notifications (`senderRoleLabel`, `roleLabel`) | décoration existante #872 | Libellé de l'établissement **de l'expéditeur** pour un fil interne ; diffusion système : global |
| Bulletins / PDF (signataires) | à inventorier | Ne pas figer un libellé local dans un document déjà émis (identité officielle figée, cf. BULLETIN-CLASSE-01) |
| Web | `effectiveRoleLabel(s)` déjà consommés (#873) | Supprimer les replis locaux par libellé |
| Mobile natif | remplacer la jointure `GET /api/backoffice/rbac/role-display-labels` par `GET /api/school/role-labels` | Repli `ROLE_KEY_LABELS` conservé pour le hors-ligne, marqué « défaut » |
| Hors ligne Mobile | instantané `offlinePermissionsSnapshot` | Ajouter les libellés à l'instantané, invalidés au retour en ligne |

**Interdits** : libellé dans le JWT ; libellé dans `toRoleKey` ; libellé comme clé de cache d'autorisation ;
comparaison `principal.role === <libellé>` dans du code nouveau.

## 3. Identité canonique des rôles (socle RC-01…RC-06)

1. **Une seule fonction de clé** pour catalogue, attribution, matrice, sessions : `canonicalRoleKey(x) =
   upper(normalizeRoleCode(x))` (sans accents). Les rôles système conservent leur clé actuelle.
   Migration additive de réconciliation des `user_roles.role_key` accentuées (à inventorier en lecture seule
   avant toute écriture ; plan de retour arrière).
2. **Libellé de session** = `effectiveLabel` (affichage) ; **libellé d'autorisation** supprimé au profit de
   `roleKeys`. `toRoleLabel(cléInconnue)` renvoie le `role_name` catalogue, jamais la clé.
3. **Admission Web/Mobile dynamique fail-closed (D1)** : pour un profil scolaire interne, compte actif,
   établissement admissible, rôle détenu actif, présent une seule fois au catalogue canonique actif, et au moins
   une permission effective de lecture d'un module exposé sur le canal. Aucune liste blanche statique, aucune
   décision sur un libellé ; tout rôle inconnu, archivé, hors périmètre ou ambigu est refusé. Contrats
   spécifiques Parent, Élève, Superadmin, Admin Pays, règles d'abonnement, d'identification et de verrouillage
   inchangés. Mobile : `identify` renvoie la liste des rôles admissibles `[{roleKey, effectiveLabel, slug}]`.
   Ouverture conditionnée à S1, S2, S3 puis C1.
4. **Moteur** : une clé sans entrée **active** au catalogue est retirée (sauf rôles système protégés) ;
   permissions de création converties en grants `role_module_permissions` (ou création atomique catalogue +
   matrice).
5. **Archivage (D2)** : refus transactionnel `409 ROLE_HAS_ACTIVE_ASSIGNMENTS` tant qu'une affectation active
   existe ; **pas de cascade** : révoquer explicitement, puis archiver. Toute clé archivée ou inconnue est sans
   droit (hors rôles système protégés vérifiés), y compris pour une session antérieure. Un état historique
   archivé permet le démarrage sans réaccorder de droit ; une ambiguïté réelle est mise en quarantaine ou
   refusée, jamais réparée par élargissement automatique. Concurrence grant/archive et non-recréation au
   démarrage couvertes par des tests.
6. **Délégation (D4)** : l'acteur ne peut attribuer un rôle dont un module/action **ou la portée effective**
   dépasse ses propres droits dans l'établissement cible ; comparaison sur la matrice canonique effective
   (global / pays / école, capacités héritées et portée métier comprises), jamais sur des nombres de permissions
   ni des libellés ; fail-closed si la résolution est ambiguë ; appliquée à tous les chemins
   d'attribution/provisionnement et de délégation, sans élargissement indirect par la matrice.
7. **Portée multirôle (D5)** : union des droits conservée ; la portée est calculée **par action et par rôle actif
   qui porte la permission**, dans le tenant courant ; un autre rôle n'élargit une portée que s'il porte
   explicitement la même action avec la portée supérieure légitime. Jamais de portée déduite du rôle primaire,
   de la sélection UI ou du libellé. Périmètres stricts Parent/Élève et plateforme préservés.

## 4. Qui peut faire quoi (cible arbitrée)

| Action | Superadmin | Admin Pays | Admin School | Autres profils école |
|---|---|---|---|---|
| Créer / archiver un rôle catalogue | oui (archivage : 409 si affecté, D2) | non | non (rôles locaux hors mandat) | non |
| Configurer la matrice globale | oui | non | non | non |
| Surcharge matrice pays / établissement | oui | non | non (O-5 : 403) | non |
| Libellé global (ADMIN-02B) | oui | non | non | non |
| Libellé local (école) | consultation et configuration (console de configuration, sans données scolaires) | non | **oui**, permission dédiée | non par défaut |
| Attribuer un rôle | compétences plateforme existantes, bornées et testées | compétences existantes, bornées et testées | rôles école, **dans la limite de ses droits (D4)** | si permission d'attribution, **dans la limite de ses droits (D4)** |

## 5. Compatibilité

- Comptes existants : clés système inchangées ; JWT inchangés ; sessions en cours valides.
- Libellés globaux existants conservés comme niveau 2 du repli.
- Clients Web/Mobile anciens : continuent de lire `effectiveRoleLabel` (valeur désormais locale) sans
  modification ; le nouveau champ `labelSource` est optionnel.

## 6. Risques

| Risque | Parade |
|---|---|
| Fuite inter-établissements de libellés | `schoolId` vérifié serveur ; test bloquant A≠B |
| Confusion libellé local = libellé d'un autre rôle | Clé technique visible dans les écrans d'administration |
| Libellé local figé dans un document officiel | Instantané à l'émission (bulletins), pas de réécriture rétroactive |
| Cache Mobile hors ligne périmé | Invalidation au retour en ligne, repli global |

## 7. Arbitrages CTO D1–D6 (décidés)

Source : [commentaire officiel du CTO sur #1234](https://github.com/Somafrik-education/Somafrik/pull/1234#issuecomment-7921475174),
qui fait foi ; détail opérationnel dans `IMPLEMENTATION-PLAN.md` §1.

| # | Décision | Section |
|---|---|---|
| D1 | Admission dynamique fail-closed (rôle actif, catalogue canonique actif, permission effective de lecture) ; pas de liste blanche ni de libellé ; ouverture après S1–S3 puis C1 | §3 point 3 |
| D2 | Archivage : 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS`, pas de cascade ; aucun droit résiduel ; démarrage sans réaccord | §3 point 5 |
| D3 | #1200 : extraction contrôlée (garde d'archivage → S3, identité → C1), A1 reconstruite sur `develop` qualifié ; #1200 inchangée et HOLD ; SECURITY-TENANT-01 préservé | `IMPLEMENTATION-PLAN.md` §4 |
| D4 | Délégation : ni module/action ni portée supérieurs aux siens, matrice canonique effective, fail-closed | §3 point 6 |
| D5 | Union conservée ; portée par action et par rôle porteur | §3 point 7 |
| D6 | Libellés locaux additifs, fallback local > global > canonique, permission dédiée, Superadmin en console, pas d'unicité du texte, Parent/Élève renommables, catalogue global conservé | §2 |

Les surcharges RBAC par pays/établissement existantes (`role_module_permissions.scope_type`) sont isolées et
prioritaires dans l'ordre établissement > pays > global (O-0..O-4) : les libellés locaux suivent la même
hiérarchie (établissement > global > canonique).
