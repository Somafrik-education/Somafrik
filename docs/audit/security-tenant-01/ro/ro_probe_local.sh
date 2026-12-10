#!/usr/bin/env bash
# SECURITY-TENANT-01 / rôle RO — exécution intégrale de la procédure sur PostgreSQL 16 LOCAL jetable.
# Propriétaire simulé NON superuser avec CREATEROLE (profil probable de l'utilisateur Render par défaut).
# Données fictives. Aucun accès distant. Usage (racine du dépôt, dépendances backend installées) :
#   PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash docs/audit/security-tenant-01/ro/ro_probe_local.sh
set -uo pipefail
case "${PGHOST:-}" in 127.0.0.1|localhost|::1) ;; *) echo "REFUS : PGHOST doit être loopback"; exit 2 ;; esac
export PGPORT="${PGPORT:-5432}"
ROOT=$(git rev-parse --show-toplevel) || exit 2; cd "$ROOT"; RO=docs/audit/security-tenant-01/ro
D=somafrik_ro_probe; DO=somafrik_ro_probe_other; OWN=somafrik_ro_probe_owner; OWNPW="probe-owner-$$-$RANDOM"; ROPW="probe-ro-$$-$RANDOM"
SU="psql -X -q -v ON_ERROR_STOP=1 -d postgres"
cleanup() { $SU -c "DROP DATABASE IF EXISTS $D WITH (FORCE)" 2>/dev/null; $SU -c "DROP DATABASE IF EXISTS $DO WITH (FORCE)" 2>/dev/null
  $SU -c "DROP ROLE IF EXISTS somafrik_audit_ro" 2>/dev/null; $SU -c "DROP ROLE IF EXISTS $OWN" 2>/dev/null; }
cleanup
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
echo "    rolcanlogin=$(canlogin) (f attendu)"
step "création répétée (rôle existant)"                          3 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
step "connexion du rôle avant activation (NOLOGIN, aucun secret)"   2 ro -c "SELECT 1"

echo "== 3. Contrôles et autres bases"
own $D -f $RO/ro_30_checks.sql > /tmp/ro_probe_checks.$$; echo "    ro_30_checks.sql : exit=$? ; lignes 4.4 (écarts)=$(awk '/-- 4.4/{f=1;next}/-- 4.5/{f=0}f' /tmp/ro_probe_checks.$$ | grep -cE '^\s*[+-] ')"
N=$($SU -Atc "SELECT count(*) FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT')")
echo "    4.12 : $N base(s) accessibles par CONNECT (PUBLIC) : $($SU -Atc "SELECT string_agg(datname, ', ' ORDER BY datname) FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT')")"
own $DO -qc "CREATE TABLE public.donnee_fictive (id int, secret text); GRANT SELECT ON public.donnee_fictive TO PUBLIC" >/dev/null
echo "    ro_35 sur $DO, table lisible par PUBLIC : $(own $DO -At -F' ' -f $RO/ro_35_other_databases.sql | tail -1)"
own $DO -qc "REVOKE SELECT ON public.donnee_fictive FROM PUBLIC" >/dev/null
for db in $($SU -Atc "SELECT datname FROM pg_database WHERE datname <> '$D' AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT') ORDER BY 1"); do
  echo "    ro_35 sur $db : $(own $db -At -F' ' -f $RO/ro_35_other_databases.sql | tail -1)"; done

echo "== 4. Porte d'activation"
step "activation sans other_dbs_reviewed"                        3 own $D "${IDOK[@]}" -f $RO/ro_40_activate.sql
step "activation avec other_dbs_reviewed faux"                   3 own $D "${IDOK[@]}" -v other_dbs_reviewed=0 -f $RO/ro_40_activate.sql
inject() { local label=$1 on=$2 off=$3; $SU -d $D -qc "$on" >/dev/null 2>&1 || psql -X -q -d $D -c "$on"
  step "écart injecté : $label" 3 own $D "${IDOK[@]}" -v other_dbs_reviewed=$N -f $RO/ro_40_activate.sql
  echo "    rolcanlogin=$(canlogin)"; psql -X -q -d $D -c "$off" >/dev/null; }
inject "appartenance pg_write_all_data"  "GRANT pg_write_all_data TO somafrik_audit_ro"                    "REVOKE pg_write_all_data FROM somafrik_audit_ro"
inject "SELECT students à PUBLIC"        "GRANT SELECT ON public.students TO PUBLIC"                        "REVOKE SELECT ON public.students FROM PUBLIC"
inject "UPDATE(name) classes à PUBLIC"   "GRANT UPDATE (name) ON public.classes TO PUBLIC"                  "REVOKE UPDATE (name) ON public.classes FROM PUBLIC"
inject "droits par défaut INSERT PUBLIC" "ALTER DEFAULT PRIVILEGES FOR ROLE $OWN IN SCHEMA public GRANT INSERT ON TABLES TO PUBLIC" "ALTER DEFAULT PRIVILEGES FOR ROLE $OWN IN SCHEMA public REVOKE INSERT ON TABLES FROM PUBLIC"
inject "réglage default_transaction_read_only" "ALTER ROLE somafrik_audit_ro SET default_transaction_read_only = on" "ALTER ROLE somafrik_audit_ro RESET default_transaction_read_only"
inject "fonction SECURITY DEFINER"       "CREATE FUNCTION public.ro_probe_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'" "DROP FUNCTION public.ro_probe_definer()"
step "activation conforme"                                       0 own $D "${IDOK[@]}" -v other_dbs_reviewed=$N -f $RO/ro_40_activate.sql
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
step "révocation, session active, propriétaire non superuser"    0 own $D -f $RO/ro_90_revoke.sql
echo "    rôle=$(rolecount) ; sessions orphelines (pg_sleep(60))=$($SU -Atc "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(60)%'")"
step "révocation répétée (rôle absent)"                          0 own $D -f $RO/ro_90_revoke.sql
echo "-- échec partiel : rôle créé, activation refusée, droits résiduels dans une autre base"
step "re-création nominale"                                      0 own $D "${IDOK[@]}" -f $RO/ro_20_create.sql
own $DO -qc "GRANT CONNECT ON DATABASE $DO TO somafrik_audit_ro; GRANT SELECT ON public.donnee_fictive TO somafrik_audit_ro" >/dev/null
step "activation (refusée : droit résiduel dans une autre base, 4.12 bis)"            3 own $D "${IDOK[@]}" -v other_dbs_reviewed=$N -f $RO/ro_40_activate.sql
step "révocation dans la base principale (DROP bloqué attendu)"  3 own $D -f $RO/ro_90_revoke.sql
echo "    $(echo "$LAST" | grep -E 'DETAIL|privileges for' | head -1 | cut -c1-120) ; rolcanlogin=$(canlogin)"
step "révocation dans l'autre base"                              0 own $DO -f $RO/ro_90_revoke.sql
echo "    rôle=$(rolecount) (0 attendu)"

rm -f "$PGPASSFILE" /tmp/ro_probe_checks.$$ /tmp/ro_probe_lot0.$$.sql; cleanup
echo "résidus : bases=$($SU -Atc "SELECT count(*) FROM pg_database WHERE datname IN ('$D','$DO')") rôles=$($SU -Atc "SELECT count(*) FROM pg_roles WHERE rolname IN ('somafrik_audit_ro','$OWN')")"
