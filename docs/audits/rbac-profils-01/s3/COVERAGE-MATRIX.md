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
| Fail-closed, mode mémoire, moteur, démarrage (SQL) | Unitaire : comptage (prérequis, erreurs, incohérences), `archiveRole` (409, 200, 503), mode mémoire (même règle, source absente → 503, dépôt mémoire complet), moteur (archivé écarté, protégé / sans entrée conservé, catalogue illisible), inventaire et backfill du démarrage | — | 10 / 10 |
