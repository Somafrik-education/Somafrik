# PEDAGO-PROGRESSION-01 / PR 3 — Notifications de progression pédagogique

Issue #1226 · socle backend #1228 · cible `develop` · **Draft — aucun merge autonome**.

Aucun nouveau système de notifications : l'infrastructure Communications C4 existante est réutilisée
(`communication_event_outbox` → `processOneEvent` / `drainOutbox` → `communication_notifications` +
`notification_recipients` → `dispatchProcessedEvents` / `communicationChannelFanout` → Expo Push).

## 1. Événements et destinataires

| Événement du journal (#1228) | Type C4 | Clé (`event_key`) | Politique Lot I | Destinataires (revérifiés à la distribution) |
|---|---|---|---|---|
| `chapter_started` | `pedagogy.chapter.started` | `pedagogy.chapter.started:<chapitre>:<cycle>` | `PEDAGO_CHAPTER_STARTED` | Parents liés (autorité canonique), élève lui-même |
| `chapter_completed` | `pedagogy.chapter.completed` | `pedagogy.chapter.completed:<chapitre>:<cycle>` | `PEDAGO_CHAPTER_COMPLETED` | Parents liés, élève — « 100 % déclaré, distinct d'une validation » |
| `submitted` | `pedagogy.progress.submitted` | `pedagogy.progress.submitted:<événement>` | `PEDAGO_PROGRESS_SUBMITTED` | Valideurs habilités (`pedagogical_progress_validation:create` sur le cours), auto-validation exclue sauf paramétrage de classe |
| `validated` | `pedagogy.progress.validated` | `pedagogy.progress.validated:<événement>` | `PEDAGO_PROGRESS_VALIDATED` | Enseignants affectés + soumetteur ; familles **seulement si l'établissement l'active (désactivé par défaut)** |
| `correction_requested` | `pedagogy.progress.correction_requested` | `…:<événement>` | `PEDAGO_CORRECTION_REQUESTED` | Enseignants affectés + soumetteur (sans le motif) |
| `chapter_reopened` | `pedagogy.chapter.reopened` | `pedagogy.chapter.reopened:<événement>` | `PEDAGO_CHAPTER_REOPENED` | Enseignants affectés ; valideurs si une validation ou une soumission a été révoquée (sans le motif) |

Jamais notifiés : changement de pourcentage (`progress_declared`), création de programme / chapitre,
auteur de l'action, parents non liés ou relation révoquée, comptes désactivés, autres établissements,
Superadmin et Admin Pays (refus `PLATFORM_DENIED` de `buildActor`, même avec un rôle d'établissement),
élèves hors période d'inscription vérifiable (transfert clos ou sans preuve).

Un parent de plusieurs enfants de la même classe reçoit **une** notification par événement ;
`recipient_context.studentIds` liste ses enfants concernés, exposés au seul destinataire sous
`concernedStudentIds` (API C4 `list` / `get`).

## 2. Canaux et contenu

- IN_APP + PUSH (Expo) par défaut, sous réserve de la politique établissement et des préférences
  utilisateur. EMAIL interdit (politique `allowedChannels`, refus 400 à l'écriture, contrainte
  PostgreSQL `school_notification_settings_pedago_channel_chk`, dispatcher `["PUSH"]`). Aucun SMS ni WhatsApp.
- Textes courts en français, clé de traduction `pedago.notification.*` + paramètres dans `metadata`.
  Aucune note interne, aucun motif. Écran verrouillé : texte Push générique existant (`pushSafeCopy`).
- Correction C4 nécessaire : le fan-out du worker lisait préférences et politique sur un store sans
  `one`/`all` (valeurs par défaut : tout ouvert). Il lit désormais via la liaison SQL du store
  (`policyQueryable`), comme l'adaptateur de livraison : la désactivation Push d'un utilisateur est respectée.

## 3. Atomicité, idempotence, reprise

- L'outbox est écrite dans la transaction de la mutation (`transition`) : rollback ⇒ aucun événement.
- `event_key` = `notification_key` stable du socle, `ON CONFLICT DO NOTHING` ; le rejeu client
  (`clientMutationId`) retourne avant toute écriture ; `notification_recipients` a pour clé
  (notification, utilisateur) ; un traitement interrompu (`processing` périmé > 2 min) est repris.
- Le transport Push externe n'est **pas** exactly-once (une livraison peut être réessayée).
- Aucun envoi rétroactif : seules les mutations postérieures au déploiement produisent des événements.

## 4. Décisions de politique documentées

- **Mode « validée uniquement »** (`families_validated_only`) : les notifications familles de début
  et de fin sont **supprimées** (pas différées), évaluées au moment de la distribution. Le personnel
  reste notifié. La notification de validation aux familles reste l'option établissement.
- **Module désactivé** (établissement ou classe) au moment de la distribution : événement traité sans
  destinataire, **jamais** redistribué après réactivation (aucune fuite).
- **État périmé** : fin d'un cycle rouvert avant distribution, soumission déjà décidée ou invalidée,
  chapitre archivé, programme inactif ⇒ supprimés.
- **Réouverture / cycles** : la réouverture notifie le personnel ; aucun nouveau « démarrage » ; la
  fin du nouveau cycle a sa propre clé et notifie de nouveau les familles.

## 5. Navigation — branchement sur les écrans de la PR 2 (#1232, fusionnée)

Cible stockée (inchangée) : `{ type: "pedagogical_progress", chapterId, programId, schoolCourseId, classId }`.
La destination est **calculée côté serveur pour chaque destinataire** à partir de
`notification_recipients.recipient_context` (`pedagogicalProgressNotificationNav.pedagoRecipientNavigation`),
au moment de la lecture interne (`list` / `get` / `markRead`) et de la livraison Push (`ensureDelivery`).
Aucune nouvelle table, aucun nouveau canal : seul le contrat C4 existant est enrichi.

| Contexte destinataire | `view` | Identifiants ajoutés | Web | Mobile natif |
|---|---|---|---|---|
| `role: "validator"` (soumission, réouverture) | `validation` | — | `/progression-pedagogique/validation?chapterId=` | `ValidationDetail { chapterId }` |
| `role: "teacher"` (validation, correction) | `course` | `schoolCourseId` (UUID requis) | `/progression-pedagogique/cours/:schoolCourseId?chapterId=` | `ChapterProgress { chapterId, schoolCourseId }` |
| `kinds` ∋ `parent` | `family` | `studentId` = premier enfant concerné (ordre stable) | `/journal-de-classe?studentId=&chapterId=` | `ClassJournal { studentId, chapterId }` |
| `kinds` ∋ `student` | `student` | `studentId` de l'élève | `/journal-de-classe?studentId=&chapterId=` | `ClassJournal { studentId, chapterId }` |
| autre / contexte invalide | — | cible vide `{}` | message générique | aucune navigation |

Sécurité de la destination :
- `TARGET_RESOURCES.pedagogical_progress` couvre aussi `studentId` (table `students`) : un identifiant
  d'un autre établissement vide la cible (`sanitizeNavigationTargets`, test PR3-PG-14).
- Push : `data.view` n'est transmis que s'il appartient à la liste fermée ; identifiants UUID uniquement ;
  texte générique `pushSafeCopy` (aucune donnée scolaire sur l'écran verrouillé, PR3-PG-13, PR3-U-09).
- Droits effectifs revérifiés à l'ouverture :
  - Web : `pedagoNotificationAccess` (validation → `pedagogicalValidation`, cours → `pedagogicalProgress`,
    famille / élève → `classJournal`) ; droit retiré ⇒ « Cette ressource n'est plus accessible avec vos
    droits actuels. », aucune navigation. La page journal refuse un `studentId` non rattaché
    (« Élève non rattaché »), sans repli silencieux ni appel API.
  - Mobile : `canAccessPedagoRoute` ⇒ `access_revoked` (retour Accueil, aucun marquage lu) ;
    `ClassJournal` exige `linkedFamilyStudentId` ⇒ `parent_scope` ; établissement différent ⇒ `school_mismatch`.
  - Les écrans rechargent toujours par `/api/v2/pedagogical-progress` (affectations, rattachement,
    établissement revérifiés par le backend). Jamais d'autorisation par lien profond.
- Sélection de l'enfant : l'enfant de la notification initialise la sélection (Web : paramètre d'URL ;
  Mobile : paramètre de route, mécanisme P1-01 `usePedagoFamilyTarget`) ; le sélecteur reste ensuite
  maître. Aucune sélection globale (`selectStudent`) n'est modifiée par l'ouverture d'un Push.
- Le registre provisoire `PENDING_DESTINATIONS` (Web) et la destination `PedagogicalProgress` (Mobile)
  sont supprimés.

### Matrice de parité Web / Mobile — ouverture d'une notification pédagogique

| Cas | Web | Mobile | Test |
|---|---|---|---|
| Valideur → file de validation du chapitre | ✅ | ✅ | WEB-01/02 · NAV-01/03 · PG-13 |
| Enseignant → progression du chapitre dans le cours | ✅ | ✅ | WEB-01/02 · NAV-01/03 · PG-13 |
| Parent → journal de l'enfant concerné | ✅ | ✅ | WEB-01/02 · NAV-03/06 · PG-13 |
| Élève → son journal | ✅ | ✅ | WEB-01/02 · NAV-03 · PG-13 |
| Droit retiré après réception | refus explicite | `access_revoked` | WEB-03 · NAV-04 |
| Enfant non (plus) rattaché | « Élève non rattaché » | `parent_scope` | ClassJournal isolation · NAV-05 |
| Autre établissement | cible vidée | cible vidée / `school_mismatch` | PG-14 · NAV-07 |
| Cible vidée ou invalide | message générique | aucune navigation | WEB-04 · NAV-02 · U-08 |
| Enfant présélectionné puis sélecteur maître | ✅ | ✅ (P1-01) | ClassJournal isolation · NAV-06 |
| Six événements de bout en bout | ✅ | ✅ (Push `data.view`) | WEB-02 · PG-13 |
| Session obsolète : droits locaux présents, accès retiré côté serveur | refus (relecture `get` / `markRead`) | `access_revoked` (relecture `GET /:id`) | WEB-06 · NAV-09 · PG-15 |
| Relecture serveur en échec (404 / 403 / réseau) | refus | refus | WEB-07 · NAV-10 |
| Destination servie par le serveur prioritaire sur la ligne / le Push | ✅ | ✅ | WEB-08 · NAV-11 |
| Ouverture pédagogique sans relecture serveur | impossible | impossible (`access_revoked`) | WEB-02 · NAV-08 |

## 6. Activation

`SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION` reste fermé ; aucune activation en préproduction ou production.

## 7. Scénario de recette — classe pilote (après merge PR 3 et autorisation CTO)

1. Superadmin : activer le module pour l'établissement pilote et une classe ; politique par défaut.
2. Enseignant : démarrer un chapitre ⇒ parent lié (Web + Expo) reçoit « Nouveau chapitre commencé » ;
   parent de deux enfants de la classe : une seule notification ; parent non lié : rien.
3. Changer le pourcentage deux fois ⇒ aucune notification.
4. Terminer ⇒ « Chapitre terminé … déclaration, distincte d'une validation ».
5. Soumettre ⇒ Proviseur (valideur) notifié, ouvre l'élément soumis.
6. Valider ⇒ enseignant notifié ; familles non notifiées (défaut).
7. Rouvrir avec motif ⇒ valideurs notifiés sans motif ; terminer de nouveau ⇒ familles notifiées (cycle 2).
8. Révoquer la relation d'un parent puis ouvrir une ancienne notification ⇒ ressource indisponible.
9. Passer en « validée uniquement » ⇒ plus de début / fin aux familles.
10. Désactiver la classe, produire un événement, réactiver ⇒ aucune notification tardive.
11. Couper le Push d'un parent ⇒ notification interne seulement.

## 8. Vérifications de la finalisation (base `develop` `8c244cf`)

- Rebase de la PR 3 sur `develop` après fusion de #1232 : sans conflit ; les quatre correctifs P1 de
  #1232 (sélection enfant, isolation des réponses, isolation de l'outbox, immutabilité du rejeu) sont
  intacts (aucun fichier P1 modifié hors `ClassJournalPage.tsx`, où le contrôleur P1 et la garde
  `scopeKey` sont conservés tels quels).
- PostgreSQL réel : `pedagogicalProgressNotifications.pg.test.js` 14/14 (dont PR3-PG-13 chaîne complète
  événement → outbox → notification → destination interne et Push pour les six événements, avec
  déduplication au second passage, et PR3-PG-14 isolation inter-établissements de `studentId`).
- Unitaires : `pedagogicalProgressNotifications.test.js` 9/9 ; non-régression C4 (37 fichiers
  `communication*` / `notification*` / red tests) sans échec ; `communicationsNavigationContract.red`
  lit désormais le discriminant dans le module de navigation (contrôle inchangé).
- Web : suite complète 346 fichiers / 1998 tests ; Mobile : `tsc`, `test:push-notifications`,
  `pedagogicalProgressNotificationNav` 7/7 et gardes (`verify:pedago-progression-screens`,
  `verify:school-setup-lot4-red` — périmètre L4-09 non élargi, `verify:mobile-network-resilience`,
  `verify:finance-web-mobile-convergence`, `test:parent-labels-safe-02`, `verify:student-card-qr`).
- Aucun Push envoyé à de vrais utilisateurs : client Push enregistreur dans tous les tests.

## 9. Correctifs du contrôle CTO (HEAD contrôlé `1b84b72`)

### P1-01 — Isolation intégrale des destinations et identifiants
- `sanitizeNavigationTargets` contrôle désormais aussi `concernedStudentIds`, de façon **stricte** : un
  identifiant n'est servi que s'il désigne un élève existant de l'établissement (une requête par page) ;
  sinon il est retiré, et le champ disparaît s'il ne reste rien.
- Push : `createPushTargetGuard` applique, **juste avant l'envoi**, la même règle d'établissement à la cible
  de toute notification C4 (identifiant étranger ⇒ cible retirée du Push, notification générique). Les
  autres événements C4 gardent leur cible quand elle est conforme (contrôle identique à la lecture interne).
- Contexte mixte (enfant légitime + enfant étranger trié en premier) : l'enfant étranger est écarté par la
  réautorisation (`authorizeStudent`, même établissement) avant le calcul de la destination ; la
  destination désigne l'enfant légitime (PR3-PG-14 : réponse complète liste / détail / lu et payload Push).

### P1-02 — Réautorisation après distribution
- `reauthorizePedagoRecipients` réutilise les fonctions canoniques du module : `buildActor` (rôles vivants,
  droits par rôle), `authorizeCourse` (valideur : `VALIDATION.CREATE` ; enseignant : `PROGRESS.READ` avec
  affectation), `authorizeStudent` (rattachement Parent–Élève / identité élève, même établissement),
  réglages établissement et classe (module), mode « validée uniquement » (démarrage / fin pour les familles).
- Appliquée à chaque lecture C4 (`list`, `get`, `markRead`) et à chaque Push avant envoi.
  - Accès partiellement conservé (parent de deux enfants, un détaché) : contexte réduit, destination et
    `concernedStudentIds` recalculés sur les seuls accès valides.
  - Accès perdu : notification toujours listée mais **masquée** (`accessRevoked: true`, titre et texte
    génériques, `metadataSafe` vide, aucune source, aucun élève, cible vide ⇒ non ouvrable) ; Push non
    envoyé (`skipped: access_revoked`). Toute erreur ⇒ refus.
- Web : une notification pédagogique s'ouvre uniquement sur la version relue au serveur (`markRead` si non
  lue, sinon `get`) ; `accessRevoked` ou échec serveur ⇒ message « Cette ressource n'est plus accessible
  avec vos droits actuels. », aucune navigation ; la ligne locale est remplacée par la version masquée.
- Mobile : `openNotificationWithServerCheck` (Push et centre in-app) relit `GET /internal-notifications/:id`
  avant toute ouverture d'un écran pédagogique ; `openResolvedNotification` refuse un écran pédagogique
  non vérifié (`access_revoked`). La destination servie par le serveur prime sur le Push ; une vue
  différente, un accès perdu ou une erreur ⇒ refus, accueil (Push) ou maintien sur place (centre), aucun
  marquage lu. Le pointeur de notification n'est jamais un droit.

### Preuves RED → GREEN
- RED (avant correctifs) : PR3-PG-14 « élève étranger présent dans la liste », PR3-PG-15 « accès perdu non
  signalé », PR3-PG-16 « Push envoyé au parent révoqué » ; Web : 16 échecs (relecture serveur absente) ;
  Mobile : `openNotificationWithServerCheck` inexistant.
- GREEN : PG `pedagogicalProgressNotifications.pg.test.js` 16/16 (trois passages) ; unitaires pédago 11/11 ;
  non-régression C4 (37 fichiers + red tests) 0 échec ; Web 346 fichiers / 2006 tests ; Mobile `tsc`,
  nav pédago 11/11, 17 suites notifications / Push et gardes OK.
- Quatre P1 de #1232 préservés : aucun fichier P1 modifié.


## Correctifs CTO résiduels — Push seul et marquage lu

- Le mode `purpose=pedago-push-open` des points d'accès existants GET / PATCH read est limité aux notifications pédagogiques d'un destinataire du tenant authentifié ayant une livraison PUSH envoyée, le canal PUSH encore autorisé et les droits pédagogiques actuels. Il ne renvoie que `id`, `schoolCode`, la cible sanitizée et, pour le PATCH, `readAt` ; aucun texte ni métadonnée IN_APP. Le GET ordinaire conserve le filtre IN_APP.
- Le marquage interne vérifie les droits et la cible avant UPDATE/audit ; le Web relit avant de demander le marquage. La réautorisation après UPDATE empêche de valider une transaction si le droit a été perdu.
- Mobile relit la session active lorsque la réponse arrive ; une session remplacée ne déclenche ni navigation ni marquage. Le chemin de démarrage à froid (`AppNavigator.onReady`) utilise aussi une référence vivante, pas la session capturée. Les centres Web et Mobile refusent les réponses après démontage de l'écran.
- Régressions ajoutées : PR3-PG-17/18, PR3-WEB-09, PEDAGO-NAV-12/13. Web-08 adapté au GET préalable.
- Replay local isolé du service JavaScript (adaptateurs SQL, politique et RBAC simulés) : 5 refus/échecs sur le code précédent, 7/7 scénarios verts sur le correctif (Push seul école/utilisateur, envoi absent, autre compte/tenant, marquage autorisé, refus après révocation Push et IN_APP). Ce replay ne constitue pas un test PostgreSQL réel.
- L'environnement CTO ne fournit pas de clone authentifié ni PostgreSQL ; les suites réelles doivent être validées par CI. Aucun Push réel, aucun changement de verrou, aucun merge.

