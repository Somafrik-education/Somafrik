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
| RED (mode relevé) | base develop `088f9098a4da90de2b7982d133015012871fc64a`, banc final | **72 écarts** — `evidence/red-base-088f9098a.txt` |
| GREEN (mode bloquant) | `b269620095100105f63fdccdaf2bb39184dff0b2` (code backend identique au HEAD final) | **PASS**, 0 écart — `evidence/green-head.txt` |
| E6 avant / après | base / HEAD | instantanés **identiques** — `evidence/snapshot-base.json`, `evidence/snapshot-head.json` |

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

Exécutées sur `b26962009` (code backend identique au HEAD final : le dernier commit ne modifie qu'un
script de vérification et la documentation), sauf mention.

| Suite | Résultat |
|---|---|
| Banc S2 (GREEN) ; E6 avant / après | PASS ; 7 instantanés identiques |
| Banc S1 `rbacProfilsSecurity.http.pg.test.js` | 22 groupes OK |
| Banc S1-BIS `rbacProfilsAccountProtection.http.pg.test.js` | 13 groupes OK |
| `verify-rbac-s1-4`, `verify-sanitize-user-responses`, `verify-rbac-admin-01`, `verify-functional-rbac`, `verify-notes-p1-teacher-runtime` (API réelle, cluster jetable) | SUCCESS |
| Liste « Risk-targeted » rejouée localement (`functional-rbac`, `user-role-lifecycle`, `platform-personal-data-deny`, `classes-management`, `class-student-enrollment`, `students-fiche-consolidation`, `presences-roster`, `mobile-sync-l1-*`, `teachers-lifecycle`, `teacher-login-scope`, `pedagogy-management`, `education-reference-data`, `evaluation-types-data`, `student-access-cards`, `finance-rbac`, `sync-end-to-end` sur `cf6ef28c7`, …) | OK |
| `verify-academic-year-tenant`, `verify-finance-readiness`, `verify-presence-tenant`, `verify-users-tenant`, `verify-pre-e1-v1`, `verify-pre-e1-v2-identity-fix-adapted-v1`, `verify-remove-legacy-sync-core` | OK |
| Web `vitest run` (aucun fichier Web modifié par S2) | 2028 / 2028 tests ; 1 fichier non chargé en local (`financeL308PaymentStudent.parity.test.ts` : `Mobile/node_modules` absent) — couvert par la CI |
| Mobile (`mobileCrudParity`, `userTeacherSync`, `dataTruth`, `studentEnrollmentC18Access`) | OK |

Aucun test désactivé, aucune assertion affaiblie, aucun nouveau SKIP. Contrats existants ajustés
uniquement après arbitrage CTO (n°1, n°2, n°5) ou par une fixture plus fidèle (affectations vivantes),
voir AUDIT §4 et §5.

## 4. Baselines backend (`b26962009`)

| Baseline | PASS | FAIL | SKIP |
|---|---|---|---|
| Unitaire (392 fichiers + 1 nouveau) | 3065 | 0 | 4, préexistants et identiques à la base (`pedagogicalProgressPgFixtures.guard`, `studentCardsNfcEncoding.sql`, `teacherAssignmentsRepository`, `usersLoginIdentity`) |
| PostgreSQL (187 fichiers, cluster jetable vérifié) | 649 | 0 | 0 |

La baseline PostgreSQL inclut SECURITY-TENANT-01, SEC-AUTH-03/04/05, SEC-JWT-01, Parent / Élève, notes,
évaluations, présences, pédagogie, planning, cartes, la matrice MONO-T1 et les bancs S1, S1-BIS et S2.
