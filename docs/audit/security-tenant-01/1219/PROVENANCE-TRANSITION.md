# Transition des bases Démo existantes vers la provenance protégée

Statut : procédure documentée uniquement. Aucune activation réelle, aucune adoption automatique, aucune écriture sur une base non jetable.

## Périmètre

Les trois tables `demo_seed_database`, `demo_seed_schools` et `seed_account_provenance`, la fonction de garde `somafrik_seed_provenance_write_guard`, et les fonctions d'écriture `somafrik_record_*`.

Après provisionnement :

- le propriétaire est `somafrik_pedago_reset_owner` (`NOLOGIN`), distinct du runtime ;
- le runtime conserve `SELECT` ;
- le runtime n'a plus `INSERT`, `UPDATE`, `DELETE` ni `TRUNCATE` sur ces tables ;
- `service_role` conserve `SELECT` et perd les privilèges de mutation ainsi que l'`EXECUTE` des fonctions d'écriture ;
- une écriture de provenance n'est possible que par le canal SECURITY DEFINER, après `SET ROLE somafrik_pedago_demo_reset`. Le runtime n'a plus `EXECUTE` sur ces fonctions. Le canal vérifie le marqueur, l'approbation opérateur et une ligne créée dans la transaction courante.
- la purge `demo:reset` tronque sous le rôle de reset, qui seul conserve `TRUNCATE` sur les tables métier et sur les marqueurs d'établissement et de compte. Le marqueur de base n'est pas tronqué.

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
