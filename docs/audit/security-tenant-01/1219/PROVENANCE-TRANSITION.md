# Transition des bases Démo existantes vers la provenance protégée

Statut : procédure documentée uniquement. Aucune activation réelle, aucune adoption automatique, aucune écriture sur une base non jetable.

## Périmètre

Les trois tables `demo_seed_database`, `demo_seed_schools` et `seed_account_provenance`, la fonction de garde `somafrik_seed_provenance_write_guard`, et les fonctions d'écriture `somafrik_record_*`.

Après provisionnement :

- le propriétaire est `somafrik_pedago_reset_owner` (`NOLOGIN`), distinct du runtime ;
- le runtime conserve `SELECT` ;
- le runtime n'a plus `INSERT`, `UPDATE`, `DELETE` ni `TRUNCATE` sur ces tables ;
- `service_role` conserve `SELECT` et perd les privilèges de mutation ainsi que l'`EXECUTE` des fonctions d'écriture ;
- une écriture de provenance protégée provient exclusivement du trigger SECURITY DEFINER AFTER INSERT posé sur users et schools, avec identité du marqueur et ticket de la transaction. UPDATE (y compris sous ticket) n'est jamais une preuve de création. Les writers historiques par identifiant refusent toute écriture, sans EXECUTE pour le runtime, service_role et le rôle de reset. Les helpers JS vérifient seulement la présence de la provenance issue du trigger.
- la purge `demo:reset` passe par une fonction SECURITY DEFINER sans argument appartenant au propriétaire NOLOGIN, qui vérifie le ticket et la correspondance du marqueur avec l'approbation. Le rôle de reset n'a plus TRUNCATE brut ni privilège TRUNCATE par défaut. Le provisionneur borne la purge à la fermeture FK des racines métier, avec RESTRICT et CONTINUE IDENTITY. Un nouveau lien FK exige un reprovisionnement explicite. Approbation, ticket et marqueur de base sont exclus.

La GUC `somafrik.seed_writer` et le verrou consultatif ne suffisent plus après provisionnement.

## Bases concernées

1. Base vierge jamais bootstrapée : suivre le flux actuel, bootstrap approuvé, puis provisionnement, puis `demo:reset`. Le bootstrap pose le marqueur. Le provisionnement transfère ensuite la propriété. Aucune ligne métier préexistante n'est adoptée.
2. Base Démo déjà marquée, objets de provenance conformes, lignes déjà présentes : ne pas réécrire les marqueurs. L'opérateur exécute uniquement le provisionnement, qui transfère la propriété et retire les privilèges de mutation. Les lignes existantes restent inchangées.
3. Base non vierge sans marqueur : refus. Aucun bootstrap, aucun marquage rétroactif des établissements ou des comptes existants.
4. Base marquée dont l'identité (cluster, nom, oid) ne correspond pas : refus. Aucune réparation.
5. Objets de provenance altérés, incomplets, ou sans fonctions d'écriture : refus. Aucune réparation automatique. La remise en conformité est une opération opérateur distincte, hors de ce document, et seulement sur une base jetable explicitement désignée.

## Ordre opérateur

1. Lire l'identité en lecture seule (`demo:bootstrap -- --print-identity`).
2. Vérifier que le marqueur existant correspond à cette identité. S'il est absent sur une base non vierge, arrêter.
3. Exécuter `provision-pedago-demo-reset-role` avec le grantee runtime. Cette étape ne crée pas de provenance et ne marque aucune ligne existante.
4. Appliquer le lockdown privilégié.
5. Redémarrer le runtime et vérifier que `somafrik` et `service_role` ne peuvent ni insérer, ni mettre à jour, ni supprimer une provenance, ni désactiver les triggers, ni remplacer la fonction de garde.
6. Le reset public, s'il est autorisé, reste `demo:reset`, en une transaction. `seed-platform-bulk.js --fresh` est refusé et ne modifie aucune donnée.

## Interdits

- Aucune adoption automatique d'une base existante.
- Aucun `UPDATE` ou `INSERT` de provenance pour « rattraper » des comptes déjà présents.
- Aucune réutilisation de l'autorisation du reset public pour un `--fresh` bulk.
- Aucune intervention sur Render, Supabase, la préproduction ou la production.



## Révision 7 — périmètre de la frontière SQL

Le bootstrap pré-provisionnement reste une opération opérateur sur une base vierge, avant le transfert des objets. Les marqueurs de compte/école issus de ce bootstrap sont capturés par AFTER INSERT, avec le GUC et le verrou de bootstrap ; ceux-ci ne sont pas une autorisation après verrouillage. Les nouvelles sources de provenance sont `seed:insert` ou `reset:insert`; les anciennes lignes ne sont pas réécrites.

Après verrouillage, les nouveaux marqueurs exigent un ticket valide. Le boot/runtime n'émet pas de ticket automatiquement ; une tentative de seed complémentaire nécessitant de nouvelles provenances hors reset échoue sans adoption. Pour exploiter la Démo protégée, démarrer avec le seed automatique désactivé et passer par le cycle opérateur documenté.

Les permissions métier directes du runtime propriétaire des tables ordinaires et de service_role restent celles du contrat existant : cette révision retire l'extension de privilèges TRUNCATE du rôle de reset et protège la capture de provenance. Elle ne prétend pas rendre un propriétaire de table ordinaire incapable de modifier ses propres données par SQL. Une séparation de propriété de toutes les tables métier serait un autre chantier.

Les contre-épreuves SQL doivent couvrir les rôles indirects et le ticket, ainsi que le reset complet et le rollback. Aucune intervention sur un cluster réel.
