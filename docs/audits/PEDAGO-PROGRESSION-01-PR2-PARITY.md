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
| Démarrer, avancer, terminer, soumettre | **oui** | outbox `pedagogical_progress`, `clientMutationId` = `Idempotency-Key`, rejeu idempotent, une intention par chapitre (la dernière déclaration remplace la précédente ; une action différente en attente est bloquée) |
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
| Élève | `/journal-de-classe?chapterId=` | `ClassJournal {chapterId}` |
| Personnel | `/progression-pedagogique/cours/:schoolCourseId?chapterId=` | `ChapterProgress {chapterId, schoolCourseId}` |
| Validateur | `/progression-pedagogique/validation?chapterId=` | `ValidationDetail {chapterId}` |

Ces destinations existent dans PR 2. Le branchement définitif (passage de `pedagogical_progress` de
`PENDING_DESTINATIONS` à `DESTINATIONS` côté Web, enregistrement de la destination Mobile) sera fait dans
#1230 après le merge de PR 2.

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
- les tests Mobile de parité, hors ligne et outbox.
