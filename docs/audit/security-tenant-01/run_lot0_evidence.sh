#!/usr/bin/env bash
# SECURITY-TENANT-01 / LOT 0 — Rejeu reproductible de toutes les preuves locales.
#
# PORTÉE : instance PostgreSQL LOCALE (loopback) uniquement. Toutes les bases sont créées avec un suffixe
# aléatoire (somafrik_tenant01_*), puis supprimées en fin d'exécution. Aucune base préexistante n'est touchée.
# PRÉREQUIS : psql 16, Node 22, `npm ci` dans backend/, compte superuser LOCAL via PGUSER / PGPASSWORD.
# USAGE     : PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash run_lot0_evidence.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
EVID="$HERE/evidence"
export PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"

# --- Garde locale explicite -----------------------------------------------------------------------
case "$PGHOST" in 127.0.0.1|localhost|::1) ;; *) echo "T01_GUARD : PGHOST non local ($PGHOST)" >&2; exit 2;; esac
[ "${NODE_ENV:-}" = "production" ] && { echo "T01_GUARD : NODE_ENV=production" >&2; exit 2; }
[ -n "${RENDER:-}" ] && { echo "T01_GUARD : environnement Render" >&2; exit 2; }
unset DATABASE_URL

SFX="$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DB_EMPTY="somafrik_tenant01_empty_$SFX"   # boot sans seed
DB_SEED="somafrik_tenant01_seed_$SFX"     # boot avec seed démo (non-prod)
DB_PROTO="somafrik_tenant01_proto_$SFX"   # clone seed + prototype FK
DB_LOCK="somafrik_tenant01_lock_$SFX"     # clone seed, mesures de verrous
DB_STOP="somafrik_tenant01_stop_$SFX"     # clone seed + anomalie injectée (précontrôle STOP)
RO_ROLE="t01_ro_$SFX"
ALL_DBS=("$DB_EMPTY" "$DB_SEED" "$DB_PROTO" "$DB_LOCK" "$DB_STOP")

PSQL=(psql -X -v ON_ERROR_STOP=1)
url() { printf 'postgres://%s:%s@%s:%s/%s' "$PGUSER" "${PGPASSWORD:-}" "$PGHOST" "$PGPORT" "$1"; }
admin() { "${PSQL[@]}" -q -d postgres -c "$1"; }
boot() { # $1 db, $2 seed(true|false) — imprime BOOT_OK / BOOT_FAIL, n'interrompt pas le script
  local skip=true; [ "$2" = "true" ] && skip=""
  (cd "$REPO/backend" && SOMAFRIK_SKIP_DEMO_SEED="$skip" DATABASE_URL="$(url "$1")" \
     node "$HERE/tools/boot-init.js" 2>/dev/null | grep -E '^BOOT_(OK|FAIL)') || true
}
cleanup() {
  for db in "${ALL_DBS[@]}"; do admin "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null 2>&1 || true; done
  admin "DROP ROLE IF EXISTS $RO_ROLE" >/dev/null 2>&1 || true
}
trap cleanup EXIT

BASE="$(git -C "$REPO" merge-base HEAD origin/develop)"
if git -C "$REPO" diff --quiet "$BASE" -- backend; then BACKEND="inchangé depuis develop@$BASE"; else BACKEND="MODIFIÉ par rapport à develop@$BASE"; fi
hdr() { printf '# %s\n# PostgreSQL : %s\n# Backend : %s ; scripts d'"'"'audit : docs/audit/security-tenant-01 (arbre de travail)\n# Bases jetables locales, suffixe %s (supprimées en fin d'"'"'exécution)\n\n' \
  "$1" "$("${PSQL[@]}" -tA -d postgres -c 'SHOW server_version')" "$BACKEND" "$SFX"; }
mkdir -p "$EVID"

# --- 06 : boots (H6 et idempotence) ---------------------------------------------------------------
for db in "${ALL_DBS[@]:0:2}"; do admin "CREATE DATABASE $db"; done
{
  hdr "Boots repository.init() — preuve H6 (témoin seedé) et idempotence (base vide)"
  echo "## Base vide (SOMAFRIK_SKIP_DEMO_SEED=true)"
  echo "boot 1 : $(boot "$DB_EMPTY" false)"
  echo "boot 2 : $(boot "$DB_EMPTY" false)"
  echo
  echo "## Base seedée démo, SANS aucune contrainte ajoutée (témoin H6)"
  echo "boot 1 (seed) : $(boot "$DB_SEED" true)"
  echo "boot 2 (seed) : $(boot "$DB_SEED" true)"
  echo "boot 3 (sans seed) : $(boot "$DB_SEED" false)"
} > "$EVID/06-boot-h6-and-idempotence.txt"

# Les clones sont pris APRÈS le boot 1 seedé uniquement : on recrée la base seedée pour rester sur un état propre.
admin "DROP DATABASE $DB_SEED WITH (FORCE)"; admin "CREATE DATABASE $DB_SEED"
boot "$DB_SEED" true > /dev/null
for db in "$DB_PROTO" "$DB_LOCK" "$DB_STOP"; do admin "CREATE DATABASE $db TEMPLATE $DB_SEED"; done

# --- 01 / 02 : reproduction, prototype, rollback --------------------------------------------------
{ hdr "Reproduction sur develop (sans contrainte) — attendu : baseline"
  "${PSQL[@]}" -v expect=baseline -d "$DB_SEED" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1; } > "$EVID/01-repro-baseline-develop.txt"

{ hdr "Prototype FK composites appliqué sur clone, puis reproduction — attendu : fk (SQLSTATE 23503)"
  "${PSQL[@]}" -d "$DB_PROTO" -f "$HERE/feasibility_composite_fk_prototype.sql" 2>&1
  echo; echo "## Contraintes du prototype"
  "${PSQL[@]}" -d "$DB_PROTO" -c "SELECT conrelid::regclass AS tbl, conname, convalidated, obj_description(oid, 'pg_constraint') AS marker, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname LIKE 't01p\_%' ORDER BY 1, 2"
  echo "## Reproduction"
  "${PSQL[@]}" -v expect=fk -d "$DB_PROTO" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1
  echo; echo "## Ownership : un index homonyme de préfixe t01p_ SANS marqueur doit survivre au rollback"
  "${PSQL[@]}" -q -d "$DB_PROTO" -c "CREATE INDEX t01p_unmarked_probe_idx ON classes (updated_at)"
  echo "## Rollback du prototype"
  "${PSQL[@]}" -d "$DB_PROTO" -f "$HERE/feasibility_composite_fk_prototype.rollback.sql" 2>&1
  echo "## Objets t01p_ restants après rollback (attendu : seul t01p_unmarked_probe_idx)"
  "${PSQL[@]}" -d "$DB_PROTO" -c "SELECT 'constraint' AS kind, conname AS name FROM pg_constraint WHERE conname LIKE 't01p\_%' UNION ALL SELECT 'index', relname FROM pg_class WHERE relname LIKE 't01p\_%' ORDER BY 1, 2"
  "${PSQL[@]}" -q -d "$DB_PROTO" -c "DROP INDEX t01p_unmarked_probe_idx"
  echo "## Reproduction après rollback — attendu : baseline"
  "${PSQL[@]}" -v expect=baseline -d "$DB_PROTO" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1 | tail -3
  echo "## Garde locale : exécution refusée sur la base 'postgres' (attendu : T01_GUARD, code 3)"
  set +e; "${PSQL[@]}" -d postgres -f "$HERE/feasibility_composite_fk_prototype.sql" 2>&1 | grep -E 'T01_GUARD'; echo "exit=${PIPESTATUS[0]}"; set -e
} > "$EVID/02-repro-with-composite-fk-prototype.txt"

# --- 07 : prototype sur base vide, boots, rollback, boot --------------------------------------------
{ hdr "Base vide : prototype → boot × 2 → rollback → boot"
  "${PSQL[@]}" -q -d "$DB_EMPTY" -f "$HERE/feasibility_composite_fk_prototype.sql" && echo "prototype appliqué"
  echo "contraintes t01p validées : $("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%' AND convalidated")"
  echo "boot après prototype 1 : $(boot "$DB_EMPTY" false)"
  echo "boot après prototype 2 : $(boot "$DB_EMPTY" false)"
  echo "contraintes t01p après boots : $("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%' AND convalidated")"
  "${PSQL[@]}" -q -d "$DB_EMPTY" -f "$HERE/feasibility_composite_fk_prototype.rollback.sql" 2>&1 | grep -c 'supprimé' | sed 's/^/objets supprimés par le rollback : /'
  echo "objets t01p restants : $("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%'") contrainte(s), $("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_class WHERE relname LIKE 't01p\_%'") index"
  echo "boot après rollback : $(boot "$DB_EMPTY" false)"
} > "$EVID/07-boot-prototype-rollback-empty-db.txt"

# --- 04 : précontrôle (GO avec compte lecture seule ; STOP sur anomalie injectée) --------------------
admin "CREATE ROLE $RO_ROLE LOGIN PASSWORD '$RO_ROLE'"
for db in "$DB_SEED" "$DB_STOP"; do
  "${PSQL[@]}" -q -d "$db" -c "GRANT USAGE ON SCHEMA public TO $RO_ROLE; GRANT SELECT ON ALL TABLES IN SCHEMA public TO $RO_ROLE"
done
# Anomalie injectée sur le clone STOP uniquement (aucune contrainte n'existe : l'écriture passe, cf. C06).
"${PSQL[@]}" -q -d "$DB_STOP" <<'SQL'
INSERT INTO academic_years (school_id, name) SELECT id, 'T01-STOP' FROM schools WHERE NOT EXISTS (SELECT 1 FROM classes c WHERE c.school_id = schools.id) ORDER BY school_code LIMIT 1;
INSERT INTO classes (school_id, academic_year_id, class_code, name) SELECT y.school_id, y.id, 'T01-STOP-CLS', 'T01 stop' FROM academic_years y WHERE y.name = 'T01-STOP';
UPDATE enrollments SET class_id = (SELECT id FROM classes WHERE class_code = 'T01-STOP-CLS')
 WHERE id = (SELECT id FROM enrollments ORDER BY id LIMIT 1);
SQL
{ hdr "Précontrôle lecture seule"
  echo "## 1. Compte superuser local → refus attendu (compte non lecture seule)"
  set +e
  "${PSQL[@]}" -v expected_db="$DB_SEED" -d "$DB_SEED" -f "$HERE/preflight_cross_tenant_readonly.sql" 2>&1 | grep -E 'role_read_only|T01_PREFLIGHT'; echo "exit=${PIPESTATUS[0]}"
  echo "## 2. Compte lecture seule, expected_db erroné → refus attendu"
  PGUSER="$RO_ROLE" PGPASSWORD="$RO_ROLE" "${PSQL[@]}" -v expected_db=autre_base -d "$DB_SEED" -f "$HERE/preflight_cross_tenant_readonly.sql" 2>&1 | grep -E 'T01_PREFLIGHT'; echo "exit=${PIPESTATUS[0]}"
  echo "## 3. Clone avec anomalie injectée (1 inscription → classe d'un autre établissement) → STOP attendu"
  PGUSER="$RO_ROLE" PGPASSWORD="$RO_ROLE" "${PSQL[@]}" -v expected_db="$DB_STOP" -d "$DB_STOP" -f "$HERE/preflight_cross_tenant_readonly.sql" 2>&1 | grep -E 'VERDICT|T01_PREFLIGHT|EN_class_other_school'; echo "exit=${PIPESTATUS[0]}"
  set -e
  echo "## 4. Base seedée saine, compte lecture seule → GO attendu (sortie complète)"
  PGUSER="$RO_ROLE" PGPASSWORD="$RO_ROLE" "${PSQL[@]}" -v expected_db="$DB_SEED" -d "$DB_SEED" -f "$HERE/preflight_cross_tenant_readonly.sql" 2>&1
} > "$EVID/04-preflight-local-go-stop.txt"

# --- 05 : verrous, mesurés isolément (une instruction par transaction) -----------------------------
locks() { # $1 libellé, $2 SQL exécuté dans une transaction annulée ; affiche les verrous de relation détenus
  "${PSQL[@]}" -tA -F ' | ' -d "$DB_LOCK" <<SQL
BEGIN;
$2
SELECT '$1', relation::regclass, mode, granted FROM pg_locks
 WHERE pid = pg_backend_pid() AND locktype = 'relation'
   AND relation::regclass::text IN ('teacher_assignments', 'enrollments', 'classes', 'subjects', 'teachers', 'students', 'academic_years')
 ORDER BY 2, 3;
ROLLBACK;
SQL
}
FK="ALTER TABLE teacher_assignments ADD CONSTRAINT t01l_fk FOREIGN KEY (school_id, subject_id) REFERENCES subjects (school_id, id)"
{ hdr "Verrous — chaque instruction mesurée seule, dans sa propre transaction (ROLLBACK)"
  echo "Rappel : un verrou de table est conservé jusqu'à la fin de la transaction (COMMIT ou ROLLBACK)."
  echo
  echo "## L1 CREATE UNIQUE INDEX (non CONCURRENTLY) sur le parent"
  locks L1 "CREATE UNIQUE INDEX t01l_idx ON classes (school_id, id);"
  echo "## L2 ADD FOREIGN KEY … NOT VALID seul (parent subjects déjà muni de UNIQUE (school_id, id))"
  locks L2 "$FK NOT VALID;"
  echo "## L3 ADD FOREIGN KEY validée immédiatement (scan dans la même instruction)"
  locks L3 "$FK;"
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "$FK NOT VALID"
  echo "## L4 VALIDATE CONSTRAINT seul (contrainte NOT VALID déjà commitée)"
  locks L4 "ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk;"
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "ALTER TABLE teacher_assignments DROP CONSTRAINT t01l_fk"
  echo "## L5 ADD … NOT VALID puis VALIDATE dans la MÊME transaction : les verrous de L2 restent détenus"
  locks L5 "$FK NOT VALID; ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk;"
  echo
  echo "## L6 Rétention jusqu'au COMMIT : session 1 = ADD … NOT VALID puis pg_sleep(4) ; session 2 tente INSERT / SELECT (lock_timeout 1s)"
  ( "${PSQL[@]}" -q -d "$DB_LOCK" -c "BEGIN; $FK NOT VALID; SELECT pg_sleep(4); ROLLBACK;" >/dev/null 2>&1 & )
  sleep 1.5
  set +e
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; BEGIN; INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) SELECT school_id, teacher_id, class_id, subject_id, academic_year_id, 't01l6' FROM teacher_assignments LIMIT 1; ROLLBACK;" 2>&1 | sed 's/^/S2 INSERT teacher_assignments : /'
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; SELECT count(*) >= 0 FROM teacher_assignments;" 2>&1 | sed 's/^/S2 SELECT teacher_assignments : /'
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; BEGIN; UPDATE subjects SET updated_at = updated_at WHERE id = (SELECT id FROM subjects LIMIT 1); ROLLBACK;" 2>&1 | sed 's/^/S2 UPDATE subjects (parent) : /'
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; SELECT count(*) >= 0 FROM subjects;" 2>&1 | sed 's/^/S2 SELECT subjects (parent) : /'
  sleep 3
  echo
  echo "## L7 VALIDATE n'empêche pas les écritures : session 1 = VALIDATE puis pg_sleep(4) ; session 2 INSERT (lock_timeout 1s)"
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "$FK NOT VALID"
  ( "${PSQL[@]}" -q -d "$DB_LOCK" -c "BEGIN; ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk; SELECT pg_sleep(4); ROLLBACK;" >/dev/null 2>&1 & )
  sleep 1.5
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; BEGIN; INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) SELECT school_id, teacher_id, class_id, subject_id, academic_year_id, 't01l7' FROM teacher_assignments LIMIT 1; ROLLBACK;" 2>&1 | sed 's/^/S2 INSERT teacher_assignments : /'
  sleep 3
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "ALTER TABLE teacher_assignments DROP CONSTRAINT t01l_fk"
  echo
  echo "## L8 lock_timeout côté migration : session 1 = écriture non commitée sur teacher_assignments (4s) ; session 2 ADD … NOT VALID (lock_timeout 1s)"
  ( "${PSQL[@]}" -q -d "$DB_LOCK" -c "BEGIN; UPDATE teacher_assignments SET updated_at = updated_at WHERE id = (SELECT id FROM teacher_assignments LIMIT 1); SELECT pg_sleep(4); ROLLBACK;" >/dev/null 2>&1 & )
  sleep 1.5
  "${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'; $FK NOT VALID;" 2>&1 | sed 's/^/S2 ADD FK : /'
  sleep 3
  echo "contrainte t01l_fk présente après échec : $("${PSQL[@]}" -tA -d "$DB_LOCK" -c "SELECT count(*) FROM pg_constraint WHERE conname = 't01l_fk'")"
  set -e
} > "$EVID/05-lock-modes.txt" 2>&1

# --- 03 : inventaire catalogue -----------------------------------------------------------------------
{ hdr "Inventaire catalogue après repository.init() (base vide, sans seed, après rollback du prototype)"
  "${PSQL[@]}" -d "$DB_EMPTY" \
    -c "SELECT conrelid::regclass AS tbl, conname, contype, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid::regclass::text IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') AND contype IN ('p','u','f','c') ORDER BY 1,2" \
    -c "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') ORDER BY 1,2" \
    -c "SELECT tgrelid::regclass AS tbl, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') ORDER BY 1,2"
} > "$EVID/03-catalog-inventory.txt"

# --- 00 : caractérisation existante ------------------------------------------------------------------
{ hdr "node --test lib/schoolSetupGuided.audit10.pg.test.js (crée et supprime sa propre base)"
  (cd "$REPO/backend" && DATABASE_URL="$(url postgres)" node --test lib/schoolSetupGuided.audit10.pg.test.js 2>&1 \
     | grep -E 'CARACTERISATION|^# (tests|pass|fail|skipped)|^(not )?ok') || true
} > "$EVID/00-audit10-characterization.txt"

echo "Preuves écrites dans $EVID (suffixe $SFX). Nettoyage des bases jetables…"
