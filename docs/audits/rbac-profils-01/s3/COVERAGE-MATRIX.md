# RBAC-PROFILS-01 — S3 — Matrice de couverture

Banc : `backend/lib/rbacProfilsRoleArchive.http.pg.test.js` (HTTP réel, comptes et sessions réels, PostgreSQL
jetable, redémarrage réel du serveur). Unitaire : `backend/lib/rbacProfilsS3RoleArchive.test.js`.
Colonne « Base » : résultat sur `develop` @ `076e36ecb` (mode relevé).

| Exigence du mandat | Cas | Base | HEAD |
|---|---|---|---|
| Archivage interdit si attribué, 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` | A-1 (route RBAC), A-2 (route catalogue) : refus, détail (1 affectation, 1 établissement), aucun identifiant, rôle actif, affectations / droits inchangés, refus audité, droits conservés | archivé (200) | refusé |
| Révocation explicite avant archivage | B-1 : révocation (droits retirés sur la session ouverte), puis archivage 200 | révocation impossible après archivage (403) | OK |
| Aucune cascade | A-1 (refus sans écriture), B-1 : historique de révocation conservé, autres rôles intacts, grants et permissions du catalogue inchangés | — | OK |
| Droits retirés à un rôle archivé, session ouverte comprise | B-2 : rôle archivé encore attribué (état antérieur) → session ouverte, permissions effectives, nouvelle session : aucun droit ; D : idem après redémarrage | permissions effectives conservées | OK |
| Non-recréation au démarrage | D : catalogue et affectations identiques après redémarrage ; rôle système archivé (Proviseur) non réactivé ; aucune affectation active d'un rôle archivé ; démarrage avec un compte dont le seul rôle est archivé | **démarrage impossible** | OK |
| Index associé | D : `idx_user_roles_active_normalized_key` présent, prédicats attendus | non atteint (absent) | OK |
| Concurrence attribution / archivage | C-1 (octroi pendant un archivage), C-2 (archivage pendant un octroi non validé), C-3 (6 courses HTTP parallèles), C-4 (rôle natif) ; invariant « jamais archivé et attribué » | C-2 en échec (archivé et attribué) ; C-1, C-3, C-4 déjà corrects (S1) | OK |
| Isolation entre établissements | A-3 : affectation dans B seulement → refus ; Admin School A ne révoque pas dans B ni n'archive ; E : Admin School B ne révoque pas dans A | — | OK |
| Rôles système protégés | A-4 : Admin School → 403 `ROLE_PROTECTED` ; Enseignant attribué → 409 | Enseignant archivé (200) | OK |
| Clés équivalentes | A-5 : affectation restante sous une autre graphie → 409 | archivé | OK |
| Rôle archivé jamais réattribué | B-1 (personnalisé), D (Proviseur natif), C-1 / C-4 | OK (déjà) | OK |
| Révocation d'un état historique (arbitrage CTO) | E : Admin School habilité 200 ; autre établissement, compte sans droit, rôle non détenu : refus sans écriture | non atteint | OK |
| Rôle inconnu : aucun droit (S3-FIX-01) | F-1 : affectation active + droits copiés d'un rôle reconnu, sans entrée au catalogue → aucun droit (lecture, permissions effectives) ; contrôle : mêmes droits sous la clé reconnue → accordés | non atteint (démarrage) ; `292579e87` : droits accordés | OK |
| Rôle ambigu : aucun droit (S3-FIX-01) | F-2 : seconde entrée active équivalente → aucun droit, session ouverte comprise ; contrôle : ambiguïté levée → droits rétablis | non atteint ; `292579e87` : droits accordés | OK |
| Catalogue illisible (S3-FIX-02) ; rôles protégés | F-3 : table du catalogue indisponible → Enseignant sans aucun droit, rôle personnalisé sans droit, Admin School conservé (contrat protégé) ; catalogue rétabli → droits identiques | non atteint ; `292579e87` : Enseignant 28 droits | OK |
| Démarrage : aucune affectation archivée ou révoquée recréée (S3-FIX-03) | D-H : rôle natif archivé principal (libellé, clé), secondaires (natif, personnalisé), personnalisé principal, affectations révoquées (principal, secondaire) ; contrôle positif (rôles actifs reconstruits) ; historique de révocation conservé | non atteint ; `292579e87` : Proviseur recréé (3 affectations) | OK |
| Contrats Parent, Élève | Banc S2 (parcours Mobile réels Parent : enfant lié seulement, refresh, sessions ; Élève) rejoué sur le code final | — | OK |
| Fail-closed, mode mémoire, moteur, démarrage (SQL) | Unitaire : comptage (prérequis, erreurs, incohérences), `archiveRole` (409, 200, 503), mode mémoire (même règle, source absente → 503, dépôt mémoire complet), états du catalogue (actif, archivé, inconnu, ambigu, protégé ; Parent, Élève), catalogue illisible (erreur, réponse invalide, méthode absente, dépôt sans catalogue, store en erreur), inventaire, backfill et seed (clés natives archivées neutralisées, liste blanche, protégés jamais neutralisés, périmètre `scopeSql` inchangé) | — | 12 / 12 |
