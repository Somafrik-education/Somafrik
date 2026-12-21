#!/usr/bin/env bash
# SECURITY-TENANT-01 / LOT 0 — Rejeu reproductible de toutes les preuves locales.
#
# PORTÉE   : instance PostgreSQL LOCALE uniquement. Le script refuse un hôte non loopback, PGHOSTADDR non loopback,
#            PGSERVICE / PGSERVICEFILE, et vérifie que le backend PostgreSQL est un processus enfant du postmaster
#            de cette machine (exclut tunnel SSH, proxy et redirection de port).
# EFFET    : bases et rôle créés avec un suffixe aléatoire (somafrik_tenant01_*), puis supprimés en fin d'exécution.
#            Seuls les objets effectivement créés par CE run sont supprimés.
# ÉCHECS   : tout résultat différent de l'attendu arrête le script (code ≠ 0). Rien n'est masqué.
# PRÉREQUIS: psql 16, Node 22, `npm ci` dans backend/, compte superuser LOCAL (PGUSER / PGPASSWORD), lecture de
#            data_directory/postmaster.pid et de /proc (exécution sur la machine qui héberge PostgreSQL).
# USAGE    : PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash run_lot0_evidence.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
EVID="$HERE/evidence"
exec 3>&2
die() { echo "T01_RUNNER ÉCHEC : $*" >&3; exit 1; }

# Rejeu historique : les attentes de boot sont celles du backend audité, pas du HEAD courant.
BASE="1d3429d93b5fd3245e33c3e02628b14d50e37c26"
git -C "$REPO" cat-file -e "$BASE^{commit}" 2>/dev/null || die "SHA historique indisponible : $BASE"
git -C "$REPO" diff --quiet "$BASE" -- backend || die "backend distinct du SHA audité : utiliser un worktree historique jetable"
BACKEND="inchangé depuis develop@$BASE"

# --- Garde locale explicite -----------------------------------------------------------------------
export PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"
case "$PGHOST" in 127.0.0.1|localhost|::1) ;; *) die "PGHOST non local ($PGHOST)";; esac
case "${PGHOSTADDR:-}" in ""|127.0.0.1|::1) ;; *) die "PGHOSTADDR contradictoire (${PGHOSTADDR})";; esac
[ -z "${PGSERVICE:-}" ] || die "PGSERVICE défini : refusé"
[ -z "${PGSERVICEFILE:-}" ] || die "PGSERVICEFILE défini : refusé"
[ "${NODE_ENV:-}" != "production" ] || die "NODE_ENV=production"
[ -z "${RENDER:-}" ] || die "environnement Render"
unset DATABASE_URL

PSQL=(psql -X -v ON_ERROR_STOP=1)
LOCAL_CHECK="$("${PSQL[@]}" -tA -d postgres <<'SQL'
SELECT pg_backend_pid() AS bpid, current_setting('data_directory') AS ddir \gset
\! test "$(awk '/^PPid/{print $2}' /proc/:bpid/status 2>/dev/null)" = "$(head -1 :ddir/postmaster.pid 2>/dev/null)" && echo LOCAL_OK || echo LOCAL_KO
SQL
)"
[ "$LOCAL_CHECK" = "LOCAL_OK" ] || die "le serveur joint n'est pas le postmaster local (tunnel / proxy ?)"

SFX="$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DB_EMPTY="somafrik_tenant01_empty_$SFX"   # boot sans seed
DB_SEED="somafrik_tenant01_seed_$SFX"     # boot avec seed démo (non-prod)
DB_PROTO="somafrik_tenant01_proto_$SFX"   # clone seed + prototype FK
DB_LOCK="somafrik_tenant01_lock_$SFX"     # clone seed, mesures de verrous
DB_STOP="somafrik_tenant01_stop_$SFX"     # clone seed + anomalie injectée (précontrôle STOP)
DB_RLS="somafrik_tenant01_rls_$SFX"       # clone seed + politique RLS filtrante
DB_RI="somafrik_tenant01_ri_$SFX"         # clone seed : fixture H3/H4, triggers RI, session_replication_role
RO_ROLE="t01_ro_$SFX"
CREATED_DBS=()
CREATED_ROLE=""

url() { printf 'postgres://%s:%s@%s:%s/%s' "$PGUSER" "${PGPASSWORD:-}" "$PGHOST" "$PGPORT" "$1"; }
admin() { "${PSQL[@]}" -q -d postgres -c "$1"; }
create_db() { # $1 nom [$2 template]
  if [ -n "${2:-}" ]; then admin "CREATE DATABASE $1 TEMPLATE $2"; else admin "CREATE DATABASE $1"; fi
  CREATED_DBS+=("$1")
}
cleanup() {
  local db
  for db in "${CREATED_DBS[@]}"; do admin "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null 2>&1 || echo "nettoyage : échec DROP $db" >&3; done
  if [ -n "$CREATED_ROLE" ]; then admin "DROP ROLE IF EXISTS $CREATED_ROLE" >/dev/null 2>&1 || echo "nettoyage : échec DROP ROLE" >&3; fi
}
trap cleanup EXIT

# boot <db> <seed:true|false> <attendu : OK | FAIL:<code>> <libellé> — écrit la ligne de résultat, échoue si inattendu
boot() {
  local skip=true out rc
  [ "$2" = "true" ] && skip=""
  set +e
  out="$(cd "$REPO/backend" && SOMAFRIK_SKIP_DEMO_SEED="$skip" DATABASE_URL="$(url "$1")" node "$HERE/tools/boot-init.js" 2>/dev/null | grep -E '^BOOT_(OK|FAIL)')"
  rc=$?
  set -e
  echo "$4 : ${out:-<aucune sortie>} (attendu : $3)"
  case "$3" in
    OK) [ "$out" = "BOOT_OK" ] || die "boot inattendu [$4] : ${out:-rc=$rc}";;
    FAIL:*) [[ "$out" == "BOOT_FAIL ${3#FAIL:} "* ]] || die "boot inattendu [$4] : ${out:-rc=$rc}";;
  esac
}
# expect_fail <motif attendu> <libellé> <commande…> — la commande DOIT échouer avec le motif dans sa sortie
expect_fail() {
  local pat="$1" label="$2" out rc; shift 2
  set +e; out="$("$@" 2>&1)"; rc=$?; set -e
  printf '%s\n' "$out" | grep -E "$pat|role_read_only|VERDICT|IDENTITÉ|EN_class_other_school" || true
  echo "exit=$rc"
  [ "$rc" -ne 0 ] || die "$label : succès inattendu"
  printf '%s\n' "$out" | grep -qE "$pat" || die "$label : motif attendu absent ($pat)"
}
hdr() { printf '# %s\n# PostgreSQL : %s\n# Backend : %s ; scripts d'"'"'audit : docs/audit/security-tenant-01 (arbre de travail)\n# Bases jetables locales, suffixe %s (supprimées en fin d'"'"'exécution)\n\n' \
  "$1" "$("${PSQL[@]}" -tA -d postgres -c 'SHOW server_version')" "$BACKEND" "$SFX"; }

mkdir -p "$EVID"

# --- 06 : boots (H6 et idempotence) ---------------------------------------------------------------
create_db "$DB_EMPTY"; create_db "$DB_SEED"
{
  hdr "Boots repository.init() — preuve H6 (témoin seedé) et idempotence (base vide)"
  echo "## Base vide (SOMAFRIK_SKIP_DEMO_SEED=true)"
  boot "$DB_EMPTY" false OK "boot 1"
  boot "$DB_EMPTY" false OK "boot 2"
  echo
  echo "## Base seedée démo, SANS aucune contrainte ajoutée (témoin H6)"
  boot "$DB_SEED" true OK "boot 1 (seed)"
  boot "$DB_SEED" true FAIL:CANONICAL_SCHOOL_COURSE_AMBIGUOUS "boot 2 (seed)"
  boot "$DB_SEED" false FAIL:CANONICAL_SCHOOL_COURSE_AMBIGUOUS "boot 3 (sans seed)"
} > "$EVID/06-boot-h6-and-idempotence.txt"

# Base seedée propre (un seul boot) pour les clones.
admin "DROP DATABASE $DB_SEED WITH (FORCE)"; admin "CREATE DATABASE $DB_SEED"
boot "$DB_SEED" true OK "boot seed (base de clonage)" > /dev/null
for db in "$DB_PROTO" "$DB_LOCK" "$DB_STOP" "$DB_RLS" "$DB_RI"; do create_db "$db" "$DB_SEED"; done

# --- 01 / 02 : reproduction, prototype, rollback --------------------------------------------------
{ hdr "Reproduction sur develop (sans contrainte) — attendu : baseline (row_count > 0 pour chaque cas accepté)"
  "${PSQL[@]}" -v expect=baseline -d "$DB_SEED" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1
} > "$EVID/01-repro-baseline-develop.txt"

{ hdr "Prototype FK composites appliqué sur clone, puis reproduction — attendu : fk (SQLSTATE 23503 + contrainte attendue)"
  "${PSQL[@]}" -d "$DB_PROTO" -f "$HERE/feasibility_composite_fk_prototype.sql" 2>&1
  echo; echo "## Contraintes du prototype"
  "${PSQL[@]}" -d "$DB_PROTO" -c "SELECT conrelid::regclass AS tbl, conname, convalidated, obj_description(oid, 'pg_constraint') AS marker, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname LIKE 't01p\_%' ORDER BY 1, 2"
  [ "$("${PSQL[@]}" -tA -d "$DB_PROTO" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%' AND convalidated")" = 7 ] || die "prototype : 7 FK validées attendues"
  echo "## Reproduction"
  "${PSQL[@]}" -v expect=fk -d "$DB_PROTO" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1
  echo; echo "## Ownership : un index homonyme de préfixe t01p_ SANS marqueur doit survivre au rollback"
  "${PSQL[@]}" -q -d "$DB_PROTO" -c "CREATE INDEX t01p_unmarked_probe_idx ON classes (updated_at)"
  echo "## Rollback du prototype"
  "${PSQL[@]}" -d "$DB_PROTO" -f "$HERE/feasibility_composite_fk_prototype.rollback.sql" 2>&1
  echo "## Objets t01p_ restants après rollback (attendu : seul t01p_unmarked_probe_idx)"
  LEFT_OBJ="$("${PSQL[@]}" -tA -d "$DB_PROTO" -c "SELECT string_agg(name, ',' ORDER BY name) FROM (SELECT conname AS name FROM pg_constraint WHERE conname LIKE 't01p\_%' UNION ALL SELECT relname FROM pg_class WHERE relname LIKE 't01p\_%') x")"
  echo "$LEFT_OBJ"
  [ "$LEFT_OBJ" = "t01p_unmarked_probe_idx" ] || die "rollback : objets restants inattendus ($LEFT_OBJ)"
  "${PSQL[@]}" -q -d "$DB_PROTO" -c "DROP INDEX t01p_unmarked_probe_idx"
  echo "## Reproduction après rollback — attendu : baseline"
  "${PSQL[@]}" -v expect=baseline -d "$DB_PROTO" -f "$HERE/repro_cross_tenant_writes.sql" 2>&1 | tail -3
  echo "## Garde locale : exécution refusée sur la base 'postgres' (attendu : T01_GUARD)"
  expect_fail 'T01_GUARD' "garde prototype" "${PSQL[@]}" -d postgres -f "$HERE/feasibility_composite_fk_prototype.sql"
  expect_fail 'T01_GUARD' "garde reproduction" "${PSQL[@]}" -d postgres -f "$HERE/repro_cross_tenant_writes.sql"
  expect_fail 'T01_GUARD' "garde rollback" "${PSQL[@]}" -d postgres -f "$HERE/feasibility_composite_fk_prototype.rollback.sql"
} > "$EVID/02-repro-with-composite-fk-prototype.txt"

# --- 07 : prototype sur base vide, boots, rollback, boot --------------------------------------------
{ hdr "Base vide : prototype → boot × 2 → rollback → boot"
  "${PSQL[@]}" -q -d "$DB_EMPTY" -f "$HERE/feasibility_composite_fk_prototype.sql" && echo "prototype appliqué"
  n="$("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%' AND convalidated")"
  echo "contraintes t01p validées : $n"; [ "$n" = 7 ] || die "base vide : 7 FK attendues"
  boot "$DB_EMPTY" false OK "boot après prototype 1"
  boot "$DB_EMPTY" false OK "boot après prototype 2"
  n="$("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%' AND convalidated")"
  echo "contraintes t01p après boots : $n"; [ "$n" = 7 ] || die "boot : contraintes altérées"
  n="$("${PSQL[@]}" -q -d "$DB_EMPTY" -f "$HERE/feasibility_composite_fk_prototype.rollback.sql" 2>&1 | grep -c 'supprimé')"
  echo "objets supprimés par le rollback : $n"; [ "$n" = 10 ] || die "rollback : 10 objets attendus"
  n="$("${PSQL[@]}" -tA -d "$DB_EMPTY" -c "SELECT (SELECT count(*) FROM pg_constraint WHERE conname LIKE 't01p\_%') + (SELECT count(*) FROM pg_class WHERE relname LIKE 't01p\_%')")"
  echo "objets t01p restants : $n"; [ "$n" = 0 ] || die "rollback incomplet"
  boot "$DB_EMPTY" false OK "boot après rollback"
} > "$EVID/07-boot-prototype-rollback-empty-db.txt"

# --- 04 : précontrôle --------------------------------------------------------------------------------
admin "CREATE ROLE $RO_ROLE LOGIN PASSWORD '$RO_ROLE'"; CREATED_ROLE="$RO_ROLE"
for db in "$DB_SEED" "$DB_STOP" "$DB_RLS" "$DB_RI"; do
  "${PSQL[@]}" -q -d "$db" -c "GRANT USAGE ON SCHEMA public TO $RO_ROLE; GRANT SELECT ON ALL TABLES IN SCHEMA public TO $RO_ROLE"
done
# Anomalie injectée sur le clone STOP uniquement (aucune contrainte n'existe : l'écriture passe, cf. C06).
"${PSQL[@]}" -q -d "$DB_STOP" <<'SQL'
INSERT INTO academic_years (school_id, name) SELECT id, 'T01-STOP' FROM schools WHERE NOT EXISTS (SELECT 1 FROM classes c WHERE c.school_id = schools.id) ORDER BY school_code LIMIT 1;
INSERT INTO classes (school_id, academic_year_id, class_code, name) SELECT y.school_id, y.id, 'T01-STOP-CLS', 'T01 stop' FROM academic_years y WHERE y.name = 'T01-STOP';
UPDATE enrollments SET class_id = (SELECT id FROM classes WHERE class_code = 'T01-STOP-CLS')
 WHERE id = (SELECT id FROM enrollments ORDER BY id LIMIT 1);
SQL
# Politique RLS filtrante sur le clone RLS uniquement.
"${PSQL[@]}" -q -d "$DB_RLS" -c "ALTER TABLE enrollments ENABLE ROW LEVEL SECURITY; CREATE POLICY t01_partial ON enrollments FOR SELECT TO $RO_ROLE USING (status <> 'active')"
ro() { PGUSER="$RO_ROLE" PGPASSWORD="$RO_ROLE" "${PSQL[@]}" "$@"; }
fingerprint() { # $1 db
  set +e; ro -v expected_db="$1" -v expected_fingerprint=identify -d "$1" -f "$HERE/preflight_cross_tenant_readonly.sql" 2>/dev/null \
    | sed -n 's/^IDENTITÉ : fingerprint= *\([0-9a-f]\{32\}\).*/\1/p'; set -e
}
PF="$HERE/preflight_cross_tenant_readonly.sql"
{ hdr "Précontrôle lecture seule (gate)"
  echo "## 1. Compte superuser local → refus attendu"
  expect_fail 'n.est pas en lecture seule' "superuser" "${PSQL[@]}" -v expected_db="$DB_SEED" -v expected_fingerprint=identify -d "$DB_SEED" -f "$PF"
  echo "## 2. expected_db erroné → refus attendu"
  expect_fail 'différente de expected_db' "expected_db" ro -v expected_db=autre_base -v expected_fingerprint=identify -d "$DB_SEED" -f "$PF"
  echo "## 3. expected_schema erroné → refus attendu"
  expect_fail 'expected_schema' "expected_schema" ro -v expected_db="$DB_SEED" -v expected_schema=autre -v expected_fingerprint=identify -d "$DB_SEED" -f "$PF"
  echo "## 4. Étape 1 identify → signaux d'identité puis arrêt sans comptage"
  expect_fail 'étape 1 \(identify\) terminée' "identify" ro -v expected_db="$DB_SEED" -v expected_fingerprint=identify -d "$DB_SEED" -f "$PF"
  FP_SEED="$(fingerprint "$DB_SEED")"; [ -n "$FP_SEED" ] || die "empreinte introuvable"
  echo "## 5. Empreinte d'une autre base (clone STOP) → refus attendu"
  expect_fail 'empreinte différente' "empreinte" ro -v expected_db="$DB_STOP" -v expected_fingerprint="$FP_SEED" -d "$DB_STOP" -f "$PF"
  echo "## 6. Politique RLS filtrante → échec attendu (pas de visibilité partielle)"
  expect_fail 'row-level security' "RLS" ro -v expected_db="$DB_RLS" -v expected_fingerprint="$(fingerprint "$DB_RLS")" -d "$DB_RLS" -f "$PF"
  echo "## 7. Anomalie injectée (1 inscription → classe d'un autre établissement) → STOP attendu"
  expect_fail 'VERDICT STOP' "STOP" ro -v expected_db="$DB_STOP" -v expected_fingerprint="$(fingerprint "$DB_STOP")" -d "$DB_STOP" -f "$PF"
  echo "## 8. Base saine → GO attendu (sortie complète)"
  out="$(ro -v expected_db="$DB_SEED" -v expected_fingerprint="$FP_SEED" -d "$DB_SEED" -f "$PF" 2>&1)" || die "GO attendu : échec"
  printf '%s\n' "$out"
  printf '%s\n' "$out" | grep -q 'VERDICT = GO' || die "GO attendu"

  echo "## 9. Fixture H3/H4 (INFO, non bloquant) → GO, info_anomaly_rows = somme EXPLICITE des 4 compteurs H3/H4"
  "${PSQL[@]}" -q -d "$DB_RI" <<'SQL'
-- H3 : la classe d'une affectation existante passe sur une autre année du MÊME établissement.
INSERT INTO academic_years (school_id, name) SELECT c.school_id, 'T01-H3' FROM classes c
 WHERE c.id = (SELECT class_id FROM teacher_assignments ORDER BY id LIMIT 1);
UPDATE classes SET academic_year_id = (SELECT id FROM academic_years WHERE name = 'T01-H3')
 WHERE id = (SELECT class_id FROM teacher_assignments ORDER BY id LIMIT 1);
-- H4 : une classe (sans affectation ni inscription) rattachée à l'année d'un AUTRE établissement.
INSERT INTO classes (school_id, academic_year_id, class_code, name)
SELECT s.id, (SELECT y.id FROM academic_years y WHERE y.school_id <> s.id ORDER BY y.id LIMIT 1), 'T01-H4-CLS', 'T01 H4'
  FROM schools s ORDER BY s.school_code LIMIT 1;
SQL
  FP_RI="$(fingerprint "$DB_RI")"; [ -n "$FP_RI" ] || die "empreinte RI introuvable"
  out="$(ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF" 2>&1)" || die "fixture H3/H4 : GO attendu"
  printf '%s\n' "$out" | grep -E '_H[34] |VERDICT'
  sum="$(printf '%s\n' "$out" | awk -F' *\\| *' '$1 ~ /INFO/ && $2 ~ /^(TA_info_year_differs_from_class_year_H3|EN_info_year_differs_from_class_year_H3|CLS_info_year_other_school_H4|CLS_info_orphan_year_H4)$/ {s += $3} END {print s + 0}' | head -1)"
  h4="$(printf '%s\n' "$out" | awk -F' *\\| *' '$2 == "CLS_info_year_other_school_H4" {print $3; exit}')"
  echo "somme explicite H3/H4 = $sum ; CLS_info_year_other_school_H4 = $h4"
  [ "${h4:-0}" -ge 1 ] || die "fixture H4 non détectée"
  [ "$sum" -ge 2 ] || die "fixture H3/H4 : au moins 2 anomalies attendues"
  printf '%s\n' "$out" | grep -Eq "VERDICT = GO .*info_anomaly_rows = $sum \\)" || die "info_anomaly_rows différent de la somme explicite ($sum)"

  echo "## 10. Trigger RI d'une FK existante en mode REPLICA (R) → STOP attendu (R seul ≠ actif en origin)"
  TRG="$("${PSQL[@]}" -tA -d "$DB_RI" -c "SELECT t.tgname FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint WHERE c.contype = 'f' AND c.conrelid = 'teacher_assignments'::regclass AND c.confrelid = 'classes'::regclass AND t.tgrelid = 'classes'::regclass ORDER BY 1 LIMIT 1")"
  [ -n "$TRG" ] || die "trigger RI introuvable"
  "${PSQL[@]}" -q -d "$DB_RI" -c "ALTER TABLE classes ENABLE REPLICA TRIGGER \"$TRG\""
  expect_fail 'VERDICT STOP' "RI replica" ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF"
  out="$(ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF" 2>&1)" || true  # STOP attendu (code 3), vérifié par expect_fail ci-dessus
  printf '%s\n' "$out" | grep -E 'FK_ri_triggers_not_origin *\| *1$' || die "FK_ri_triggers_not_origin = 1 attendu"
  "${PSQL[@]}" -q -d "$DB_RI" -c "ALTER TABLE classes ENABLE TRIGGER \"$TRG\""

  echo "## 11. session_replication_role = replica forcé sur la base → STOP attendu"
  admin "ALTER DATABASE $DB_RI SET session_replication_role = replica"
  expect_fail 'VERDICT STOP' "session_replication_role" ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF"
  out="$(ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF" 2>&1)" || true  # STOP attendu (code 3), vérifié par expect_fail ci-dessus
  printf '%s\n' "$out" | grep -E 'ENV_session_replication_role_not_origin *\| *2$' || die "ENV_session_replication_role_not_origin = 2 attendu (session + forçage base)"
  admin "ALTER DATABASE $DB_RI RESET session_replication_role"
  ro -v expected_db="$DB_RI" -v expected_fingerprint="$FP_RI" -d "$DB_RI" -f "$PF" 2>&1 | grep -q 'VERDICT = GO' || die "GO attendu après restauration"
  echo "restauration : GO"
} > "$EVID/04-preflight-local-go-stop.txt"

# --- 05 : verrous ------------------------------------------------------------------------------------
REL_FILTER="('teacher_assignments', 'enrollments', 'classes', 'subjects', 'teachers', 'students', 'academic_years')"
locks() { # $1 libellé, $2 SQL dans une transaction annulée ; imprime « table | mode »
  "${PSQL[@]}" -tA -F ' | ' -d "$DB_LOCK" <<SQL | grep -E '^[a-z_]+ \| [A-Za-z]+Lock$'
BEGIN;
$2
SELECT relation::regclass, mode FROM pg_locks
 WHERE pid = pg_backend_pid() AND locktype = 'relation' AND granted AND relation::regclass::text IN $REL_FILTER
 ORDER BY 1, 2;
ROLLBACK;
SQL
}
assert_has()  { printf '%s\n' "$1" | grep -qx "$2" || die "verrou attendu absent [$3] : $2"; }
assert_none() { ! printf '%s\n' "$1" | grep -q "$2" || die "verrou inattendu [$3] : $2"; }
FK="ALTER TABLE teacher_assignments ADD CONSTRAINT t01l_fk FOREIGN KEY (school_id, subject_id) REFERENCES subjects (school_id, id)"
ADV=71010
wait_until() { # $1 SQL booléen, $2 libellé
  local i
  for i in $(seq 1 100); do
    [ "$("${PSQL[@]}" -tA -d "$DB_LOCK" -c "$1")" = "t" ] && return 0
    sleep 0.1
  done
  die "synchronisation : $2"
}
hold_start() { # verrou consultatif détenu par le runner : S1 l'attendra après avoir pris ses verrous
  coproc HOLD { "${PSQL[@]}" -q -d "$DB_LOCK"; }
  echo "SELECT pg_advisory_lock($ADV);" >&"${HOLD[1]}"
  wait_until "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $ADV AND granted)" "verrou consultatif du runner"
}
hold_release() { echo "SELECT pg_advisory_unlock($ADV);" >&"${HOLD[1]}"; echo '\q' >&"${HOLD[1]}"; wait "$HOLD_PID" || true; }
s1_start() { # $1 SQL pris par S1 avant d'attendre le verrou consultatif ; $2 table, $3 mode attendu
  "${PSQL[@]}" -q -d "$DB_LOCK" >/dev/null 2>&1 <<SQL &
SET application_name = 't01_s1';
BEGIN;
$1
SELECT pg_advisory_lock($ADV);
ROLLBACK;
SQL
  S1_PID=$!
  wait_until "SELECT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
                WHERE a.application_name = 't01_s1' AND l.locktype = 'relation' AND l.relation = '$2'::regclass
                  AND l.mode = '$3' AND l.granted)
          AND EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 't01_s1' AND wait_event_type = 'Lock' AND wait_event = 'advisory')" \
    "S1 détient $3 sur $2 et attend"
  echo "S1 : $3 sur $2 acquis et détenu (synchronisé sur pg_locks, sans sleep)"
}
s1_end() { hold_release; wait "$S1_PID" || die "S1 a échoué"; }
s2() { # $1 libellé, $2 attendu (OK|TIMEOUT), $3 SQL
  local out rc
  set +e; out="$("${PSQL[@]}" -tA -d "$DB_LOCK" -c "SET lock_timeout = '1s'" -c "$3" 2>&1)"; rc=$?; set -e
  if [ "$rc" -eq 0 ]; then echo "S2 $1 : OK"; else echo "S2 $1 : $(printf '%s\n' "$out" | grep -m1 ERROR)"; fi
  case "$2" in
    OK) [ "$rc" -eq 0 ] || die "S2 $1 : succès attendu";;
    TIMEOUT) printf '%s\n' "$out" | grep -q 'lock timeout' || die "S2 $1 : lock timeout attendu";;
  esac
}
INS_TA="BEGIN; INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) SELECT school_id, teacher_id, class_id, subject_id, academic_year_id, 't01lk' FROM teacher_assignments LIMIT 1; ROLLBACK;"
{ hdr "Verrous — chaque instruction mesurée seule, dans sa propre transaction (ROLLBACK) ; scénarios concurrents synchronisés sur pg_locks"
  echo "Rappel : un verrou de table est conservé jusqu'à la fin de la transaction (COMMIT ou ROLLBACK)."
  echo
  echo "## L1 CREATE UNIQUE INDEX (non CONCURRENTLY) sur le parent"
  L="$(locks L1 "CREATE UNIQUE INDEX t01l_idx ON classes (school_id, id);")"; echo "$L"
  assert_has "$L" "classes | ShareLock" L1
  echo "## L2 ADD FOREIGN KEY … NOT VALID seul"
  L="$(locks L2 "$FK NOT VALID;")"; echo "$L"
  assert_has "$L" "teacher_assignments | ShareRowExclusiveLock" L2; assert_has "$L" "subjects | ShareRowExclusiveLock" L2
  assert_none "$L" "AccessExclusiveLock" L2
  echo "## L3 ADD FOREIGN KEY validée immédiatement"
  L="$(locks L3 "$FK;")"; echo "$L"
  assert_has "$L" "teacher_assignments | ShareRowExclusiveLock" L3; assert_has "$L" "subjects | ShareRowExclusiveLock" L3
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "$FK NOT VALID"
  echo "## L4 VALIDATE CONSTRAINT seul (contrainte NOT VALID déjà commitée)"
  L="$(locks L4 "ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk;")"; echo "$L"
  assert_has "$L" "teacher_assignments | ShareUpdateExclusiveLock" L4; assert_none "$L" "ShareRowExclusiveLock" L4
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "ALTER TABLE teacher_assignments DROP CONSTRAINT t01l_fk"
  echo "## L5 ADD … NOT VALID puis VALIDATE dans la MÊME transaction"
  L="$(locks L5 "$FK NOT VALID; ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk;")"; echo "$L"
  assert_has "$L" "teacher_assignments | ShareRowExclusiveLock" L5; assert_has "$L" "subjects | ShareRowExclusiveLock" L5
  echo
  echo "## L6 Rétention jusqu'au COMMIT : S1 = ADD … NOT VALID non commité ; S2 (lock_timeout 1s)"
  hold_start; s1_start "$FK NOT VALID;" teacher_assignments ShareRowExclusiveLock
  s2 "INSERT teacher_assignments" TIMEOUT "$INS_TA"
  s2 "SELECT teacher_assignments" OK "SELECT count(*) FROM teacher_assignments"
  s2 "UPDATE subjects (parent)" TIMEOUT "BEGIN; UPDATE subjects SET updated_at = updated_at WHERE id = (SELECT id FROM subjects LIMIT 1); ROLLBACK;"
  s2 "SELECT subjects (parent)" OK "SELECT count(*) FROM subjects"
  s1_end
  echo
  echo "## L7 VALIDATE n'empêche pas les écritures : S1 = VALIDATE non commité ; S2 INSERT"
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "$FK NOT VALID"
  hold_start; s1_start "ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01l_fk;" teacher_assignments ShareUpdateExclusiveLock
  s2 "INSERT teacher_assignments" OK "$INS_TA"
  s1_end
  "${PSQL[@]}" -q -d "$DB_LOCK" -c "ALTER TABLE teacher_assignments DROP CONSTRAINT t01l_fk"
  echo
  echo "## L8 lock_timeout côté migration : S1 = écriture non commitée sur teacher_assignments ; S2 = ADD … NOT VALID"
  hold_start; s1_start "UPDATE teacher_assignments SET updated_at = updated_at WHERE id = (SELECT id FROM teacher_assignments LIMIT 1);" teacher_assignments RowExclusiveLock
  s2 "ADD FK NOT VALID" TIMEOUT "$FK NOT VALID"
  s1_end
  n="$("${PSQL[@]}" -tA -d "$DB_LOCK" -c "SELECT count(*) FROM pg_constraint WHERE conname = 't01l_fk'")"
  echo "contrainte t01l_fk présente après échec : $n"; [ "$n" = 0 ] || die "L8 : contrainte partielle"
} > "$EVID/05-lock-modes.txt"

# --- 03 : inventaire catalogue -----------------------------------------------------------------------
{ hdr "Inventaire catalogue après repository.init() (base vide, sans seed, après rollback du prototype)"
  "${PSQL[@]}" -d "$DB_EMPTY" \
    -c "SELECT conrelid::regclass AS tbl, conname, contype, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid::regclass::text IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') AND contype IN ('p','u','f','c') ORDER BY 1,2" \
    -c "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') ORDER BY 1,2" \
    -c "SELECT tgrelid::regclass AS tbl, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('teacher_assignments','enrollments','classes','subjects','teachers','students','academic_years') ORDER BY 1,2"
} > "$EVID/03-catalog-inventory.txt"

# --- 00 : caractérisation existante (échec = arrêt) ----------------------------------------------------
{ hdr "node --test lib/schoolSetupGuided.audit10.pg.test.js (crée et supprime sa propre base)"
  set +e
  out="$(cd "$REPO/backend" && DATABASE_URL="$(url postgres)" node --test lib/schoolSetupGuided.audit10.pg.test.js 2>&1)"; rc=$?
  set -e
  printf '%s\n' "$out" | grep -E 'CARACTERISATION|^# (tests|pass|fail|skipped)|^(not )?ok'
  echo "exit=$rc"
  [ "$rc" -eq 0 ] || die "audit10 : code de sortie $rc"
  printf '%s\n' "$out" | grep -qx '# fail 0' || die "audit10 : échecs"
  printf '%s\n' "$out" | grep -qx '# skipped 0' || die "audit10 : tests sautés"
} > "$EVID/00-audit10-characterization.txt"

echo "OK : preuves écrites dans $EVID (suffixe $SFX). Nettoyage des seuls objets créés par ce run."
