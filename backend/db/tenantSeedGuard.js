"use strict";

/**
 * SECURITY-TENANT-01 / H2 (#1213) — garde des upserts de seed sur codes uniques globalement.
 *
 * `classes.class_code`, `teachers.teacher_code` et `students.student_code` sont uniques sur toute
 * la base, tous établissements confondus. Un `INSERT … ON CONFLICT (<code>) DO UPDATE … RETURNING id`
 * non borné renommait donc la ligne d'un AUTRE établissement et renvoyait son id, ensuite réutilisé
 * dans enrollments / teacher_assignments sous le school_id courant.
 *
 * Les seeds bornent désormais la mise à jour au même établissement
 * (`DO UPDATE … WHERE <table>.school_id = EXCLUDED.school_id`). En cas de collision avec un autre
 * établissement, PostgreSQL ne modifie rien et ne renvoie aucune ligne : ce module transforme cette
 * absence en erreur explicite, qui annule la transaction du seed. Aucun renommage, aucune
 * réutilisation, aucune suppression ni réattribution de données.
 */

const TENANT_SEED_CODE_COLLISION = "TENANT_SEED_CODE_COLLISION";

/**
 * Renvoie la ligne de l'upsert borné ; lève si aucune ligne n'a été renvoyée, c'est-à-dire si le
 * code appartient déjà à un autre établissement.
 */
function requireSameTenantRow(row, { table, codeColumn, code, schoolId }) {
  if (row && row.id) return row;
  const error = new Error(
    `SECURITY-TENANT-01/H2 : ${table}.${codeColumn}=${JSON.stringify(String(code))} appartient déjà à un autre ` +
      `établissement que ${schoolId}. Seed refusé : aucun renommage ni réutilisation inter-établissements.`,
  );
  error.code = TENANT_SEED_CODE_COLLISION;
  error.table = table;
  throw error;
}

module.exports = { TENANT_SEED_CODE_COLLISION, requireSameTenantRow };
