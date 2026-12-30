# RBAC-PROFILS-01 — S2 — Matrice de couverture

Source : banc `backend/lib/rbacProfilsMultiroleScope.http.pg.test.js` (HTTP réel, PostgreSQL jetable,
sessions Web et Mobile réelles). Établissement A : classes A1 (2 élèves) et A2 (2 élèves) ; établissement
B : classe B1. « A entier » = les 4 élèves de A. Colonne Base = develop `088f9098a` (mode relevé),
colonne HEAD = branche S2. Type : **HTTP** = parcours HTTP réel, **SQL** = mesure en base,
**NE** = non exécutable en HTTP (refus d'admission constaté).

## E1 — Enseignant + Comptable

| ID | Permission | Rôles porteurs | Action | Portée attendue | Base | HEAD | Statut |
|---|---|---|---|---|---|---|---|
| E1-0 | Élèves:READ | Enseignant | liste (contrôle positif) | A1 | A1 | A1 | PASS |
| E1-1 / M-1 | Élèves:READ | Enseignant (sans classe) | liste | 403 | 403 | 403 | PASS |
| E1-2 / M-2 | — | aucun (Comptable) | liste | 403 | 403 | 403 | PASS |
| E1-3 / M-3 / M-4 | Élèves:READ | Enseignant seul porteur, sans classe ; deux ordres de rôles ; Web + Mobile teacher + Mobile accountant | liste, classes | aucun élève, aucune classe | **A entier** | aucun | PASS |
| E1-4 | Élèves:READ | Enseignant (A1), deux ordres, Web + 2 sessions Mobile | liste | A1 | **A entier** | A1 | PASS |
| E1-5 | Élèves:READ / Classes:READ | Enseignant | classe A1 / A2, classes listées | A1 200, A2 403, [A1] | **A2 200, toutes** | conforme | PASS |
| E1-6 | Élèves:READ | Enseignant | fiche directe A2, école B, inscriptions A2 | 404 / 404 / 403-404 | **200 / 404 / 200** | conforme | PASS |
| E1-7 | Notes / Présences / Évaluations :READ | Enseignant | listes, v2 paginée | A1 uniquement | **A entier** | A1 | PASS |
| E1-8 | Élèves:READ | Enseignant | synchronisation Mobile L1 | A1 | **A entier** | A1 | PASS |
| E1-9 | modules KPI | Enseignant (Élèves), Comptable (Paiements) | indicateur élèves | ≤ A1 ou omis | **4** | omis (`null`) | PASS |
| E1-10 | Élèves:UPDATE | aucun | PATCH fiche A2 | refus, fiche inchangée | refus | refus | PASS |
| E1-11 | Notes:CREATE / UPDATE | Enseignant (A1) | note en A2 (création, modification) | refus, aucune écriture | **201, écrite** | 403, rien | PASS |
| E1-12 | Notes:CREATE | Enseignant | note école B | refus | refus | refus | PASS |
| E1-13 | Notes:CREATE | Enseignant | note A1 (contrôle positif) | 200 / 201 | **409** | 201 | PASS |

## E2 — Enseignant + Préfet (Préfet natif : Élèves:READ et Notes:CREATE / UPDATE / DELETE, établissement)

| ID | Permission | Porteurs | Action | Attendu | Base | HEAD | Statut |
|---|---|---|---|---|---|---|---|
| E2-1 / V-3 | Élèves:READ | Préfet (établissement) + Enseignant | liste Web, fiche A2 | A entier, 200 | A entier | A entier | PASS |
| E2-2 / V-4 | Élèves:READ | idem | liste Mobile « teacher » et « prefet » | identique à Web | identique | identique | PASS |
| E2-3 | Notes:CREATE | Enseignant (A1) + Préfet | note dans sa classe, deux ordres | 200 / 201 | **409** | 201 | PASS |
| E2-4 | Notes:CREATE / UPDATE | Préfet (établissement) | note hors classe A2, auteur explicite | 200 / 201 (accordée par le Préfet porteur) | 201 | 201 | PASS |
| E2-4b | Notes:CREATE | Préfet | note A2 sans auteur explicite | 409, aucune écriture | 409 | 409 | PASS |
| E2-5 | — | — | fiche et note école B | 404 / refus | refus | refus | PASS |

## E3 — autres combinaisons (Enseignant affecté à A1)

| ID | Combinaison | Autre rôle porteur d'Élèves:READ | Sessions | Attendu | Base | HEAD | Type / Statut |
|---|---|---|---|---|---|---|---|
| E3 | Enseignant + Proviseur | oui | Web, Mobile teacher | A entier | A entier | A entier | HTTP PASS |
| E3 | Enseignant + Directeur | oui | Web, Mobile teacher | A entier | A entier | A entier | HTTP PASS |
| E3 | Enseignant + Secrétaire | oui | Web, Mobile teacher | A entier | A entier | A entier | HTTP PASS |
| E3 | Enseignant + Admin School | oui | Web, Mobile teacher | A entier | A entier | A entier | HTTP PASS |
| E3 | Enseignant + Surveillant | oui (matrice, SQL) | Web refusé (403), Mobile teacher | A entier | A entier | A entier | HTTP (Mobile) + SQL PASS |
| E3 | Surveillant seul | — | Web | non admis | 403 | 403 | NE (refus d'admission constaté, non ouvert) |
| E3 | Enseignant + personnalisé porteur (Élèves:READ attribué par l'API RBAC, catalogue « school ») | oui (arbitrage CTO n°4) | Web, Mobile teacher | A entier ; élève B 404 | Web **403**, Mobile **A1** | A entier | HTTP PASS |
| E3 | Enseignant + personnalisé non porteur (Annonces:READ) | non | Web, Mobile teacher | A1 | Web **403**, Mobile A1 | A1 | HTTP PASS |
| E3 | rôle personnalisé seul | — | — | non admissible en connexion | — | — | NE en session réelle (non ouvert : S3 / C1) ; jeton de test : contrats FIX-01, CARTE-PHOTO-02, PERF-PR2, PERF-PR3 (PG) ; règle : `operationScope.customRole.test.js` |

## E4 — surcharges, révocations, concurrence

| ID | Scénario | Attendu | Base | HEAD | Statut |
|---|---|---|---|---|---|
| E4-1 | surcharge établissement A : Préfet sans Élèves:READ | T+P (A1) → A1 ; T+P sans classe → aucun | **A entier / A entier** | A1 / aucun | PASS |
| E4-2 | surcharge pays CD : Préfet relit (l'établissement prime) | A1 | **A entier** | A1 | PASS |
| E4-3 / E4-4 | établissement rétabli ; surcharge globale contraire (l'établissement prime) | A entier | A entier | A entier | PASS |
| E4-5 | retrait puis nettoyage | A1 puis A entier | **A entier** puis A entier | conforme | PASS |
| E4-14 | Préfet sans Documents:READ (A) | pièces A2 → 403, pièces A1 → 200 | **A2 200** | 403 / 200 | PASS |
| E4-6 | révocation du Préfet, jetons Web et Mobile existants | A1 | **A entier** | A1 | PASS |
| E4-7 | refresh réel Web et Mobile après révocation | A1 | **403** (session non réémise) | A1 | PASS |
| E4-8 | affectation retirée, même jeton | 403, aucune classe | **403 avant retrait** (portée non vivante) | conforme | PASS |
| E4-9 | affectation changée A1 → A2, même jeton et nouvelle session Mobile | A2 ; ancien élève 404 | **403** | A2 / 404 | PASS |
| E4-10 | retrait concurrent du rôle Enseignant pendant une saisie (T+P, A1) | attente puis refus, aucune note | **pas d'attente** (contrôle positif 409) | attente, refus, rien | PASS |
| E4-11 | retrait concurrent de l'affectation pendant une saisie | attente puis refus, aucune note | **pas d'attente, 201** | attente, refus, rien | PASS |
| E4-12 | surcharge : Préfet avec saisie des notes ; écriture hors classe | 201 | 201 | 201 | PASS |
| E4-13 | retrait concurrent de Notes:UPDATE (verrou de matrice) pendant une modification hors classe | attente puis refus, aucune note | **201, écrite** | attente, refus, rien | PASS |
| E4 | ordre des rôles inversé | identique | — | identique (E1, E2, E7) | PASS |

## E5 — famille, plateforme, isolement (rejeu P-*)

| ID | Scénario | Attendu | Base | HEAD | Statut |
|---|---|---|---|---|---|
| E5-1 / P-PARENT-3, 5, 6, 6b, 6c, 11 | Parent Mobile : enfant lié seul, refresh réel, autre élève, école B, session « teacher » | conforme | conforme | conforme | PASS |
| E5-2 / P-ELEVE-5, 6, 6c | Élève : son dossier seul | conforme | conforme | conforme | PASS |
| E5-3 | Superadmin : liste élèves | 403 `PLATFORM_PERSONAL_DATA_DENIED` | 403 | 403 | PASS |
| E5-4 | Admin Pays : annuaire élèves | 403 (contrat existant) | 403 | 403 | PASS |
| E5-5 | Admin School B, Enseignant B : isolement | B seul ; élève A 404 | conforme | conforme | PASS |

## E6 — profils mono-rôle (avant / après, mesurés avant toute écriture)

Admin School, Directeur, Proviseur, Préfet, Secrétaire, Comptable, Enseignant : statut et contenu de la
liste élèves, classes, classe A2, fiche A2, notes, présences, évaluations, permissions effectives.
**Instantanés base et HEAD identiques** (`evidence/snapshot-*.json`) : aucun retrait ni élargissement.

## E7 — arbitrages CTO

| ID | Scénario | Attendu | Base | HEAD | Statut |
|---|---|---|---|---|---|
| E7-1 | Enseignant, Enseignant + Comptable : vérifier, archiver, déposer une pièce | 403, statut inchangé | vérifier / archiver 403 (service) ; dépôt **500** | 403 | PASS |
| E7-1 | Secrétaire vérifie ; Enseignant + Préfet archive (porteurs Élèves:UPDATE) | 200 | 200 | 200 | PASS |
| E7-2 | cartes d'un élève A2 (code et identifiant), précontrôle A2 : Enseignant, Enseignant + Comptable | 404 / 404 / 403 | **200 / 200 / 200** | conforme | PASS |
| E7-2 | contrôles positifs (A1) ; Préfet A2 ; Enseignant + Préfet précontrôle A2 | 200 | 200 | 200 | PASS |
| E7-3 | planning `course-options` : Enseignant + Comptable (deux primaires, Web et Mobile), sans classe | ses cours / aucun | **tous les cours** | conforme | PASS |
| E7-3 | Enseignant + Préfet (deux ordres) | tous les cours (Préfet porteur) | tous | tous | PASS |
| E7-3 | Comptable seul | 403 | 403 | 403 | PASS |

## E8 — revue CTO indépendante (S2-FIX-01 à S2-FIX-03)

E8-3b à E8-3e (permutation inverse) et l'ordre des verrous comptes → RBAC → affectations → note
viennent du commit `3c80855ea` poussé sur la branche pendant la correction, fusionné.

| ID | Scénario | Attendu | Base | `cf4279e9f` | HEAD | Statut |
|---|---|---|---|---|---|---|
| E8-1 | Enseignant (Notes:CREATE, A1) + Admin School (Notes:UPDATE établissement, sans CREATE) modifie une note de A2 | 201, note modifiée | 201 | **403** | 201 | PASS |
| E8-2 | même acteur : première saisie en A2 | 403, aucune écriture | **201** | 403 | 403 | PASS |
| E8-3 | même acteur : première saisie dans sa classe A1 (contrôle positif) | 201 | **409** | 201 | 201 | PASS |
| E8-3b | permutation inverse — Enseignant (A1) + Préfet surchargé (Notes:CREATE établissement, sans UPDATE) : première saisie en A2 | 201, note créée | 201 | **403** | 201 | PASS |
| E8-3c | même acteur : modification en A2 (UPDATE détenu par le seul Enseignant) | 403, aucune écriture | **201** | 403 | 403 | PASS |
| E8-3d | même acteur : modification dans sa classe A1 | 201, note modifiée | **409** (cascade E2-3) | 201 | 201 | PASS |
| E8-3e | même acteur : note dans l'école B | refus, aucune écriture | refus | refus | refus | PASS |
| E8-4 | Enseignant A1 : saisie en A1 avec l'identifiant de la note d'un élève de A2 | 409 `GRADE_TARGET_MISMATCH`, note de A2 intacte | **201, note déplacée** | **201** | 409 | PASS |
| E8-5 | Enseignant A1 : saisie en A1 avec l'identifiant d'une note de l'école B | note de B intacte ; 201 sur la seule note A1 | **note de B réécrite** | **note de B réécrite** | conforme | PASS |
| E8-6 | Préfet + rôle personnalisé (Documents:READ, catalogue « country ») : pièces de A2 (contrôle positif, Préfet porteur) | 200 | 200 | 200 | 200 | PASS |
| E8-7 | même acteur, Préfet sans Documents:READ (surcharge établissement) : pièces de A2 | 403 `OPERATION_SCOPE_DENY` | **200** | **200** | 403 | PASS |

S2-FIX-04 (mode mémoire) n'est pas exécutable dans le banc PostgreSQL : couvert par
`rbacProfilsS2ReviewFixes.test.js` (5 cas, RED sur `cf4279e9f`).

## Tests moteur (unitaires) et chemins non exécutables

| Sujet | Couverture |
|---|---|
| Résolveur (porteurs, rôle personnalisé sans portée ou à entrée de catalogue inactive, révoqué / indisponible → refus, historique) | unitaires `classStudentsAuthz`, `p0-03`, `mobileSyncScope`, `schoolDashboardKpis` (fakes vivants), banc HTTP |
| Remplacements (`listCourseScheduleReplacements`, options) | unitaires planning / remplacements ; suites PG `courseScheduleReplacements`, `planningTenant` ; aucun remplacement dans le banc : **NON TESTÉ en HTTP S2** |
| Parent / Élève Web (`P-*-7`) | suites PG `parentAttendanceIsolation`, `monoT1.*` ; banc S2 : Mobile uniquement |
| Rôle personnalisé seul | NE en session réelle (non admissible, profils personnalisés non ouverts) ; couvert par jetons de test dans les suites PG existantes et en unitaire |
| Cartes, Enseignant mono-rôle | `studentAccessCards.http.pg` : élève de sa classe 200, élève hors classe 404 (arbitrage n°2) |
| Pièces d'élève, porte RBAC | `monoT1.rbacMatrix.http.pg` : Enseignant et Parent refusés au dépôt, à la vérification et à l'archivage (arbitrage n°1, 6 cellules) |
| Revue CTO S2-FIX-01 / 02 / 04 (moteur) | `rbacProfilsS2ReviewFixes.test.js` : `gradeActionPath` (action réelle, refus sans détenteur, ordre indifférent), `documentTokenHoldersCoverStudent` (refus sans détenteur valide), `FallbackRepository.upsertGrade` (5 cas) |
