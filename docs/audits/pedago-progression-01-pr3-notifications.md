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

## 5. Navigation et contrat partagé avec la PR 2

Cible unique : `{ type: "pedagogical_progress", chapterId, programId, schoolCourseId, classId }`
(`TARGET_RESOURCES` : identifiants d'un autre établissement ⇒ cible vidée par `sanitizeNavigationTargets`).

Écran choisi par rôle, livré par la PR 2 :

| Rôle | Écran | Données |
|---|---|---|
| Parent | journal de classe de l'enfant | `studentId` ∈ `concernedStudentIds`, `classId`, `chapterId` |
| Élève | son journal | `chapterId` |
| Enseignant / personnel | programme du cours | `schoolCourseId`, `chapterId` |
| Valideur | élément soumis (file de validation) | `chapterId` |

L'écran recharge par l'API `/api/v2/pedagogical-progress` (revérification des droits) ; un refus
affiche « ressource indisponible ». Jamais d'autorisation par lien profond.

État en PR 3 (avant intégration PR 2) :
- Web : registre séparé `PENDING_DESTINATIONS` ; `resolveNotificationDestination` renvoie `null`
  (aucune route), message « Cette notification sera consultable lorsque l'écran de progression
  pédagogique sera disponible. ». Cible vidée ⇒ message générique existant.
- Mobile : destination `PedagogicalProgress` allowlistée ; non enregistrée dans le navigateur ⇒
  `route_unavailable` (ni navigation, ni marquage lu). Établissement différent ⇒ `school_mismatch`.

Branchement final (après merge PR 2 puis synchronisation de PR 3 avec develop) : déplacer
`pedagogical_progress` de `PENDING_DESTINATIONS` vers `DESTINATIONS` (Web) avec la route PR 2, et
enregistrer l'écran `PedagogicalProgress` (Mobile) ; le contrat de deep-link Web exigera alors la page réelle.

## 6. Activation

`SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION` reste fermé ; aucune activation en préproduction ou production.

## 7. Scénario de recette — classe pilote (après merges PR 2 + PR 3 et autorisation CTO)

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
