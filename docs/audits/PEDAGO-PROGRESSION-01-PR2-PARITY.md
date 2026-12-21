# PEDAGO-PROGRESSION-01 — PR 2 : matrice de parité Web / Mobile natif

Périmètre : écrans Web et Mobile du module « Progression pédagogique », branchés sur l'API PR 1
(`/api/v2/pedagogical-progress`, mergée dans `develop`). Le verrou `SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION`
reste fermé : aucune activation, et l'écran de paramétrage s'affiche en lecture seule tant que le serveur
renvoie `activationAllowed: false`.

Mention imposée (LOT 0 §8), présente sur chaque écran Web et Mobile :
« **Couverture du programme** — ne mesure ni les résultats ni la maîtrise des élèves. »
Le chiffre principal est la progression **validée**. La progression **déclarée par l'enseignant** est
secondaire et toujours libellée. Le mode « Familles : progression validée uniquement » masque la donnée déclarée.

## 1. Fonctions

| Fonction | Web | Mobile natif | Contrôle partagé |
|---|---|---|---|
| Paramétrage du module par établissement (activation, familles « validée uniquement ») | `/parametres/progression-pedagogique` (onglet « Paramétrage » du module) | `PedagogicalProgressSettings` (tiroir « Progression pédagogique — paramétrage », lien « Paramétrage ») | `activationAllowed=false` verrouille les deux |
| Paramétrage par classe (activation, auto-validation) | idem, une ligne par classe | idem | `expectedRowVersion` envoyé |
| Liste « Mes cours » (filtre classe, couverture validée / déclarée) | `/progression-pedagogique` | `TeacherCoursesProgress` | `progressHeadline` |
| Table des matières (création du programme, pondération, ajout, modification, archivage motivé) | `/progression-pedagogique/cours/:schoolCourseId` | `CourseProgram` + `ChapterEditSheet` | `orderChapters`, `chapterActions` |
| Réordonnancement | glisser-déposer et ↑ / ↓ | ↑ / ↓ | `moveWithinLevel`, `expectedStructureVersion` |
| Déclaration (démarrer, avancer ±5 %, terminer, soumettre, rouvrir motivé) | panneau chapitre (`?chapterId=`) | `ChapterProgress` | `chapterActions`, `clampPercent` (max 99 %) |
| Historique d'un chapitre | panneau chapitre | `ChapterProgress` | `journalSentence` |
| Validation pédagogique (avant / après, valider, demander une correction motivée, auto-validation refusée) | `/progression-pedagogique/validation?chapterId=` | `ValidationQueue` → `ValidationDetail` | `expectedProgressVersion = submittedProgressVersion` |
| Tableau de bord pédagogique (tuiles, par classe, points d'attention) | `/progression-pedagogique/tableau-de-bord` | `PedagogicalSupervision` | `buildDashboard` (agrégé côté client depuis `/courses`) |
| Journal de classe interne (public / interne, pagination) | `/progression-pedagogique/journal` | `PedagogicalSupervision` (section Journal) | `journalSentence` |
| Journal de classe Parent (choix de l'enfant) | `/journal-de-classe?studentId=&chapterId=` | `ClassJournal` (sélecteur d'enfant) → `CourseProgressDetail` | `familyStudentId` (UUID canonique uniquement) |
| Journal de classe Élève (son propre journal) | `/journal-de-classe` | `ClassJournal` | `linkedStudent` |
| Messages d'erreur métier | `pedagoErrorMessage` | `pedagoErrorMessage` | fichier identique, imposé par test |

Les fichiers `lib/pedagogicalProgress.ts` (règles d'affichage) et les types d'API sont **identiques** entre Web et
Mobile. `Mobile/src/lib/pedagogicalProgress.parity.test.ts` le vérifie.

## 2. Accès par rôle (jeton explicite, miroir serveur)

| Rôle | Mes cours / programme / journal interne | Validation | Tableau de bord | Paramétrage | Journal de classe famille |
|---|---|---|---|---|---|
| Enseignant (`Progression pédagogique:READ`) | oui (écriture selon CREATE / UPDATE / DELETE) | non | oui | non | non |
| Direction (+ `Progression pédagogique — Valider:READ/CREATE`) | oui | oui | oui | si `Paramètres Établissement:READ` | non |
| Parent | non | non | non | non | oui (ses enfants) |
| Élève | non | non | non | non | oui (lui-même) |
| Superadmin / Admin Pays / `ALL_PRIVILEGES` | refusé | refusé | refusé | refusé | refusé |

Mobile : aucun nouvel onglet flottant. L'accès se fait par le tiroir et par une carte d'accueil.
Les hubs Paramètres restent inchangés : Web (matrice SETTINGS-01) et Mobile (6 cartes, PARITY-019). Le paramétrage s'ouvre depuis le module.
Les dates s'affichent et se saisissent en JJ-MM-AAAA (`DateInput` Web, saisie JJ-MM-AAAA Mobile).

## 3. Hors ligne (Mobile, LOT 0 §14 cas 14)

| Transition | Hors ligne | Mécanisme |
|---|---|---|
| Démarrer, avancer, terminer, soumettre | **oui** | outbox `pedagogical_progress`, `clientMutationId` = `Idempotency-Key`, rejeu idempotent, une intention par **acteur + établissement + chapitre** (§12). Avant toute tentative d'envoi, la dernière saisie remplace la précédente ; après une tentative au résultat incertain, l'intention est figée et rejouée à l'identique ; une action différente en attente est bloquée |
| Rouvrir, valider, demander une correction | non (en ligne uniquement) | décision ou motif obligatoire |
| Création, modification, réordonnancement, archivage de chapitre ; paramétrage | non (en ligne uniquement en V1) | — |

Un 409 au rejeu (conflit de version, soumission périmée) est classé `conflict` et affiché dans la liste de
synchronisation (`PedagoSyncList`, modèle `OfflineRollCallSyncList`) avec « Recharger le chapitre » et
« Retirer ». Aucune résolution silencieuse. Test : `Mobile/src/lib/pedagogicalProgressOffline.test.ts`.

## 4. Contrat de navigation des notifications (PR 3, #1230)

Cible : `{type:"pedagogical_progress", chapterId, programId, schoolCourseId, classId}`.

| Destinataire | Web | Mobile |
|---|---|---|
| Parent | `/journal-de-classe?studentId=<concernedStudentIds[i]>&chapterId=` | `ClassJournal {studentId, chapterId}` |
| Élève | `/journal-de-classe?studentId=&chapterId=` | `ClassJournal {studentId, chapterId}` |
| Personnel | `/progression-pedagogique/cours/:schoolCourseId?chapterId=` | `ChapterProgress {chapterId, schoolCourseId}` |
| Validateur | `/progression-pedagogique/validation?chapterId=` | `ValidationDetail {chapterId}` |

Branchement effectué dans #1230 après le merge de PR 2 : la vue (`validation` / `course` / `family` /
`student`) et le `studentId` sont calculés côté serveur pour chaque destinataire ; les droits effectifs et le
rattachement familial sont revérifiés à l'ouverture. Matrice détaillée et tests :
`docs/audits/pedago-progression-01-pr3-notifications.md` § 5.

## 5. Captures

Données entièrement fictives (`Mobile/recette/pedagoUxFixtures.json`), réseau simulé, aucun backend, aucune
donnée réelle. Pour régénérer : `node scripts/capture-pedago-progression-ux.mjs`. Le Web est capturé à 1440 px,
le Mobile par l'entrée Expo web `SOMAFRIK_PEDAGO_UX_SMOKE_ENTRY=1` à 390 dp. Ce harnais est hors graphe de
production (pas de flag `EXPO_PUBLIC_*`).

| Écran | Web | Mobile |
|---|---|---|
| Mes cours (enseignant) | `web_01_enseignant_mes_cours.png` | `mobile_01_enseignant_mes_cours.png` |
| Table des matières + déclaration | `web_02_enseignant_table_des_matieres_declaration.png` | `mobile_02_enseignant_table_des_matieres.png`, `mobile_03_enseignant_declaration_chapitre.png` |
| Validation | `web_03_direction_validation.png` | `mobile_04_direction_file_validation.png`, `mobile_05_direction_validation_detail.png` |
| Tableau de bord | `web_04_direction_tableau_de_bord.png` | `mobile_06_direction_tableau_de_bord.png` |
| Journal interne | `web_05_direction_journal.png` | `mobile_06_direction_tableau_de_bord.png` (section Journal) |
| Paramétrage (verrouillé) | `web_06_direction_parametrage.png` | `mobile_07_direction_parametrage.png` |
| Journal de classe Parent | `web_07_parent_journal_de_classe.png` | `mobile_08_parent_journal_de_classe.png`, `mobile_09_parent_detail_matiere.png` |

Dossier : `docs/audits/evidence/pedago-pr2/`.

## 6. Vérification

`npm run verify:pedago-progression-screens` (ajouté à la CI) exécute :
- les tests Web des règles d'affichage et de la matrice des rôles ;
- les tests Web des pages : journal Parent / Élève / validée uniquement, validation et auto-validation,
  paramétrage verrouillé, déclaration +5 %, réordonnancement, lecture seule ;
- le test de navigation Parent ;
- les tests Mobile de parité, hors ligne et outbox ;
- les tests de régression des correctifs CTO P1-01 à P1-04 (§12).

## 7. Table des matières : qui peut la renseigner entièrement

Le serveur (PR 1, `authorizeCourse`) accorde le périmètre d'un cours à deux profils :
- au **personnel de l'établissement** qui détient le jeton, par exemple le préfet des études habilité, sur tous les cours de l'établissement ;
- à l'**enseignant affecté** au cours (titulaire ou affectation) qui détient le jeton, sur ses seuls cours. Un enseignant non affecté est refusé.

| Action sur la table des matières | Jeton | Web | Mobile |
|---|---|---|---|
| Créer le programme, choisir la pondération | `Progression pédagogique:CREATE` / `:UPDATE` | oui | oui |
| Ajouter un chapitre ou un sous-chapitre (titre, description, objectifs, heures, poids, dates prévues) | `:CREATE` | oui | oui |
| Modifier un chapitre | `:UPDATE` | oui | oui |
| Réordonner | `:UPDATE` | glisser-déposer, ↑ / ↓ | ↑ / ↓ |
| Archiver (motif obligatoire) | `:DELETE` | oui | oui |

Aucun jeton n'est accordé par défaut. Le Superadmin les attribue aux rôles par le RBAC existant. Les écrans ne
filtrent que sur ces jetons, jamais sur le type d'autorité : un enseignant affecté et un préfet habilité ont les
mêmes commandes. Preuve serveur : `pedagogicalProgress.http.pg.test.js`, tests « programmes : enseignant affecté
… non affecté refusé » et « table des matières : chapitres, sous-chapitres (un niveau), réordonnancement ».

## 8. Poids du chapitre, progression déclarée, progression validée

| Notion | Qui la fixe | Rôle |
|---|---|---|
| **Poids du chapitre** (`weight`, ou `plannedHours` selon la pondération) | auteur de la table des matières | Structure seulement : part du chapitre dans la couverture du programme. Ce n'est jamais une progression. Si la pondération « par heures » est demandée sans heures prévues, le calcul utilise une pondération égale et l'écran l'explique en clair. |
| **Progression déclarée** (`declaredPercent`) | enseignant (démarrer, avancer, terminer) | Déclaration de travail : secondaire, toujours libellée « Déclarée par l'enseignant ». |
| **Progression validée** (`validatedPercent`) | valideur habilité (jeton `— Valider`), jamais l'auteur sauf auto-validation autorisée par la classe | Chiffre principal ; protégée et réinitialisée seulement par une réouverture motivée tracée. |

Les deux couvertures, validée et déclarée, sont calculées séparément par le serveur avec la même pondération.
Aucune déclaration n'augmente la progression validée sans décision de validation.

## 9. Permissions, isolation des établissements, mode familial « validée uniquement »

- **Permissions** : jeton exact exigé côté serveur et côté écrans ; aucun accès implicite par `ALL_PRIVILEGES` ou `COUNTRY_PRIVILEGES` ; Superadmin et Admin Pays sont refusés. Tests : `pedagogicalProgressRbacPolicy.test.js`, `web/src/lib/pedagogicalProgress.test.ts`, `Mobile/src/lib/pedagogicalProgress.parity.test.ts`.
- **Isolation des établissements** : l'établissement vient du jeton d'accès, jamais du client. Un autre établissement est hors périmètre ou introuvable. Les clés étrangères composites intra-établissement sont en base. Tests PG : « activation établissement + classes ; autre établissement hors périmètre », « programmes : … autre établissement introuvable », « chapitres : FK composites intra-établissement », les deux « … rattachée à un autre établissement » (concurrence) et « multirôle : aucun périmètre implicitement élargi ».
- **Familles** : uniquement l'UUID canonique de l'élève ; un élève non lié renvoie 404 ; aucune note interne. Avec « validée uniquement », le serveur n'envoie pas la donnée déclarée et les écrans ne l'affichent pas. Tests PG : « famille : progression validée principale … aucune information interne », « option « progression validée uniquement » : respectée dans l'aperçu et le journal » et « élève : lecture seule de sa propre classe ». Test Web : journal Parent en mode « validée uniquement ».

Exécution locale sur PostgreSQL 16 réel, en série : 67 tests sur 67 réussis (`pedagogicalProgress.http.pg`,
`Concurrency.pg`, `Schema.pg`, `RbacPolicy`, `Workflow`, `Calculation`, `PgFixtures.guard`).

## 10. Échecs Mobile préexistants (sans lien avec cette PR)

La suite Mobile complète, exécutée en local, compte deux échecs. Ils sont identiques sur `develop`
(`c89812caafc3479e1aa2c251856b9ee13c590922`) et sur la branche de PR 2. Aucun fichier lu par ces tests n'est
modifié par la PR. Aucun n'est appelé par la CI de `develop`.

| Test | `develop` | PR 2 | Cause |
|---|---|---|---|
| `Mobile/src/lib/pariteScolariteExpandableUx.test.ts` | échec (code 1) | échec (code 1) | `AssertionError: fiche élève = destination, pas une liste à replier` (attendu `doesNotMatch /ExpandableEntityCard/`), écran Scolarité existant |
| `Mobile/src/context/AdminDataContext.hydration.red.test.tsx` | échec (code 1) | échec (code 1) | `Cannot find module '@testing-library/react'` : test « red » volontaire, exclu de `tsconfig` |

## 11. Limite des captures

Les captures Mobile sont produites par Expo Web : ce sont des preuves visuelles des écrans React Native de
production. Elles **ne remplacent pas** une recette sur appareil Android natif (clavier, retour système,
mode hors ligne réel, notifications), qui reste à faire avant activation.

## 12. Correctifs issus du contrôle CTO (P1-01 à P1-04)

Les tests de régression ont été écrits avant la correction et exécutés sur `19581a7`.
Preuves RED : `docs/audits/evidence/pedago-pr2/RED-P1-CTO.md`.

| Point | Défaut constaté (RED) | Correction | Web | Mobile | Test |
|---|---|---|---|---|---|
| P1-01 Sélection de l'enfant | Le `studentId` de route l'emportait toujours sur le StudentSwitcher (sélection B → journal de A). | La route initialise seulement l'enfant suivi (`stepFamilyRoute` : `pending` → `done`). Elle passe à `done` dès que le sélecteur est aligné, que l'utilisateur choisit un autre enfant, ou que l'identifiant n'est pas rattaché. Le StudentSwitcher est ensuite seule source de vérité. Le détail matière n'accepte qu'un élève rattaché (`linkedFamilyStudentId`). | sans objet : le sélecteur et l'URL sont une seule source (`chooseStudent` réécrit `studentId`) | `usePedagoFamilyTarget` | `pedagogicalProgressFamily.selection.test.ts` : 3 enfants, notification A puis B puis C, journal HTTP, élève X non rattaché jamais demandé |
| P1-02 Réponses asynchrones | Une page tardive de A s'ajoutait au journal de B. Une erreur tardive de A s'affichait sur B. | `createFamilyJournalController` est partagé, identique Web / Mobile. Chaque sélection (session + élève) ouvre une génération, et toute réponse d'une génération dépassée est ignorée. Données, curseur et erreur sont réinitialisés. La pagination capture l'élève et le curseur. Le détail utilise `createFamilyOverviewLoader` : vue effacée au changement de cible, à la révocation (erreur) et à la perte de focus. | `ClassJournalPage` | `ClassJournalScreen`, `CourseProgressDetailScreen` | Web `ClassJournalPage.isolation.test.tsx` (réponses différées et dans le désordre) ; Mobile `pedagogicalProgressFamily.selection.test.ts` |
| P1-03 Isolation de l'outbox | L'intention `pedago:<chapitre>` était commune à tous les comptes. B voyait la saisie de A, la remplaçait et réutilisait sa clé. | L'intention vaut `pedago:<ÉTABLISSEMENT>:<acteur>:<chapitre>`. `findActiveOutboxIntention` et `resolveOutboxIntentionKey` acceptent un périmètre facultatif. `enqueueOutbox` reçoit `scopeIntentionToSession` (opt-in) et `pendingPedagoIntention` filtre sur le compte courant. Sans ces options, le comportement des autres domaines (présences, messages, notes) est inchangé. | sans objet (pas d'outbox Web) | `pedagogicalProgressOffline.ts`, `outbox.ts` | `pedagogicalProgressOffline.isolation.test.ts` : deux enseignants sur le même chapitre et le même appareil, établissement distinct, synchronisation sous B, présences inchangées |
| P1-04 Immutabilité du rejeu | Après un envoi au résultat incertain (40 %), la saisie de 45 % remplaçait le corps sous la même clé. Le serveur répondait 409 `PEDAGO_MUTATION_REPLAY_MISMATCH`. | `sendAttempted` est marqué avant l'envoi immédiat, et `processOutbox` incrémente `attemptCount`. Avec `freezeAfterAttempt`, un corps différent est refusé. La nouvelle saisie déclenche le rejeu de l'intention originale (chemin, corps et clé d'origine, empreinte SHA-256 identique). Elle renvoie `original_replayed` / `original_pending` avec `requiresReload`, et l'écran recharge l'état canonique. Une nouvelle déclaration repart d'une `expectedRowVersion` fraîche avec une nouvelle clé. | sans objet | `ChapterProgressScreen` | 40 % avec réponse perdue, puis tentative à 45 % jamais envoyée, rejeu identique (même empreinte SHA-256), puis rechargement et 45 % avec une nouvelle clé ; cas hors ligne via `processOutbox` |

Verrou d'activation `SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION` inchangé (fermé).
L'exception L4-09 n'est pas élargie : aucune nouvelle ancre, aucun nouveau fichier garde.

### 12.1 Clôture du P1-02 résiduel (second contrôle CTO)

Le second contrôle CTO a validé P1-01, P1-03 et P1-04. Les tests de régression du résiduel P1-02 ont été écrits avant la correction et exécutés en RED sur `f48c16d`. Preuves : `RED-P1-CTO.md`, section « P1-02 résiduel ». Aucun changement backend.

| Exigence | Correction | Web | Mobile | Test |
|---|---|---|---|---|
| HTTP 401 / 403 / 404 = perte d'accès | `isFamilyAccessLoss`. Au chargement initial comme en pagination, la vue, les événements et le curseur sont effacés et l'erreur s'affiche. Une erreur transitoire (500) conserve les données et le curseur pour une nouvelle tentative. | `ClassJournalPage` | `ClassJournalScreen` | Web : `it.each([401, 403, 404])` révocation en cours de pagination. Mobile : 401, 403, 404, puis 500. |
| Perte de focus du détail matière | `createFamilyOverviewLoader.dispose()` invalide les requêtes en vol **et** efface la vue. | sans objet | `CourseProgressDetailScreen` | Mobile : vue chargée puis `dispose()` : vue nulle. Révocation 401 d'une vue chargée. |
| Garde d'affichage par scopeKey | `familyJournalView(state, session, élève)` et `familyOverviewFor(...)` : si le scopeKey de l'état ne correspond pas à la session et à l'élève actifs, rien des anciennes données n'est rendu. | `ClassJournalPage` | `ClassJournalScreen`, `CourseProgressDetailScreen` | Mobile : autre compte et autre élève donnent une vue vide. Web : changement de compte par re-rendu. |
| Test de changement de session renforcé | Le faux HTTP conserve **toutes** les promesses (`all`). Les anciennes promesses du compte 1 (vue, première page, page 2, rechargement) sont gardées explicitement puis résolues après le passage au compte 2, dans le désordre. | Web : la promesse de page 2 de l'ancien compte est gardée puis résolue. | Mobile : 4 promesses de l'ancien compte. | Seules les réponses du compte 2 sont rendues ; aucun curseur de l'ancien compte n'est repris. |
| Parité du contrôleur | Ajouts dans `lib/pedagogicalProgress.ts`, identique sur Web et Mobile. | oui | oui | `pedagogicalProgress.parity.test.ts` |

