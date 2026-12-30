# RBAC-PROFILS-01 — S3 — Règles de sécurité

| Règle | Énoncé | Mise en œuvre |
|---|---|---|
| S3-R1 | Un rôle encore attribué (affectation active non révoquée, clé équivalente, **tout établissement**, plateforme comprise) n'est jamais archivé : 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` (comptages seulement). Révocation explicite d'abord. Vérification impossible → 503 `ROLE_ASSIGNMENTS_UNAVAILABLE`, jamais un archivage non vérifié. | `establishmentRolesService.archiveRole`, `establishmentRolesPgStore.countActiveAssignmentsForRole` (index `idx_user_roles_active_normalized_key`), store mémoire |
| S3-R2 | Un rôle archivé (au moins une entrée du catalogue, aucune active) ne confère **aucun droit**, relu à chaque requête : sessions ouvertes avant l'archivage comprises, et même si une affectation subsiste (état antérieur). Propagé à la portée S2. Rôles système protégés jamais écartés ; rôle sans entrée : comportement existant ; catalogue illisible → rôles personnalisés écartés. | `roleArchiveGuard.withoutArchivedRoleKeys` dans `resolveEffectivePermissionsForPrincipal` |
| S3-R3 | Octroi et archivage du même rôle sérialisés : l'archivage verrouille l'entrée (`FOR UPDATE`) puis compte les affectations **validées** ; l'octroi passe par la garde de délégation S1 (catalogue entier `FOR SHARE`, rôle relu sous verrou). Invariant : jamais un rôle archivé encore attribué par l'API. | `lockRoleForArchive` ; S1 `listDelegationCatalogRows` (inchangé) |
| S3-R4 | Aucune cascade : l'archivage ne modifie que le statut de l'entrée (affectations, historique de révocation, grants, permissions du catalogue intacts). | `archiveRole` |
| S3-R5 | Démarrage : aucun rôle archivé recréé ni réactivé (réconciliation inchangée) ; un rôle hérité ne désignant que des entrées archivées ne bloque pas le démarrage et n'est pas recréé en affectation ; ambiguïté réelle toujours refusée. | `userRolesSchema` (inventaire, backfill) |
| S3-R6 | Un rôle archivé encore attribué reste révocable par une autorité habilitée (dérogation S1 ciblée, arbitrage CTO) ; jamais réattribuable. | `delegationGuard.evaluateArchivedRoleRevocation` |
| S3-R7 | Rôles système protégés (`SUPER_ADMIN`, `COUNTRY_ADMIN`, `SCHOOL_ADMIN`) : archivage refusé (403 `ROLE_PROTECTED`), contrôle refait sous verrou. | `assertNotProtectedArchive` |
| S3-R8 | Archivage réservé au Super Admin (catalogue commun) ; refus audité (`ROLE_ARCHIVE_REFUSED`) sans identifiant de compte ni d'établissement. | `archiveRole` |

## Ordre des verrous

- Archivage : entrée du catalogue (`FOR UPDATE`) → lecture des affectations (sans verrou, READ COMMITTED).
- Octroi / révocation (S1, inchangé) : comptes → portées RBAC (verrous consultatifs) → catalogue (`FOR SHARE`).

Aucun chemin ne prend le catalogue avant les comptes ; l'archivage ne verrouille aucun compte : pas de cycle.
