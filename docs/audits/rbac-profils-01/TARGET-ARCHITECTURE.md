# RBAC-PROFILS-01 — Architecture cible (LOT E et socle des correctifs)

Proposition **additive**, sans migration exécutée dans ce PR0. Toute migration sera livrée dans une PR dédiée,
validée par le CTO, rejouée sur PostgreSQL jetable puis préproduction.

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
| GET | `/api/school/role-labels` | établissement de la session | `Paramètres Établissement:READ` |
| PUT | `/api/school/role-labels/:roleKey` `{displayLabel}` | idem | `Paramètres Établissement:UPDATE` (nouveau jeton dédié proposé : `Libellés des rôles:UPDATE`) |
| DELETE | `/api/school/role-labels/:roleKey` | idem — **réinitialisation** (retour au global) | idem |
| GET | `/api/backoffice/schools/:schoolId/role-labels` | Superadmin, lecture | `ALL_PRIVILEGES` (lecture de configuration, pas de donnée personnelle) |

Règles :

1. `:roleKey` résolu contre le catalogue **actif** ; refus des rôles `PARENT`/`STUDENT` ? → arbitrage CTO (ils
   sont affichés aux familles, un libellé local peut être souhaité).
2. `SUPER_ADMIN`, `COUNTRY_ADMIN` : **non renommables par une école** (libellés plateforme).
3. `SCHOOL_ADMIN` : renommable localement (cas du mandat : « Directeur » ici, « Proviseur » là).
4. Chaîne vide ⇒ 400 (la réinitialisation passe par `DELETE`, contrat explicite).
5. Audit `ROLE_SCHOOL_LABEL_UPDATE` / `ROLE_SCHOOL_LABEL_RESET` (ancien/nouveau libellé, `roleKey`, `schoolId`,
   acteur) via `recordAudit` dans la même transaction.
6. Collision : un libellé local identique au `role_name` d'un autre rôle est **accepté** (règle #861) mais l'UI
   l'affiche avec la clé technique dans les écrans d'administration (attribution, matrice) pour lever
   l'ambiguïté.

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
3. **Admission Web/Mobile dynamique** (remplace L1/L2) : un compte est admis si, dans l'établissement de
   connexion, il détient ≥ 1 rôle actif, présent une fois au catalogue actif, de portée `school`, et portant ≥ 1
   droit de lecture sur un module exposé par le canal. Superadmin/Admin Pays : chemins existants inchangés.
   Mobile : `identify` renvoie la liste des rôles admissibles `[{roleKey, effectiveLabel, slug}]`.
4. **Moteur** : une clé sans entrée **active** au catalogue est retirée (sauf rôles système protégés) ;
   permissions de création converties en grants `role_module_permissions` (ou création atomique catalogue +
   matrice).
5. **Archivage** : garde transactionnelle (409 si affectations actives) **ou** révocation en cascade + invalidation
   des sessions — arbitrage CTO. Le contrôle de démarrage `USER_ROLES_MIGRATION_AMBIGUOUS` doit tolérer un rôle
   archivé (journaliser, ne pas bloquer le boot) ou la garde doit rendre l'état inatteignable.
6. **Délégation** : `grantRole` vérifie `grants(rôle cible, établissement) ⊆ grants effectifs(attributeur,
   établissement)` module par module et action par action.

## 4. Qui peut faire quoi (proposition)

| Action | Superadmin | Admin Pays | Admin School | Autres profils école |
|---|---|---|---|---|
| Créer / archiver un rôle catalogue | oui | non | non (arbitrage : rôles locaux ?) | non |
| Configurer la matrice globale | oui | non | non | non |
| Surcharge matrice par établissement | oui | non | arbitrage (dans la limite de ses propres droits) | non |
| Libellé global (ADMIN-02B) | oui | non | non | non |
| Libellé local (école) | lecture | non | **oui** | non, sauf jeton dédié |
| Attribuer un rôle | `COUNTRY_ADMIN`/`SCHOOL_ADMIN` | `SCHOOL_ADMIN` (validation Superadmin) | rôles école, **dans la limite de ses droits** | si `Utilisateurs:UPDATE`, **dans la limite de ses droits** |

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

## 7. Arbitrages CTO requis

1. Critère d'admission Web/Mobile : dynamique (proposé) ou liste blanche administrable ?
2. Archivage d'un rôle attribué : refus 409 (#1200) ou cascade ?
3. Libellé local : Admin School seul, ou jeton dédié délégable ? Parent/Élève renommables localement ?
4. Rôles personnalisés **propres à un établissement** (colonne `establishment_roles.school_id` nullable) : à
   ouvrir maintenant ou plus tard ? (Non requis par le mandat ; impacte l'unicité `role_code`.)
5. Multirôle : union des droits (actuel) ou rôle actif exclusif par session (sélecteur Web/Mobile) ?
6. Délégation : contrôle sur la matrice effective (proposé) ou sur `establishment_role_delegation_permissions` ?

Révision 2 : correspondance avec `IMPLEMENTATION-PLAN.md` §1 — question 1 ↔ D1, 2 ↔ D2, 3 ↔ D6, 5 ↔ D5,
6 ↔ D4 ; la question 4 reste hors plan. Les surcharges RBAC par pays/établissement existantes
(`role_module_permissions.scope_type`) sont isolées et prioritaires dans l'ordre établissement > pays > global
(O-0..O-4) : le modèle des libellés locaux peut s'aligner sur cette même hiérarchie.
