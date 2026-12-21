#!/usr/bin/env bash
# SECURITY-TENANT-01 / rôle RO — exécution intégrale de la procédure sur PostgreSQL 16 LOCAL jetable.
# Propriétaire simulé NON superuser avec CREATEROLE (profil probable de l'utilisateur Render par défaut).
# Données fictives. Aucun accès distant. Usage (racine du dépôt, dépendances backend installées) :
#   PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… [OTHER_PGPORT=<port d'un 2e cluster local jetable>] \
#     NODE_ENV=test RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER=<id> bash docs/audit/security-tenant-01/ro/ro_probe_local.sh
# OTHER_PGPORT (facultatif) : second cluster local, même superuser, pour la révocation sur un MAUVAIS cluster portant
# un rôle homonyme (marqueur recopié). Sans lui, ce cas est rejoué par un expected_cluster faux sur le même cluster.
set -uo pipefail
die() { echo "REFUS : $*" >&2; exit 2; }
case "${PGHOST:-}" in 127.0.0.1|localhost|::1) ;; *) die "PGHOST doit être loopback";; esac
[ "${NODE_ENV:-}" = test ] || die "NODE_ENV=test requis"
[ -z "${RENDER:-}${PGSERVICE:-}${PGSERVICEFILE:-}${PGHOSTADDR:-}${PGOPTIONS:-}" ] || die "environnement ou surcharge de connexion interdite"
export PGPORT="${PGPORT:-5432}"
[[ "$PGPORT" =~ ^[0-9]+$ ]] || die "port invalide"
# Approbation explicite d'un cluster local dédié, avec sentinelle et aucune base métier.
guard_cluster() {
  local port="$1" expected="$2" actual local_check
  [[ "$port" =~ ^[0-9]+$ && "$expected" =~ ^[0-9]{6,20}$ ]] || die "identifiant système de cluster approuvé requis"
  actual=$(psql -X -qAt -v ON_ERROR_STOP=1 -p "$port" -d postgres <<'SQL'
BEGIN READ ONLY;
SELECT CASE WHEN
  (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname='somafrik_disposable_test_cluster'
    AND pg_catalog.shobj_description(oid,'pg_database')='somafrik:disposable-test-cluster')
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname NOT IN ('postgres','template0','template1','somafrik_disposable_test_cluster'))
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN ('somafrik_audit_ro','somafrik_ro_probe_owner'))
  THEN (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) ELSE 'REFUS' END;
ROLLBACK;
SQL
) || die "lecture du cluster impossible"
  [ "$actual" = "$expected" ] || die "cluster non jetable, non approuvé ou noms réservés déjà présents"
  local_check=$(psql -X -qAt -v ON_ERROR_STOP=1 -p "$port" -d postgres <<'SQL'
SELECT pg_backend_pid() AS bpid, current_setting('data_directory') AS ddir \gset
\! test "$(awk '/^PPid/{print $2}' /proc/:bpid/status 2>/dev/null)" = "$(head -1 :ddir/postmaster.pid 2>/dev/null)" && echo LOCAL_OK || echo LOCAL_KO
SQL
) || die "preuve du postmaster local impossible"
  [ "$local_check" = LOCAL_OK ] || die "serveur non local (proxy/tunnel)"
}
guard_cluster "$PGPORT" "${RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER:-}"
if [ -n "${OTHER_PGPORT:-}" ]; then
  [ "$OTHER_PGPORT" != "$PGPORT" ] && [ "${OTHER_RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER:-}" != "${RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER:-}" ] || die "second cluster distinct requis"
  guard_cluster "$OTHER_PGPORT" "${OTHER_RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER:-}"
fi
ROOT=$(git rev-parse --show-toplevel) || exit 2; cd "$ROOT"; RO=docs/audit/security-tenant-01/ro
D=somafrik_ro_probe; DO=somafrik_ro_probe_other; OWN=somafrik_ro_probe_owner; OWNPW="probe-owner-$$-$RANDOM"; ROPW="probe-ro-$$-$RANDOM"
SU="psql -X -q -v ON_ERROR_STOP=1 -d postgres"
cleanup() { $SU -c "DROP DATABASE IF EXISTS $D WITH (FORCE)" 2>/dev/null; $SU -c "DROP DATABASE IF EXISTS $DO WITH (FORCE)" 2>/dev/null
  $SU -c "DROP DATABASE IF EXISTS somafrik_ro_probe_closed WITH (FORCE)" 2>/dev/null
  $SU -c "DROP ROLE IF EXISTS somafrik_audit_ro" 2>/dev/null; $SU -c "DROP ROLE IF EXISTS $OWN" 2>/dev/null; }
# Pas de nettoyage initial : les noms préexistants sont refusés par la garde.
$SU -c "CREATE ROLE $OWN LOGIN CREATEROLE NOSUPERUSER PASSWORD '$OWNPW'"
$SU -c "CREATE DATABASE $D OWNER $OWN"; $SU -c "CREATE DATABASE $DO OWNER $OWN"
# Schéma applicatif créé par le propriétaire (comme en préproduction), puis 2 établissements fictifs.
PGUSER=$OWN PGPASSWORD=$OWNPW DATABASE_URL="postgresql://$OWN@$PGHOST:$PGPORT/$D" SOMAFRIK_SKIP_DEMO_SEED=true node -e 'const {createPostgresRepository}=require("./backend/db/repositoryFactory");(async()=>{const r=createPostgresRepository(process.env.DATABASE_URL);await r.init();await r.close?.();})().catch(e=>{console.error(e.message);process.exit(1)})' >/dev/null 2>&1 \
  || { echo "bootstrap du schéma par le propriétaire : KO"; cleanup; exit 2; }
psql -X -q -v ON_ERROR_STOP=1 -d "host=$PGHOST port=$PGPORT dbname=$D user=$OWN password=$OWNPW" <<'SQL'
INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX');
INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
  SELECT id, c, 'ZZ-FX-26-9'||right(c,2), 'FX'||right(c,1), 'École fictive '||c, 'active' FROM countries, unnest(ARRAY['SCH-PROBEA01','SCH-PROBEB02']) c;
SQL
export PGPASSFILE=$(mktemp); chmod 600 "$PGPASSFILE"
printf '%s:%s:*:%s:%s\n%s:%s:*:somafrik_audit_ro:%s\n' "$PGHOST" "$PGPORT" "$OWN" "$OWNPW" "$PGHOST" "$PGPORT" "$ROPW" > "$PGPASSFILE"
own() { local db=$1; shift; env -u PGPASSWORD psql -X -h "$PGHOST" -p "$PGPORT" -U "$OWN" -d "$db" -v ON_ERROR_STOP=1 "$@" 2>&1; }
ro()  { env -u PGPASSWORD psql -X -h "$PGHOST" -p "$PGPORT" -U somafrik_audit_ro -d "$D" -v ON_ERROR_STOP=1 "$@" 2>&1; }
step() { local label=$1 expect=$2; shift 2; local out rc; out=$("$@"); rc=$?
  local key; key=$(echo "$out" | grep -oE "RO_[A-Z_]+[^.]*|permission denied[^\"]*|is not permitted to log in|PORTE :.*|IDENTITÉ : fingerprint=.*" | head -2 | paste -sd' ' | cut -c1-200)
  printf '%-72s exit=%s %s %s\n' "$label" "$rc" "$([ "$rc" = "$expect" ] && echo "[attendu $expect]" || echo "[INATTENDU, attendu $expect]")" "$key"; LAST="$out"; }
ID=(-v expected_db=$D -v expected_host=$PGHOST)
rolecount() { $SU -Atc "SELECT count(*) FROM pg_roles WHERE rolname='somafrik_audit_ro'"; }
canlogin() { $SU -Atc "SELECT coalesce((SELECT rolcanlogin::text FROM pg_roles WHERE rolname='somafrik_audit_ro'),'absent')"; }

echo "== 1. Identification formelle"
step "identify sans variables"                                   3 own $D -f $RO/ro_10_identify.sql
step "identify (étape 1)"                                        3 own $D "${ID[@]}" -v expected_fingerprint=identify -f $RO/ro_10_identify.sql
FP=$(echo "$LAST" | sed -n 's/^IDENTITÉ : fingerprint= *//p')
CL=$(echo "$LAST" | sed -n 's/^IDENTITÉ : cluster_id= *\([0-9]*\).*/\1/p')
echo "    cluster_id lu par le propriétaire non superuser : $([ -n "$CL" ] && echo OUI || echo NON)"
step "mauvais hôte"                                              3 own $D -v expected_db=$D -v expected_host=db.autre.invalid -v expected_fingerprint=$FP -f $RO/ro_10_identify.sql
step "mauvaise base"                                             3 own $D -v expected_db=somafrik_production -v expected_host=$PGHOST -v expected_fingerprint=$FP -f $RO/ro_10_identify.sql
step "mauvaise empreinte"                                        3 own $D "${ID[@]}" -v expected_fingerprint=00000000000000000000000000000000 -f $RO/ro_10_identify.sql
step "empreinte confirmée"                                       0 own $D "${ID[@]}" -v expected_fingerprint=$FP -f $RO/ro_10_identify.sql
IDOK=("${ID[@]}" -v expected_fingerprint=$FP -f $RO/ro_10_identify.sql)

echo "== 2. Création sans LOGIN"
step "création sans identité dans la session"                    3 own $D -f $RO/ro_20_create.sql
own $D -qc "ALTER TABLE public.enrollments RENAME TO enrollments_probe_tmp" >/dev/null
step "création avec échec en cours de transaction (table absente)" 3 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
echo "    rôle après échec partiel : $(rolecount) (0 attendu : transaction annulée)"
own $D -qc "ALTER TABLE public.enrollments_probe_tmp RENAME TO enrollments" >/dev/null
step "création nominale"                                         0 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
echo "    rolcanlogin=$(canlogin) (f attendu) ; marqueur de provenance du cluster : $($SU -Atc "SELECT shobj_description('somafrik_audit_ro'::regrole, 'pg_authid') LIKE 'somafrik:security-tenant-01:ro-audit:v1:cluster=$CL:db=$D:%'")"
step "création répétée (rôle existant)"                          3 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
step "connexion du rôle avant activation (NOLOGIN, aucun secret)"   2 ro -c "SELECT 1"

echo "== 3. Contrôles et autres bases"
own $D -f $RO/ro_30_checks.sql > /tmp/ro_probe_checks.$$; echo "    ro_30_checks.sql : exit=$? ; lignes 4.4 (écarts)=$(awk '/-- 4.4/{f=1;next}/-- 4.5/{f=0}f' /tmp/ro_probe_checks.$$ | grep -cE '^\s*[+-] ')"
N=$($SU -Atc "SELECT count(*) FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT')")
echo "    4.12 : $N base(s) accessibles par CONNECT (PUBLIC) : $($SU -Atc "SELECT string_agg(datname, ', ' ORDER BY datname) FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT')")"
r35() { own "$1" -At -f $RO/ro_35_other_databases.sql; }
r35step() { local label=$1 expect=$2 db=$3; local out rc; out=$(r35 "$db"); rc=$?
  printf '%-72s exit=%s %s %s\n' "ro_35 $db : $label" "$rc" "$([ "$rc" = "$expect" ] && echo "[attendu $expect]" || echo "[INATTENDU, attendu $expect]")" \
    "$(echo "$out" | grep -oE 'RO35_STOP|RO35_PREUVE [^=]*=' | head -1) $(echo "$out" | grep -oE '(droits_table|droits_sequence|defaut_sequences|defaut_fonctions|defaut_tables)=[1-9][0-9]*' | paste -sd' ')"; }
own $DO -qc "CREATE TABLE public.donnee_fictive (id int, secret text); CREATE SEQUENCE public.seq_fictive" >/dev/null
own $DO -qc "GRANT SELECT ON public.donnee_fictive TO PUBLIC" >/dev/null;  r35step "table lisible par PUBLIC"            3 $DO
own $DO -qc "REVOKE SELECT ON public.donnee_fictive FROM PUBLIC" >/dev/null
own $DO -qc "GRANT USAGE ON SEQUENCE public.seq_fictive TO PUBLIC" >/dev/null; r35step "séquence USAGE à PUBLIC"      3 $DO
own $DO -qc "REVOKE USAGE ON SEQUENCE public.seq_fictive FROM PUBLIC; GRANT UPDATE ON SEQUENCE public.seq_fictive TO PUBLIC" >/dev/null
r35step "séquence UPDATE à PUBLIC (nextval/setval)"   3 $DO
own $DO -qc "REVOKE UPDATE ON SEQUENCE public.seq_fictive FROM PUBLIC" >/dev/null
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, UPDATE ON SEQUENCES TO PUBLIC" >/dev/null
r35step "privilège futur : séquences à PUBLIC"        3 $DO
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE USAGE, UPDATE ON SEQUENCES FROM PUBLIC" >/dev/null
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC" >/dev/null
r35step "privilège futur : tables à PUBLIC"           3 $DO
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC" >/dev/null
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO somafrik_audit_ro" >/dev/null
r35step "privilège futur : fonctions au rôle"         3 $DO
own $DO -qc "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM somafrik_audit_ro" >/dev/null
echo "    privilèges futurs résiduels sur $DO : $(own $DO -Atc "SELECT count(*) FROM pg_default_acl") (0 attendu)"
PROOFS=""
for db in $($SU -Atc "SELECT datname FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT') ORDER BY 1"); do
  out=$(r35 "$db"); p=$(echo "$out" | sed -n 's/^RO35_PREUVE *\([^ =]*\) *= *\([0-9a-f]*\)$/\1=\2/p')
  echo "    ro_35 sur $db : exit=$? preuve=$([ -n "$p" ] && echo obtenue || echo ABSENTE)"; PROOFS="${PROOFS:+$PROOFS,}$p"; done
echo "    preuves : $(echo "$PROOFS" | tr ',' '\n' | grep -c =) pour $N base(s) accessibles"

echo "== 4. Porte d'activation"
step "activation sans other_dbs_proofs"                          3 own $D "${IDOK[@]}" -f $RO/ro_40_activate.sql
step "activation avec un simple nombre de bases (ancien format)" 3 own $D "${IDOK[@]}" -v other_dbs_proofs=$N -f $RO/ro_40_activate.sql
step "activation sans aucune preuve (bases non vérifiées)"       3 own $D "${IDOK[@]}" -v other_dbs_proofs= -f $RO/ro_40_activate.sql
FIRST=${PROOFS%%,*}; REST=${PROOFS#*,}; [ "$REST" = "$PROOFS" ] && REST=""
step "activation, une base accessible sans preuve"               3 own $D "${IDOK[@]}" -v other_dbs_proofs="$REST" -f $RO/ro_40_activate.sql
step "activation, preuve forgée (verdict non vérifié)"           3 own $D "${IDOK[@]}" -v other_dbs_proofs="${FIRST%%=*}=$(printf '0%.0s' {1..32})${REST:+,$REST}" -f $RO/ro_40_activate.sql
step "activation, preuve d'une base attribuée à une autre"       3 own $D "${IDOK[@]}" -v other_dbs_proofs="$(echo "$PROOFS" | awk -F, -v OFS=, '{ if (NF>1) { split($1,a,"="); split($2,b,"="); $1=a[1]"="b[2]; $2=b[1]"="a[2] } else { $1="base_inconnue="substr($1,index($1,"=")+1) } print }')" -f $RO/ro_40_activate.sql
step "activation, base inconnue ajoutée"                         3 own $D "${IDOK[@]}" -v other_dbs_proofs="$PROOFS,base_fantome=$(printf 'f%.0s' {1..32})" -f $RO/ro_40_activate.sql
$SU -qc "CREATE DATABASE somafrik_ro_probe_closed" >/dev/null; $SU -d somafrik_ro_probe_closed -qc "REVOKE CONNECT ON DATABASE somafrik_ro_probe_closed FROM PUBLIC; GRANT CONNECT ON DATABASE somafrik_ro_probe_closed TO somafrik_audit_ro" >/dev/null
r35step "base accessible au rôle mais pas à l'opérateur"  2 somafrik_ro_probe_closed
step "activation, base accessible non vérifiable"                3 own $D "${IDOK[@]}" -v other_dbs_proofs="$PROOFS" -f $RO/ro_40_activate.sql
$SU -qc "DROP DATABASE somafrik_ro_probe_closed" >/dev/null
inject() { local label=$1 on=$2 off=$3; $SU -d $D -qc "$on" >/dev/null 2>&1 || psql -X -q -d $D -c "$on"
  step "écart injecté : $label" 3 own $D "${IDOK[@]}" -v other_dbs_proofs="$PROOFS" -f $RO/ro_40_activate.sql
  echo "    rolcanlogin=$(canlogin)"; psql -X -q -d $D -c "$off" >/dev/null; }
inject "appartenance pg_write_all_data"  "GRANT pg_write_all_data TO somafrik_audit_ro"                    "REVOKE pg_write_all_data FROM somafrik_audit_ro"
inject "SELECT students à PUBLIC"        "GRANT SELECT ON public.students TO PUBLIC"                        "REVOKE SELECT ON public.students FROM PUBLIC"
inject "UPDATE(name) classes à PUBLIC"   "GRANT UPDATE (name) ON public.classes TO PUBLIC"                  "REVOKE UPDATE (name) ON public.classes FROM PUBLIC"
inject "droits par défaut INSERT PUBLIC" "ALTER DEFAULT PRIVILEGES FOR ROLE $OWN IN SCHEMA public GRANT INSERT ON TABLES TO PUBLIC" "ALTER DEFAULT PRIVILEGES FOR ROLE $OWN IN SCHEMA public REVOKE INSERT ON TABLES FROM PUBLIC"
inject "réglage default_transaction_read_only" "ALTER ROLE somafrik_audit_ro SET default_transaction_read_only = on" "ALTER ROLE somafrik_audit_ro RESET default_transaction_read_only"
inject "séquence USAGE à PUBLIC (base principale)" "CREATE SEQUENCE public.ro_probe_seq; GRANT USAGE ON SEQUENCE public.ro_probe_seq TO PUBLIC" "DROP SEQUENCE public.ro_probe_seq"
inject "fonction SECURITY DEFINER"       "CREATE FUNCTION public.ro_probe_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'" "DROP FUNCTION public.ro_probe_definer()"
step "activation conforme (une preuve par base accessible)"     0 own $D "${IDOK[@]}" -v other_dbs_proofs="$PROOFS" -f $RO/ro_40_activate.sql
echo "    rolcanlogin=$(canlogin) (t attendu)"
own $D -qc "ALTER ROLE somafrik_audit_ro PASSWORD '$ROPW'" >/dev/null   # remise du secret APRÈS la porte (sonde : en réel, \password interactif)

echo "== 5. Usage par le rôle RO"
step "connexion RO + TLS (pg_stat_ssl)"                          0 ro -Atc "SELECT 'ssl='||ssl||' version='||coalesce(version,'') FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
echo "    $LAST"
step "lecture colonne personnelle students.first_name"           1 ro -c "SELECT first_name FROM public.students LIMIT 1"
step "écriture INSERT schools"                                   1 ro -c "INSERT INTO public.schools (school_code) VALUES ('X')"
step "SET ROLE vers le propriétaire"                             1 ro -c "SET ROLE $OWN"
if git cat-file -e origin/audit/security-tenant-01-lot0:docs/audit/security-tenant-01/preflight_cross_tenant_readonly.sql 2>/dev/null; then
  git show origin/audit/security-tenant-01-lot0:docs/audit/security-tenant-01/preflight_cross_tenant_readonly.sql > /tmp/ro_probe_lot0.$$.sql
  out=$(ro -v expected_db=$D -v expected_fingerprint=identify -f /tmp/ro_probe_lot0.$$.sql); FP_RO=$(echo "$out" | sed -n 's/^IDENTITÉ : fingerprint= *//p')
  echo "    empreinte gate LOT 0 (rôle RO) = empreinte propriétaire : $([ -n "$FP_RO" ] && [ "$FP_RO" = "$FP" ] && echo OUI || echo "NON ($FP_RO)")"
fi

echo "== 6. Révocation"
( env -u PGPASSWORD psql -X -h "$PGHOST" -p "$PGPORT" -U somafrik_audit_ro -d "$D" -c "SELECT pg_sleep(60)" >/dev/null 2>&1 & ); sleep 2
echo "    session RO ouverte : $($SU -Atc "SELECT count(*) FROM pg_stat_activity WHERE usename='somafrik_audit_ro'")"
step "révocation sans expected_cluster"                          3 own $D -f $RO/ro_90_revoke.sql
step "révocation, expected_cluster faux (mauvais cluster)"       3 own $D -v expected_cluster=1234567890 -f $RO/ro_90_revoke.sql
echo "    rôle=$(rolecount) rolcanlogin=$(canlogin) (inchangés attendus : 1, t)"
REV=(-v expected_cluster=$CL -f $RO/ro_90_revoke.sql)
step "révocation, session active, propriétaire non superuser"    0 own $D "${REV[@]}"
echo "    rôle=$(rolecount) ; sessions orphelines (pg_sleep(60))=$($SU -Atc "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(60)%'")"
step "révocation répétée (rôle absent)"                          0 own $D "${REV[@]}"
echo "-- échec partiel : rôle créé, activation refusée, droits résiduels dans une autre base"
step "re-création nominale"                                      0 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
own $DO -qc "GRANT CONNECT ON DATABASE $DO TO somafrik_audit_ro; GRANT SELECT ON public.donnee_fictive TO somafrik_audit_ro" >/dev/null
step "activation (refusée : droit résiduel dans une autre base, 4.12 bis)"            3 own $D "${IDOK[@]}" -v other_dbs_proofs="$PROOFS" -f $RO/ro_40_activate.sql
step "révocation dans la base principale (DROP bloqué attendu)"  3 own $D "${REV[@]}"
echo "    $(echo "$LAST" | grep -E 'DETAIL|privileges for' | head -1 | cut -c1-120) ; rolcanlogin=$(canlogin)"
step "reprise dans l'autre base, expected_cluster faux"          3 own $DO -v expected_cluster=1234567890 -f $RO/ro_90_revoke.sql
step "reprise dans l'autre base (même cluster, marqueur vérifié)" 0 own $DO "${REV[@]}"
echo "    rôle=$(rolecount) (0 attendu)"
echo "-- rôle homonyme (sans marqueur, ou marqueur d'un autre cluster) : jamais touché"
$SU -qc "CREATE ROLE somafrik_audit_ro LOGIN CONNECTION LIMIT 5" >/dev/null; $SU -qc "GRANT somafrik_audit_ro TO $OWN" >/dev/null
step "révocation d'un rôle homonyme sans marqueur"               3 own $D "${REV[@]}"
echo "    rôle=$(rolecount) rolcanlogin=$(canlogin) connlimit=$($SU -Atc "SELECT rolconnlimit FROM pg_roles WHERE rolname='somafrik_audit_ro'") (inchangés attendus : 1, t, 5)"
$SU -qc "COMMENT ON ROLE somafrik_audit_ro IS 'somafrik:security-tenant-01:ro-audit:v1:cluster=1234567890:db=$D:dboid=1:fp=x'" >/dev/null
step "révocation, marqueur d'un autre cluster"                   3 own $D "${REV[@]}"
echo "    rôle=$(rolecount) rolcanlogin=$(canlogin) (inchangés attendus : 1, t)"
$SU -qc "DROP ROLE somafrik_audit_ro" >/dev/null
if [ -n "${OTHER_PGPORT:-}" ]; then
  echo "-- second cluster local (port distinct) portant un rôle homonyme au marqueur recopié du premier cluster"
  SU2="psql -X -q -v ON_ERROR_STOP=1 -p $OTHER_PGPORT -d postgres"
  $SU2 -c "CREATE ROLE somafrik_audit_ro LOGIN" -c "COMMENT ON ROLE somafrik_audit_ro IS 'somafrik:security-tenant-01:ro-audit:v1:cluster=$CL:db=$D:dboid=1:fp=x'" >/dev/null
  other() { psql -X -p "$OTHER_PGPORT" -d postgres -v ON_ERROR_STOP=1 "$@" 2>&1; }
  step "révocation sur le mauvais cluster (expected_cluster du bon)" 3 other "${REV[@]}"
  echo "    rôle sur le second cluster=$($SU2 -Atc "SELECT count(*)||' login='||bool_and(rolcanlogin) FROM pg_roles WHERE rolname='somafrik_audit_ro'") (1 login=t attendu)"
  $SU2 -c "DROP ROLE somafrik_audit_ro" >/dev/null
fi

rm -f "$PGPASSFILE" /tmp/ro_probe_checks.$$ /tmp/ro_probe_lot0.$$.sql; cleanup
echo "résidus : bases=$($SU -Atc "SELECT count(*) FROM pg_database WHERE datname IN ('$D','$DO')") rôles=$($SU -Atc "SELECT count(*) FROM pg_roles WHERE rolname IN ('somafrik_audit_ro','$OWN')")"
