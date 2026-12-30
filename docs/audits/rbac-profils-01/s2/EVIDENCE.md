# RBAC-PROFILS-01 — S2 — Preuves (LOT B, LOT E, LOT F)

Environnement : PostgreSQL 16 local jetable (clusters dédiés, bases de fixture marquées et supprimées
après usage), serveur `backend/server.js` réel en HTTP, sessions obtenues par `POST /api/backoffice/login`
(Web), `POST /api/login` (Mobile) et `POST /api/auth/refresh`. Aucune base Supabase, aucun déploiement
Render, aucune préproduction ni production, aucun service payant.

## 1. Banc S2 — `backend/lib/rbacProfilsMultiroleScope.http.pg.test.js`

Fixtures : 3 établissements (A, B en RDC ; C au Burundi), classes A1 / A2 / B1, 5 élèves, 26 enseignants
(dont des enseignants avec et sans classe), une matière et une évaluation par enseignant affecté en A1
(un seul enseignant actif par couple classe + matière, contrainte canonique), notes et présences
existantes, Parent lié à un élève de A2, Élève (compte lié), Superadmin, Admin Pays, Admin School A / B,
profils mono-rôle, combinaisons multirôles dans les deux ordres, rôles personnalisés créés par l'API RBAC,
pièces d'élève déposées, module Cartes activé. Surcharges RBAC via `PATCH /api/backoffice/rbac/permissions`
(jeton de concurrence optimiste du périmètre).

| Exécution | SHA | Résultat |
|---|---|---|
| RED (mode relevé) | base develop `088f9098a4da90de2b7982d133015012871fc64a`, banc final | **86 écarts** (72 + 14 du groupe E8 de la revue) — `evidence/red-base-088f9098a.txt` |
| RED revue (mode relevé) | HEAD soumis à la revue `cf4279e9f322544c703b5b0a9d0cf11cc9166d60`, banc final | **10 écarts**, tous dans E8 — `evidence/red-review-cf4279e9f.txt` |
| GREEN (mode bloquant) | `a64a1b8d8b89e1d4c3c7ea18d6cbe3353489a5ca` (code backend identique au HEAD final) | **PASS**, 0 écart — `evidence/green-head.txt` |
| E6 avant / après | base / HEAD | 7 instantanés **identiques** — `evidence/snapshot-base.json`, `evidence/snapshot-head.json` |

Le RED est obtenu en copiant le seul fichier du banc dans un arbre de travail détaché sur la base, sans
autre modification. Une erreur technique (500, exception, fixture absente) n'est jamais comptée comme
un refus : les sessions sont exigées en 200, et chaque refus est accompagné d'un contrôle positif et,
pour les écritures, d'une empreinte de non-écriture (notes, statut des pièces, fiche élève).

### Écarts RED par famille (base)

| Famille | Écarts | Exemples |
|---|---|---|
| E1 Enseignant + Comptable : élargissement établissement (liste, classes, fiche directe, inscriptions, notes, présences, synchronisation Mobile, KPI) | 30 | M-3 / M-4 : 4 élèves au lieu d'aucun ; A1 attendu, A entier reçu |
| E1 écritures de notes hors classe | 4 | note en A2 : 201 et écrite |
| Contrôles positifs de saisie dépendant du rôle primaire | 4 | 409 `GRADE_TEACHER_UNRESOLVED` dans sa propre classe (E1-13, E2-3, E4-10) |
| E7 cartes / planning (aussi mono-rôle Enseignant pour les cartes) | 10 | cartes d'un élève de A2 : 200 ; tous les cours de l'établissement |
| E7 dépôt de pièce | 2 | 500 (erreur technique, pas une preuve) |
| E4 surcharges, documents, révocation, refresh, affectations vivantes | 11 | retrait de Élèves:READ du Préfet sans effet ; refresh 403 |
| E4 concurrence | 6 | aucune attente ; 201 après retrait du droit |
| E3 Enseignant + rôle personnalisé (Web 403 : portée non vivante ; porteur limité à A1 sur Mobile, contraire à l'arbitrage n°4) | 5 | 403 ; A1 au lieu de l'établissement |
| E8 revue CTO : action réelle CREATE / UPDATE (dont contrôles positifs et permutation inverse), identifiant de note client (S2-FIX-03, réécriture d'une note de l'école B), pièces sans porteur valide | 14 | E8-5 : note de l'école B réécrite par un Enseignant de A ; E8-2 : 201 au lieu de 403 |

### Écarts RED sur le HEAD soumis à la revue (`cf4279e9f`)

| Point de revue | Écarts | Constat |
|---|---|---|
| S2-FIX-01 | 4 | E8-1 (UPDATE établissement en A2) et E8-3b (CREATE établissement en A2) : 403 `STUDENT_NOT_ENROLLED` au lieu de 201 |
| S2-FIX-03 | 5 | E8-4 : 201, note d'un élève de A2 déplacée ; E8-5 : 201, note de l'école B réécrite |
| S2-FIX-02 | 1 | E8-7 : pièces de A2 200 au lieu de 403 |

S2-FIX-04 (mode mémoire) : `backend/lib/rbacProfilsS2ReviewFixes.test.js`, 5 cas mémoire en échec sur
`cf4279e9f` (écritures acceptées sans détenteur ni affectation, identifiant d'une autre note accepté,
doublon au lieu d'une modification), verts au HEAD. Entrée de catalogue inactive :
`operationScope.customRole.test.js`, 1 cas en échec sur `cf4279e9f`, vert au HEAD.

## 2. Rejeu PR0

| PR0 | Banc S2 | Base | HEAD |
|---|---|---|---|
| M-1 Enseignant seul sans classe | E1-1 | 403 | 403 |
| M-2 Comptable seul | E1-2 | 403 | 403 |
| M-3 Enseignant + Comptable (Web), deux ordres | E1-3 | **200, 4 élèves** | aucun élève |
| M-4 Enseignant + Comptable (Mobile « teacher » et « accountant ») | E1-3 | **200, 4 élèves** | aucun élève |
| V-3 Enseignant + Préfet, Web | E2-1 | établissement | établissement (Préfet porteur) |
| V-4 Enseignant + Préfet, Mobile « teacher » | E2-2 | établissement | établissement, identique quel que soit le rôle choisi |
| P-PARENT-*, P-ELEVE-* | E5-1, E5-2 | conforme | conforme |

## 3. Suites de non-régression

Exécutées sur `a64a1b8d8` (code backend identique au HEAD final ; les commits suivants ne modifient
que la documentation), sauf mention.

| Suite | Résultat |
|---|---|
| Banc S2 (GREEN, E8 compris) ; E6 avant / après | PASS ; 7 instantanés identiques |
| Banc S1 `rbacProfilsSecurity.http.pg.test.js` | 22 groupes OK |
| Banc S1-BIS `rbacProfilsAccountProtection.http.pg.test.js` | 13 groupes OK |
| `verify-rbac-s1-4`, `verify-sanitize-user-responses`, `verify-rbac-admin-01`, `verify-functional-rbac`, `verify-notes-p1-teacher-runtime` (API réelle, cluster jetable ; garde statique d'ordre des verrous incluse) | SUCCESS |
| Scripts « Risk-targeted » concernés : `functional-rbac`, `user-role-lifecycle`, `platform-personal-data-deny`, `class-student-enrollment`, `students-fiche-consolidation`, `presences-roster`, `student-access-cards`, `teacher-login-scope`, `pedagogy-management`, `sync-end-to-end`, `mobile-sync-l1-students`, `mobile-sync-l1-assignments` | OK |
| Sur `59917b3e7` (premier correctif, même périmètre) : `classes-management`, `teacher-account-creation`, `teachers-lifecycle`, `finance-rbac`, `education-reference-data`, `evaluation-types-data`, `mobile-sync-l1-school-courses`, `users-login-identity`, `academic-year-tenant` | OK |
| Web / Mobile | aucun fichier Web ni Mobile modifié par la revue ; couverts par la CI |

Aucun test désactivé, aucune assertion affaiblie, aucun nouveau SKIP. Le contrat MONO-T1
`notesPresences` (admin sans clé enseignant → 409 `GRADE_TEACHER_UNRESOLVED`) a révélé une
précédence d'erreurs modifiée par le premier correctif : rétablie dans le code, contrat inchangé.

## 4. Baselines backend (`a64a1b8d8`)

| Baseline | PASS | FAIL | SKIP |
|---|---|---|---|
| Unitaire | 3076 | 0 | 4, préexistants et identiques à la base (`pedagogicalProgressPgFixtures.guard`, `studentCardsNfcEncoding.sql`, `teacherAssignmentsRepository`, `usersLoginIdentity`) |
| PostgreSQL (187 fichiers, cluster jetable vérifié, exécution complète sans interruption) | 649 | 0 | 0 |

Une exécution antérieure interrompue par moi (relance après un changement de code) avait laissé la base
locale `somafrik_provenance_lock_it` dans le cluster jetable ; le test #1222, qui refuse par conception
de supprimer une base homonyme existante, avait alors échoué (648 / 1). Base locale supprimée, test
rejoué seul (PASS), puis baseline complète relancée et menée à terme : chiffres ci-dessus.

La baseline PostgreSQL inclut SECURITY-TENANT-01, SEC-AUTH-03/04/05, SEC-JWT-01, Parent / Élève, notes,
évaluations, présences, pédagogie, planning, cartes, la matrice MONO-T1 et les bancs S1, S1-BIS et S2.
