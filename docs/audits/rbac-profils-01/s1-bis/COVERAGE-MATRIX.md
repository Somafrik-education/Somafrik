# RBAC-PROFILS-01 — S1-BIS — Matrice de couverture stricte

Calculée sur la matrice canonique globale (jetons d'exécution seuls, `resolveEffectivePermissionsForPrincipal`),
sans surcharge. En exécution, le garde applique en plus les surcharges et les portées métier de
l'établissement (seule la portée établissement couvre). « COUVERT » = l'acteur peut réinitialiser ou
changer l'identifiant, s'il détient aussi le droit de route.

Droit de route : reset et `PATCH users` ⇒ `Utilisateurs:UPDATE` (Superadmin, Admin Pays, Admin School, Directeur) ;
`PATCH teachers` ⇒ `Enseignants:UPDATE` (Admin School, Préfet).

| Acteur \ cible | Admin School | Directeur | Proviseur | Préfet | Secrétaire | Comptable | Surveillant | Enseignant | Parent | Élève |
|---|---|---|---|---|---|---|---|---|---|---|
| Admin School | soi | ✗ Affectations:DELETE, Notes:CREATE, Bulletins:DELETE | ✗ idem | ✗ + Enseignants:DELETE | ✓ | ✓ | ✓ | ✗ Notes:CREATE | ✓ | ✓ |
| Directeur | ✗ (19) | soi | ✗ Années Académiques:UPDATE | ✗ Enseignants:UPDATE/DELETE | ✗ Abonnements:READ | ✗ Impayés:READ | ✓ | ✓ | ✓ | ✓ |
| Préfet (`PATCH teachers` seul) | ✗ | ✗ | ✗ | soi | ✗ | ✗ | ✓ | ✓ | ✓ | ✓ |
| Proviseur | sans droit de route d'écriture | | | | | | | | | |

Plateforme (exception bornée) : Superadmin → Admin Pays, Admin School ; Admin Pays → Admin School de son
pays ; cible sans aucun autre rôle. Toute autre cible : refus.

Cible multirôle : tous les rôles actifs comptent (ex. Enseignant + Proviseur ⇒ non couvert par le Directeur).
