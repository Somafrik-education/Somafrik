#!/usr/bin/env bash
# SECURITY-TENANT-01 / #1219 — preuve d'audit (AUCUN correctif).
# Effet des upserts `users ON CONFLICT (user_code)` exécutés au démarrage quand le seed démo est actif.
#
# - PostgreSQL LOCAL uniquement (garde loopback), base jetable créée puis supprimée par le script.
# - Données 100 % fictives (pays ZZ, domaine example.invalid). Aucun accès à une base réelle.
# - Usage : PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash docs/audit/security-tenant-01/1219/proof-boot-user-code-collision.sh
#   (depuis la racine du dépôt, dépendances backend installées). Le mot de passe passe par l'environnement, jamais par argv.
set -uo pipefail
case "${PGHOST:-}" in 127.0.0.1|localhost|::1) ;; *) echo "REFUS : PGHOST doit être loopback (127.0.0.1/localhost/::1)"; exit 2 ;; esac
export PGPORT="${PGPORT:-5432}"
ROOT=$(git rev-parse --show-toplevel) || exit 2
cd "$ROOT"
echo "HEAD=$(git rev-parse HEAD)"
D="somafrik_1219_proof_$$"
URL="postgresql://${PGUSER}@${PGHOST}:${PGPORT}/${D}"   # sans mot de passe : libpq/pg lisent PGPASSWORD
INIT='const {createPostgresRepository}=require("./backend/db/repositoryFactory");(async()=>{const r=createPostgresRepository(process.env.DATABASE_URL);await r.init();await r.close?.();})().catch(e=>{console.error(e.code||"",e.message);process.exit(1)})'
fresh() { psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $D WITH (FORCE)" 2>/dev/null; psql -X -q -d postgres -c "CREATE DATABASE $D" || exit 2
  DATABASE_URL=$URL SOMAFRIK_SKIP_DEMO_SEED=true node -e "$INIT" >/dev/null 2>&1 || { echo "bootstrap schéma KO"; exit 2; }; }
boot() { env -u SOMAFRIK_SKIP_DEMO_SEED -u NODE_ENV DATABASE_URL=$URL "$@" node -e "$INIT" >/dev/null 2>&1; echo "    démarrage $* exit=$?"; }
sql() { psql -X -At -v ON_ERROR_STOP=1 -d $D -c "$1"; }
fixtures() {
psql -X -q -v ON_ERROR_STOP=1 -d $D <<'SQL'
INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX');
INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
  SELECT id,'SCH-FICTIFB0001','ZZ-FX-26-901','FXB','École fictive B','active' FROM countries WHERE iso_code='ZZ';
INSERT INTO users (school_id, user_code, first_name, last_name, email, phone, password_hash, pin_hash, role, status)
  SELECT s.id, c, 'UtilFictif', c, lower(c)||'-fictif@example.invalid', '+000-'||c, 'hash-fictif', 'pin-fictif', 'TEACHER', 'active'
  FROM schools s, unnest(ARRAY['USR-2026-000001','USR-2026-000002','USR-2026-000004','USR-FICTIF-TEMOIN']) c WHERE s.school_code='SCH-FICTIFB0001';
SQL
}
Q="SELECT rpad(u.user_code,18)||' role='||rpad(u.role,12)||' ecole='||rpad(coalesce(s.school_code,'NULL'),16)
  ||' pin='||CASE WHEN u.pin_hash IS NOT DISTINCT FROM 'pin-fictif' THEN 'intact' ELSE 'ECRASE' END
  ||' pwd='||CASE WHEN u.password_hash IS NOT DISTINCT FROM 'hash-fictif' THEN 'intact' ELSE 'ECRASE' END
  ||' tel='||CASE WHEN u.phone IS NOT DISTINCT FROM '+000-'||u.user_code THEN 'intact' ELSE 'ECRASE' END
  ||' user_roles_actifs=['||coalesce((SELECT string_agg(r.role_key||'@'||coalesce(rs.school_code,'NULL'),',' ORDER BY r.role_key) FROM user_roles r LEFT JOIN schools rs ON rs.id=r.school_id WHERE r.user_id=u.id AND r.status='active'),'')||']'
  FROM users u LEFT JOIN schools s ON s.id=u.school_id WHERE u.user_code IN ('USR-2026-000001','USR-2026-000002','USR-2026-000004','USR-FICTIF-TEMOIN') ORDER BY 1"
digest() { sql "SELECT md5(string_agg(to_jsonb(u)::text,'|' ORDER BY u.id)) FROM users u"; }

echo "== T0 témoins fail-closed : SOMAFRIK_SKIP_DEMO_SEED=true, puis NODE_ENV=production"
fresh; fixtures; d0=$(digest)
boot SOMAFRIK_SKIP_DEMO_SEED=true; boot NODE_ENV=production
echo "    users inchangés : $([ "$d0" = "$(digest)" ] && echo OUI || echo NON)"

echo "== T1 collision user_code avec un compte d'un autre établissement (seed démo actif, NODE_ENV non défini)"
fresh; fixtures
echo "  avant :"; sql "$Q" | sed 's/^/    /'
boot
echo "  après un démarrage :"; sql "$Q" | sed 's/^/    /'
echo "    seedIfEmpty exécuté : $([ "$(sql 'SELECT count(*) FROM schools')" = 1 ] && echo non || echo oui)"

echo "== T2 établissement fictif portant le school_code de l'école de démo (CD-2026-0001, format hérité)"
fresh
psql -X -q -v ON_ERROR_STOP=1 -d $D <<'SQL'
INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX');
INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
  SELECT id,'CD-2026-0001','ZZ-FX-26-902','FXH','École fictive héritée (non démo)','active' FROM countries WHERE iso_code='ZZ';
SQL
boot
sql "SELECT '    comptes créés dans l''établissement fictif : '||count(*)||' ; rôles : '||coalesce(string_agg(DISTINCT u.role, ',' ORDER BY u.role),'')
     FROM users u JOIN schools s ON s.id=u.school_id WHERE s.school_code='CD-2026-0001'"
sql "SELECT '    dont user_roles actifs dans cet établissement : '||count(*) FROM user_roles r JOIN schools s ON s.id=r.school_id WHERE s.school_code='CD-2026-0001' AND r.status='active'"

psql -X -q -d postgres -c "DROP DATABASE $D WITH (FORCE)"
echo "résidu : $(psql -X -At -d postgres -c "SELECT count(*) FROM pg_database WHERE datname='$D'")"
