# RBAC-PROFILS-01 — Matrice de qualification (révision 3)

Base : `develop@5fe0315` (code produit audité identique à `8f17f00`). Banc : PostgreSQL 16 local jetable + `backend/server.js` réel (cf. `EVIDENCE.md` §2),
rejoué en révision 3 sur un cluster neuf avec base fixture unique (0 écart de statut).
Identifiants : `evidence/repro-run.json` (banc principal) ; `evidence/complements-run.json` (préfixes `K-`, `V-`,
`P-`, `X-`, `O-`, `D-`, `M-`).

Deux natures de statut sont distinguées : le **statut d'authentification** (le compte obtient une session et des
claims stables) et la **conformité fonctionnelle** (les droits et le périmètre exercés sont ceux attendus par les
arbitrages D4/D5). Un PASS d'authentification ne qualifie jamais un périmètre ; un JWT lu ne qualifie pas un droit.

## 0. Critères (durcis après la revue CTO)

| Colonne | PASS exige | Sinon |
|---|---|---|
| Création | Création par l'API (201) et ligne SQL | Compte ou rôle seedé en SQL ⇒ NON TESTÉ |
| Attribution | Attribution par l'API (200), ligne `user_roles` active, **et** attribution conforme à la règle de délégation | Attribution possible par un attributeur moins privilégié ⇒ FAIL (S-01) |
| Identification | `POST /api/identify` 200 avec le slug Mobile attendu | |
| Authentification | Connexion 200 (Web et/ou Mobile selon le canal du profil) avec identifiants valides | |
| JWT | `role` = libellé canonique, `roleKeys` exactes, `schoolCode` de l'établissement | |
| Refresh | Refresh 200 **avec le jeton issu de la connexion du canal concerné** (Mobile réel pour les profils Mobile), claims et droits identiques à ceux du login | Claim modifié entre login et refresh ⇒ FAIL (stabilité du claim) |
| Droits effectifs | Au moins une opération autorisée exécutée (2xx) **et** une opération non accordée refusée (403), en HTTP | Liste de permissions lue sans opération ⇒ NON TESTÉ ; moteur in-process seul ⇒ NON TESTÉ (sauf pour établir un FAIL) |
| Nav. Web / Mobile | Écran rendu dans un navigateur / appareil | Aucun rendu exécuté ⇒ NON TESTÉ pour tous |
| Multirôle | Combinaison réelle en HTTP **et** périmètre conforme à D5 démontré par opération (lecture et écriture distinguées) | Connexion ou JWT multirôle seuls ⇒ PASS d'authentification uniquement ; conformité NON TESTÉ |
| Isolation | Même compte, mêmes identifiants : établissement autorisé 2xx **et** établissement interdit refusé | Refus sans contrôle positif ⇒ NON TESTÉ |

Statuts corrigés par rapport à la révision 1 : voir §5.

## 1. Profils natifs

| Profil | Création | Attribution | Identification | Authentification | JWT | Refresh | Droits effectifs | Nav. Web | Nav. Mobile | Multirôle | Isolation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| SUPER_ADMIN | NON TESTÉ (seed) | NON TESTÉ (seed) | n/a | PASS Web [SETUP-1, K-SETUP-1] | PASS [SETUP-1] | NON TESTÉ | PASS : crée rôles/matrices 201/200 [C-1, O-1] ; élèves 403 [G-7] | NON TESTÉ | n/a | n/a | n/a (plateforme) ; refus scolaire PASS [G-7] |
| COUNTRY_ADMIN | NON TESTÉ (seed) | NON TESTÉ (seed) | NON TESTÉ | PASS Web CD et BI [G-8, X-1, X-2] | PASS `COUNTRY_ADMIN`, `*` [X-1, X-2] | NON TESTÉ | PASS : établissements/utilisateurs du pays 200 [X-3..X-6] ; élèves 403 [G-9] | NON TESTÉ | NON TESTÉ | n/a | PASS inter-pays [X-3..X-11, X-15] |
| SCHOOL_ADMIN | NON TESTÉ (seed) | NON TESTÉ (seed ; délivrance refusée par une école PASS [G-3]) | NON TESTÉ | PASS Web A, B, C [SETUP-2/3, K-SETUP-2..4] | PASS [SETUP-2] | NON TESTÉ | PASS : crée/attribue 201/200 [C-*-CREATE/GRANT] ; rôles, matrice, libellé 403 [G-1, G-2, G-6, O-5] | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS : propre école 200 [C-*-GRANT], autre école/pays 403 [G-4, X-12] ; utilisateurs limités [X-7, X-8] |
| PROVISEUR | NON TESTÉ (seed) | **FAIL** sécurité : délivré par un Directeur moins privilégié [G-10, D-5] | PASS `principal` [B-NAT-IDENTIFY-PROVISEUR] | PASS Web + Mobile [B-NAT-WEB/MOB-PROVISEUR] | PASS | PASS Web + Mobile réel [B-NAT-REFRESH-, B-NAT-MREFRESH-PROVISEUR] | PASS (profil seul, compte `RC-PROV-A` à rôle unique) : année académique 200 [V-1], création d'utilisateur 403 `PERMISSION_DENIED` [V-2]. D-7 n'est **pas** une preuve du profil : compte multirôle SECRETARY+PROVISEUR | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| PRINCIPAL (Directeur) | NON TESTÉ (seed) | NON TESTÉ | PASS `principal` | PASS Web + Mobile | PASS | PASS Web + Mobile réel | PASS : attribution 200 [G-10] ; année académique 403 [D-3] — **mais délègue au-delà de ses droits (S-01)** | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| PREFET_ETUDES | NON TESTÉ (seed) ; par API voir C-PREFET | PASS [C-PREFET-GRANT, C-PREFET-DB] | PASS `prefet` [C-PREFET-IDENTIFY, G-5c] | PASS Web + Mobile [B-NAT-*-PREFET_ETUDES, C-RELOG-*, G-5a, G-5e] | PASS | PASS Web + Mobile réel | PASS : élèves 200 puis 403 après retrait [C-STUDENTS-*, C-REVOKE-3] et après surcharge [O-2] | NON TESTÉ | NON TESTÉ | Auth PASS [B-MULTI-*-TEACHER+PREFET_ETUDES] ; conformité D5 **lecture** PASS [V-3 Web, V-4 Mobile session `teacher`] ; écriture NON TESTÉ — voir §1 bis | PASS établissement [G-5a..g] et pays [X-13, X-14] |
| SECRETARY | NON TESTÉ (seed) | NON TESTÉ | PASS `secretary` | PASS Web + Mobile [B-NAT-*-SECRETARY, G-13-LOGIN] | PASS | PASS Web + Mobile réel | NON TESTÉ (refus conformes [G-13, G-13b, D-4] ; aucune opération autorisée exécutée) | NON TESTÉ | NON TESTÉ | **FAIL** sécurité via délégation (S-01) [D-5..D-8] | NON TESTÉ |
| ACCOUNTANT | NON TESTÉ (seed) | NON TESTÉ | PASS `accountant` | PASS Web + Mobile | **FAIL** `role:"accountant"` au login Mobile, `"Comptable"` au refresh [B-NAT-MOB-, B-NAT-MREFRESH-ACCOUNTANT] | **FAIL** stabilité du claim : login Mobile `role:"accountant"`, refresh `role:"Comptable"` [B-NAT-MREFRESH-ACCOUNTANT] ; Web PASS ; `roleKeys` et droits identiques (7) [B-NAT-MREFRESH-EFF-ACCOUNTANT] | NON TESTÉ (refus élèves conforme [M-2] ; aucune opération autorisée exécutée) | NON TESTÉ | NON TESTÉ | Auth PASS ; conformité **FAIL** sécurité avec TEACHER [M-3, M-4] — voir §1 bis | NON TESTÉ |
| SUPERVISOR (Surveillant) | NON TESTÉ (seed) | PASS [C-SURVEILLANT-GRANT, C-SURVEILLANT-DB] | **FAIL** 403 [B-NAT-IDENTIFY-SUPERVISOR] | **FAIL** Web 403, Mobile 401 | FAIL (non émis) | NON TESTÉ (aucune session) | NON TESTÉ (HTTP impossible) ; moteur : 6 permissions | NON TESTÉ | NON TESTÉ | **FAIL** [B-MULTI-WEB-TEACHER+SUPERVISOR, B-MULTI-MOB-*-supervisor] | NON TESTÉ |
| TEACHER | NON TESTÉ (seed) | NON TESTÉ | PASS `teacher` | PASS Web + Mobile | PASS | PASS Web + Mobile réel ; réutilisation hors grâce révoquée [B-MREFRESH-REUSE-TEACHER*] | NON TESTÉ (refus sans classe conforme [M-1] ; aucune affectation seedée) | NON TESTÉ | NON TESTÉ | Auth PASS ; conformité **FAIL** sécurité [M-3, M-4] ; avec Préfet : lecture conforme [V-3, V-4] — voir §1 bis | NON TESTÉ |
| PARENT | NON TESTÉ (seed) | NON TESTÉ | PASS `parent_student` [P-PARENT-1] | PASS Mobile [P-PARENT-2] et Web espace famille [P-PARENT-7] ; mot de passe erroné 401, rôle non détenu 401 [P-PARENT-10/11] | PASS `PARENT`, école A [P-PARENT-2] | PASS Mobile réel [P-PARENT-3] | PASS : enfant lié 200 [P-PARENT-6b], liste = enfant [P-PARENT-5, -7b] ; non lié 404, back-office 403 [P-PARENT-6c, -7c] | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS : école A 200, école B 404/401, élève de B 404 [P-PARENT-6, -8, -9] |
| STUDENT | NON TESTÉ (seed) | NON TESTÉ | PASS `student` [P-ELEVE-1] | PASS Mobile [P-ELEVE-2] et Web [P-ELEVE-7] ; refus 401 [P-ELEVE-10/11] | PASS `STUDENT`, école A | PASS Mobile réel [P-ELEVE-3] | PASS Mobile : sa fiche 200, autre élève 404, back-office 403 [P-ELEVE-5, -6b, -6c, -7c] | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS [P-ELEVE-6, -8, -9] |

## 1 bis. Comptes multirôles — authentification vs conformité fonctionnelle (D5)

| Compte (rôles actifs) | Authentification | JWT | Opération | Conformité D5 | Preuve |
|---|---|---|---|---|---|
| SECRETARY + PROVISEUR (Secrétaire promue par un Directeur) | PASS | PASS | Année académique 200 | Union conforme à D5 (PROVISEUR porte l'action) ; **FAIL sécurité D4** (promotion excédentaire) | D-5..D-8 |
| TEACHER + PREFET_ETUDES, sans classe affectée, Web (`Préfet des études`) | PASS | PASS (`roleKeys` des deux rôles) | `GET /api/students` 200, 2 élèves de A | **PASS lecture** : `Élèves:READ` porté par PREFET_ETUDES avec portée établissement | V-3 |
| TEACHER + PREFET_ETUDES, session Mobile `teacher` | PASS | PASS (`role:"Enseignant"`) | `GET /api/students` 200, 2 élèves de A | **PASS lecture** : la portée ne dépend pas du rôle sélectionné (D5) | V-4 |
| TEACHER + PREFET_ETUDES — écriture (notes hors classe affectée) | — | — | non exécutée | **NON TESTÉ** | — |
| ACCOUNTANT + TEACHER, sans classe affectée | PASS Web + Mobile | PASS | `GET /api/students` 200, tous les élèves | **FAIL sécurité** : `Élèves:READ` porté seulement par TEACHER (classes affectées) élargi par le libellé Comptable | M-3, M-4 |
| TEACHER + SUPERVISOR | **FAIL** Web 403 ; Mobile 200 en `teacher` seulement | — | — | NON TESTÉ | B-MULTI-* |

## 2. Profils personnalisés (créés par l'API)

| Profil | Création | Attribution | Identification | Authentification | JWT | Refresh | Droits effectifs | Nav. Web | Nav. Mobile | Multirôle | Isolation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Directeur adjoint (`DIRECTEUR_ADJOINT`) | PASS [C-1, O-6] | PASS A et B [C-DIRADJ-GRANT, O-10-A/B] ; règle de délégation absente (S-01) | **FAIL** 403 [C-DIRADJ-IDENTIFY] | **FAIL** Web 403 [C-DIRADJ-WEB, O-15] ; Mobile 401 (4 slugs) | FAIL (non émis) | NON TESTÉ | NON TESTÉ en HTTP ; moteur : surcharges A/B appliquées [O-11, O-12] ; **FAIL** archivage sans effet [C-ARCH-2] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ en HTTP ; moteur : hors établissement `[]` [O-13] |
| Superviseur (`SUPERVISEUR`) | PASS [C-2] (permissions de création ignorées) | PASS [C-SUPERVISEUR-GRANT] | **FAIL** 403 | **FAIL** Web 403 / Mobile 401 | FAIL | NON TESTÉ | **FAIL** (moteur) : 0 permission [C-SUPERVISEUR-ENGINE] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| Conseiller pédagogique | PASS [C-ACC-1, C-ACC-2] | PASS [C-CONSPED-GRANT] ; clé accentuée [C-CONSPED-DB] | **FAIL** 403 | **FAIL** Web 403 / Mobile 401 | FAIL | NON TESTÉ | **FAIL** (moteur) : 0 permission, clé `CONSEILLER_PÉDAGOGIQUE` ≠ `CONSEILLER_PEDAGOGIQUE` [C-ACC-3] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |

Transverse : redémarrage après archivage ⇒ **FAIL** `USER_ROLES_MIGRATION_AMBIGUOUS` [C-BOOT-1]. Renommage ⇒
**FAIL** besoin par établissement (« Censeur » en A et B) [E-1..E-3] ; identité technique conservée (PASS).

## 3. Surcharges RBAC par pays / établissement

| Cas | Méthode | Observé | Statut |
|---|---|---|---|
| Surcharge **pays** CD sur PREFET_ETUDES (élèves retirés) | HTTP réel | A et B 403, C (BI) 200 [O-2] | PASS |
| Surcharge **établissement** B (élèves rétablis) prime sur le pays | HTTP réel | B 200, A 403, C 200 [O-4] | PASS |
| Surcharge réservée Superadmin | HTTP réel | Admin School A sur sa propre école 403 [O-5] | PASS |
| Profil personnalisé : global (élèves, classes) + A (−élèves, +enseignants) + B (+présences) | Moteur in-process | A : Classes, Enseignants ; B : Classes, Élèves, Présences [O-11, O-12] ; lignes SQL [O-14] | NON TESTÉ en HTTP (connexion impossible, RC-01) ; moteur conforme |
| Profil personnalisé évalué hors de son établissement | Moteur | `[]` [O-13] | NON TESTÉ en HTTP ; moteur conforme |

## 4. Parité Web / Mobile natif

| Profil | Web | Mobile | Parité | Cause |
|---|---|---|---|---|
| Proviseur, Directeur, Préfet, Secrétaire, Enseignant | 200 | 200 ; refresh Mobile réel 200, claims identiques | PASS | — |
| Comptable | 200 `Comptable` | 200 `accountant`, `Comptable` après refresh Mobile | **FAIL** libellé JWT et stabilité du claim au refresh | RC-13 |
| Parent | 200 (espace famille), liste = enfant | 200, liste = enfant | PASS | — |
| Élève | 200, liste élèves **vide** | 200, liste = sa fiche | **FAIL** fonctionnel (fail-closed) | S-08 |
| Surveillant natif, rôles personnalisés | 403 | 403 / 401 | égalité dans l'échec | RC-01, RC-02 |
| TEACHER+SUPERVISOR | 403 | 200 en `teacher` seulement | **FAIL** | RC-01, RC-02 |
| ACCOUNTANT+TEACHER | 200, tous les élèves | 200 (`teacher`), tous les élèves | égalité dans l'écart de sécurité | S-03 |
| Navigation (menus / onglets) | statique par libellé + permissions | `roleHomeConfig` / `roleTabCatalog` statiques | NON TESTÉ (analyse : divergente) | RC-10, RC-11 |

## 5. Statuts corrigés depuis la révision 1

| Cellule | Révision 1 | Révision 2 | Raison |
|---|---|---|---|
| Directeur adjoint — Isolation | PASS [G-5] | NON TESTÉ (HTTP) | G-5 utilisait un compte non authentifiable : le 401 ne prouvait rien. Remplacé par G-5a..g (Préfet, identifiants valides). |
| SECRETARY — Droits effectifs | PASS 39 perms ; grant refusé [G-13] | NON TESTÉ | G-13 utilisait la Secrétaire promue PROVISEUR en G-10 ; rejoué avec une Secrétaire distincte (G-13, G-13b) ; aucune opération autorisée exécutée. |
| Tous les profils — Refresh | PASS (jeton Web) | PASS uniquement avec le jeton du canal | Refresh rejoué avec les jetons Mobile réels (B-NAT-MREFRESH-*). |
| PROVISEUR, PREFET, SECRETARY, ACCOUNTANT, TEACHER — Droits effectifs | PASS N perms | PASS seulement si opération 2xx + 403 exécutées | Une liste de permissions lue n'est pas une preuve d'effectivité. |
| SCHOOL_ADMIN — Attribution | PASS refus [G-3] | NON TESTÉ | Un refus de délivrer SCHOOL_ADMIN ne qualifie pas l'attribution du profil. |
| SUPER_ADMIN — Isolation | PASS [G-7] | n/a | G-7 est un refus de données scolaires, pas une isolation inter-établissements. |
| PARENT — Droits / Isolation | PASS (test existant à jeton forgé) | PASS (HTTP réel, P-*) | Requalifié par exécution réelle, jeton issu de `/login`. |
| TEACHER — Multirôle | FAIL (analyse) | FAIL (exécuté) | M-3, M-4. |
| Directeur adjoint, Superviseur, Conseiller — Droits | PASS moteur | NON TESTÉ en HTTP / FAIL moteur | Le moteur seul n'établit pas un PASS. |

## 5 bis. Statuts corrigés en révision 3

| Cellule | Révision 2 | Révision 3 | Raison |
|---|---|---|---|
| ACCOUNTANT — Refresh | PASS (rôle corrigé au refresh) | **FAIL** (stabilité du claim) | Le claim `role` change entre login Mobile (`accountant`) et refresh (`Comptable`) ; un refresh doit restituer les claims du login. |
| PROVISEUR — Droits effectifs | PASS via D-7 ; NON TESTÉ en refus | PASS [V-1, V-2] | D-7 est un compte multirôle SECRETARY+PROVISEUR ; preuve refaite avec un compte PROVISEUR seul (2xx + 403). |
| PREFET_ETUDES / TEACHER — Multirôle | PASS union (JWT) | Auth PASS ; conformité lecture PASS [V-3, V-4] ; écriture NON TESTÉ | Le JWT seul ne qualifie pas le périmètre. |
| ACCOUNTANT / TEACHER — Multirôle | FAIL | Auth PASS ; conformité FAIL [M-3, M-4] | Distinction authentification / conformité. |
| Parcours non exécutés (navigations, refresh Superadmin/Admin Pays/Admin School, isolation sans contrôle positif) | NON TESTÉ | NON TESTÉ (conservé) | Aucun parcours supplémentaire exécuté ; aucun statut promu sans exécution. |

## 6. Synthèse

| Statut | Profils |
|---|---|
| Authentification et droits démontrés de bout en bout | Superadmin, Admin Pays, Admin School, Préfet, Parent, Élève (Mobile) |
| Authentification et droits du profil seul démontrés (2xx + 403) | Proviseur [V-1, V-2], Directeur [G-10, D-3] |
| Authentification démontrée, droits partiellement démontrés | Secrétaire, Comptable (claim instable au refresh Mobile), Enseignant |
| Bloqués à l'authentification | Surveillant (natif), Directeur adjoint, Superviseur, Conseiller pédagogique, tout rôle personnalisé |
| Écarts de sécurité P0 exécutés | Délégation (S-01 : D-3..D-8), union multirôle (S-03 : M-1..M-4) |
| Multirôle conforme à D5 en lecture | Enseignant + Préfet [V-3, V-4] ; écriture NON TESTÉ |
| Non qualifiés | Toutes navigations UI ; isolation des profils sans contrôle positif (Proviseur, Directeur, Secrétaire, Comptable, Enseignant) |
