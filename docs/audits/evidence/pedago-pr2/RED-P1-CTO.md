# Preuves RED — correctifs CTO P1-01 à P1-04 (exécutés sur 19581a7, avant correction)

## P1-03 / P1-04 — Mobile/src/lib/pedagogicalProgressOffline.isolation.test.ts
```
  errorCode: 'PEDAGO_MUTATION_REPLAY_MISMATCH',
FAIL P1-03: P1-03 : intention de A invisible pour B
FAIL P1-04: P1-04 : corps original jamais modifié
```

## P1-01 / P1-02 — Mobile/src/lib/pedagogicalProgressFamily.selection.test.ts
```
FAIL P1-01 la sélection du StudentSwitcher l'emporte sur le studentId de route: sélection B ≠ route A
FAIL P1-01 parcours notification A → B → C, appels HTTP limités aux enfants rattachés: machine d'état de route absente
FAIL P1-01 identifiant d'élève non rattaché refusé (route et détail): shared.createFamilyJournalController is not a function
FAIL P1-02 page tardive de A jamais ajoutée au journal de B ; erreur tardive ignorée: shared.createFamilyJournalController is not a function
```

## P1-02 — web/src/pages/pedagogicalProgress/ClassJournalPage.isolation.test.tsx
```
      Tests  2 failed | 1 passed (3)
     × une erreur tardive de pagination de A n'apparaît pas sur B 49ms
     × une page tardive de A n'est jamais ajoutée au journal de B ; curseur réinitialisé 176ms
AssertionError: expected <div role="alert" …(1)>…(2)</div> to be null
AssertionError: expected <p><span …(1)></span></p> to be null
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯
```
