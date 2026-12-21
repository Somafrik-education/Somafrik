# RBAC-PROFILS-01 — Matrice de qualification

Base : `develop@8f17f00` (code produit identique à `398290d`). Banc : PostgreSQL 16 local jetable + `backend/server.js` réel (cf. `EVIDENCE.md` §2).
Les identifiants entre crochets renvoient à `evidence/repro-run.json`.

Règles :
- **PASS** uniquement sur exécution HTTP réelle (ou moteur in-process sur la même base) avec résultat conforme.
- **FAIL** : exécution reproduite avec résultat non conforme au besoin.
- **NON TESTÉ** : pas d'exécution ; une analyse de code éventuelle est indiquée entre parenthèses mais **ne vaut pas PASS**.
- Navigation Web / Mobile : aucun navigateur ni appareil n'a été piloté ⇒ **NON TESTÉ** pour tous les profils
  (prédiction par code indiquée, cf. `ROOT-CAUSES.md` RC-10/RC-11).

## 1. Profils natifs

| Profil | Création | Attribution | Identification | Authentification | JWT | Refresh | Droits effectifs | Nav. Web | Nav. Mobile | Multirôle | Isolation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| SUPER_ADMIN | NON TESTÉ (seed) | NON TESTÉ (seed) | n/a (pas de Mobile) | PASS Web [SETUP-1] | PASS [SETUP-1] | NON TESTÉ | PASS refus données scolaires [G-7] | NON TESTÉ | n/a | n/a | PASS [G-7] |
| COUNTRY_ADMIN | NON TESTÉ (seed) | NON TESTÉ (seed) | n/a | PASS Web [G-8] | PASS `roleKeys:["COUNTRY_ADMIN"]` [G-8] | NON TESTÉ | PASS refus données scolaires [G-9] | NON TESTÉ | n/a | n/a | PASS [G-9] ; inter-pays NON TESTÉ |
| SCHOOL_ADMIN | NON TESTÉ (seed) | PASS refus par Admin School [G-3] | NON TESTÉ | PASS Web [SETUP-2, SETUP-3] | PASS [SETUP-2] | NON TESTÉ | PASS contrôles [G-1, G-2, G-6] | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS [G-4] |
| PROVISEUR | NON TESTÉ (seed) | **FAIL** sécurité : attribuable par Directeur [G-10] | PASS `principal` [B-NAT-IDENTIFY-PROVISEUR] | PASS Web + Mobile [B-NAT-WEB/MOB-PROVISEUR] | PASS [B-NAT-MOB-PROVISEUR] | PASS [B-NAT-REFRESH-PROVISEUR] | PASS 75 perms [B-NAT-EFF-PROVISEUR] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| PRINCIPAL (Directeur) | NON TESTÉ (seed) | NON TESTÉ | PASS `principal` | PASS Web + Mobile [B-NAT-*-PRINCIPAL] | PASS | PASS | PASS 80 perms ; **FAIL** délégation [G-10] | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS auto-attribution refusée [G-12] |
| PREFET_ETUDES | NON TESTÉ (seed) | PASS [C-PREFET-GRANT, C-PREFET-DB] | PASS `prefet` [C-PREFET-IDENTIFY] | PASS Web + Mobile [B-NAT-*-PREFET_ETUDES, C-PREFET-WEB, C-RELOG-*] | PASS | PASS | PASS 76 perms ; révocation effective [C-REVOKE-2..4] | NON TESTÉ | NON TESTÉ | PASS (union) [B-MULTI-*-TEACHER+PREFET_ETUDES] | NON TESTÉ |
| SECRETARY | NON TESTÉ (seed) | NON TESTÉ | PASS [B-NAT-IDENTIFY-SECRETARY] | PASS Web + Mobile | PASS | PASS | PASS 39 perms ; grant refusé [G-13] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| ACCOUNTANT | NON TESTÉ (seed) | NON TESTÉ | PASS `accountant` | PASS Web + Mobile | **FAIL** cohérence : `role:"accountant"` au login Mobile, `"Comptable"` après refresh (RC-13) | PASS | PASS 7 perms | NON TESTÉ | NON TESTÉ | PASS Web [B-MULTI-WEB-ACCOUNTANT+SUPERVISOR] | NON TESTÉ |
| SUPERVISOR (Surveillant) | NON TESTÉ (seed) | PASS [C-SURVEILLANT-GRANT, C-SURVEILLANT-DB] | **FAIL** 403 [B-NAT-IDENTIFY-SUPERVISOR, C-SURVEILLANT-IDENTIFY] | **FAIL** Web 403, Mobile 401 [B-NAT-WEB/MOB-SUPERVISOR] | FAIL (non émis) | NON TESTÉ (pas de session) | PASS moteur 6 perms [C-SURVEILLANT-ENGINE] | NON TESTÉ (inatteignable) | NON TESTÉ (`roleHomeConfig` sans SUPERVISOR) | **FAIL** [B-MULTI-WEB-TEACHER+SUPERVISOR, B-MULTI-MOB-*-supervisor] | NON TESTÉ |
| TEACHER | NON TESTÉ (seed) | NON TESTÉ | PASS `teacher` | PASS Web + Mobile | PASS | PASS | PASS 28 perms | NON TESTÉ | NON TESTÉ | **FAIL** périmètre (S-03, analyse + 76 perms en session `teacher`) [B-MULTI-MOB-TEACHER+PREFET_ETUDES-teacher] | NON TESTÉ |
| PARENT | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS isolation via tests existants à jeton forgé (`parentAttendanceIsolation`, EVIDENCE §4) | NON TESTÉ | NON TESTÉ | NON TESTÉ | PASS (test existant) |
| STUDENT | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |

## 2. Profils personnalisés (créés par API)

| Profil | Création | Attribution | Identification | Authentification | JWT | Refresh | Droits effectifs | Nav. Web | Nav. Mobile | Multirôle | Isolation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Directeur adjoint (`DIRECTEUR_ADJOINT`) | PASS [C-1] ; matrice [C-3] | PASS [C-DIRADJ-GRANT, C-DIRADJ-DB] | **FAIL** 403 [C-DIRADJ-IDENTIFY] | **FAIL** Web 403 [C-DIRADJ-WEB] ; Mobile 401 pour 4 slugs [C-DIRADJ-MOB-*] | FAIL (non émis) | NON TESTÉ | PASS moteur 3 perms [C-DIRADJ-ENGINE] ; **FAIL** archivage sans effet [C-ARCH-1, C-ARCH-2] | NON TESTÉ | NON TESTÉ (alias Mobile `ADJOINT` ≠ clé serveur) | NON TESTÉ | PASS code établissement B refusé [G-5] |
| Superviseur (`SUPERVISEUR`) | PASS [C-2] (permissions de création ignorées) | PASS [C-SUPERVISEUR-GRANT] | **FAIL** 403 | **FAIL** Web 403 / Mobile 401 | FAIL | NON TESTÉ | **FAIL** 0 perm [C-SUPERVISEUR-ENGINE] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |
| Conseiller pédagogique | PASS [C-ACC-1] ; matrice [C-ACC-2] | PASS [C-CONSPED-GRANT] mais clé accentuée [C-CONSPED-DB] | **FAIL** 403 | **FAIL** Web 403 / Mobile 401 | FAIL | NON TESTÉ | **FAIL** 0 perm : clé `CONSEILLER_PÉDAGOGIQUE` ≠ `CONSEILLER_PEDAGOGIQUE` [C-ACC-3, C-CONSPED-ENGINE] | NON TESTÉ | NON TESTÉ | NON TESTÉ | NON TESTÉ |

Transverse : redémarrage du dépôt après archivage ⇒ **FAIL** `USER_ROLES_MIGRATION_AMBIGUOUS` [C-BOOT-1].
Renommage : **FAIL** besoin par établissement — « Censeur » visible en A et en B [E-1..E-3] ; identité technique
conservée (PASS) ; contrôle d'accès au renommage global PASS [G-6].

## 3. Parité Web / Mobile natif

| Profil | Web (`/api/backoffice/login`) | Mobile (`/api/identify` + `/api/login`) | Parité | Cause |
|---|---|---|---|---|
| Proviseur, Directeur, Préfet, Secrétaire, Enseignant | 200 | 200 | PASS | — |
| Comptable | 200 `Comptable` | 200 `accountant` puis `Comptable` au refresh | **FAIL** libellé JWT | RC-13 |
| Surveillant natif | 403 | 403 / 401 | égalité dans l'échec | RC-01, RC-02 |
| Rôles personnalisés | 403 | 403 / 401 | égalité dans l'échec | RC-01, RC-02, RC-04 |
| TEACHER+SUPERVISOR | 403 | 200 en `teacher` seulement | **FAIL** | RC-01 (rôle primaire), RC-02 |
| ACCOUNTANT+SUPERVISOR | 200 | 200 en `accountant`, 401 en `supervisor` | **FAIL** | RC-02 |
| Navigation (menus/onglets) | statique par libellé + permissions | `roleHomeConfig`/`roleTabCatalog` statiques | NON TESTÉ (analyse : divergente) | RC-10, RC-11 |
| Libellés effectifs | `effectiveRoleLabel` global | libellés Mobile codés (`canonicalRoleIdentity`) | NON TESTÉ (analyse : divergente) | RC-14 |

## 4. Synthèse

| Statut | Profils |
|---|---|
| Fonctionnels de bout en bout (auth + droits) | Proviseur, Directeur, Préfet, Secrétaire, Comptable, Enseignant, Admin School, Superadmin, Admin Pays (Web) |
| Bloqués à l'authentification | Surveillant (natif), Directeur adjoint, Superviseur, Conseiller pédagogique, tout rôle personnalisé |
| Non qualifiés | Parent, Élève (authentification) ; toutes navigations UI ; isolation inter-pays |
