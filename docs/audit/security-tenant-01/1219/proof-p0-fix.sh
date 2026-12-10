#!/usr/bin/env bash
# SECURITY-TENANT-01 / #1219 (P0) — contre-épreuve : mêmes scénarios T0 / T1 / T2 que
# proof-boot-user-code-collision.sh (#1220), rejoués sur DEUX arbres :
#   - l'arbre AVANT correctif (ex. H2 #1216, fb3bad8a), seed démo actif selon l'ancienne règle ;
#   - l'arbre APRÈS correctif, seed démo explicitement autorisé (cas le plus permissif).
#
# - PostgreSQL LOCAL uniquement (garde loopback), base jetable créée puis supprimée.
# - Données 100 % fictives (pays ZZ, domaine example.invalid). Aucun accès à une base réelle.
# - Usage (depuis la racine du dépôt, dépendances backend installées) :
#     PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… bash docs/audit/security-tenant-01/1219/proof-p0-fix.sh <arbre_avant> <arbre_apres>
#   Le mot de passe passe par l'environnement, jamais par argv.
set -uo pipefail
case "${PGHOST:-}" in 127.0.0.1|localhost|::1) ;; *) echo "REFUS : PGHOST doit être loopback (127.0.0.1/localhost/::1)"; exit 2 ;; esac
[ $# -eq 2 ] || { echo "usage : $0 <arbre_avant> <arbre_apres>"; exit 2; }
export PGPORT="${PGPORT:-5432}"
D="somafrik_1219_p0_proof_$$"
URL="postgresql://${PGUSER}@${PGHOST}:${PGPORT}/${D}"   # sans mot de passe : libpq/pg lisent PGPASSWORD
INIT='const {createPostgresRepository}=require("./backend/db/repositoryFactory");(async()=>{const r=createPostgresRepository(process.env.DATABASE_URL);await r.init();await r.close?.();})().catch(e=>{console.error(e.code||"",e.message);process.exit(1)})'
sql() { psql -X -At -v ON_ERROR_STOP=1 -d $D -c "$1"; }
fresh() { # $1 = arbre
  psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $D WITH (FORCE)" 2>/dev/null; psql -X -q -d postgres -c "CREATE DATABASE $D" || exit 2
  (cd "$1" && env -u SOMAFRIK_DEMO_SEED_AUTHORIZED DATABASE_URL=$URL SOMAFRIK_SKIP_DEMO_SEED=true node -e "$INIT" >/dev/null 2>&1) || { echo "bootstrap schéma KO"; exit 2; }; }
boot() { # $1 = arbre, puis variables d'environnement
  local tree=$1; shift
  (cd "$tree" && env -u SOMAFRIK_SKIP_DEMO_SEED -u NODE_ENV -u SOMAFRIK_DEMO_SEED_AUTHORIZED DATABASE_URL=$URL "$@" node -e "$INIT" >/dev/null 2>&1)
  echo "    démarrage [$*] exit=$?"; }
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
  ||' mail='||CASE WHEN u.email IS NOT DISTINCT FROM lower(u.user_code)||'-fictif@example.invalid' THEN 'intact' ELSE 'ECRASE' END
  ||' user_roles_actifs=['||coalesce((SELECT string_agg(r.role_key||'@'||coalesce(rs.school_code,'NULL'),',' ORDER BY r.role_key) FROM user_roles r LEFT JOIN schools rs ON rs.id=r.school_id WHERE r.user_id=u.id AND r.status='active'),'')||']'
  FROM users u LEFT JOIN schools s ON s.id=u.school_id WHERE u.user_code IN ('USR-2026-000001','USR-2026-000002','USR-2026-000004','USR-FICTIF-TEMOIN') ORDER BY 1"
digest() { sql "SELECT md5(string_agg(to_jsonb(u)::text,'|' ORDER BY u.id)) FROM users u"; }

scenarios() { # $1 = arbre, $2.. = environnement du seed actif
  local tree=$1; shift
  echo "== T0 témoins : défaut (aucune variable), SOMAFRIK_SKIP_DEMO_SEED=true, NODE_ENV=production"
  fresh "$tree"; fixtures; d0=$(digest)
  boot "$tree"; boot "$tree" SOMAFRIK_SKIP_DEMO_SEED=true; boot "$tree" NODE_ENV=production SOMAFRIK_SKIP_DEMO_SEED=true
  echo "    users inchangés : $([ "$d0" = "$(digest)" ] && echo OUI || echo NON)"
  echo "== T1 collision user_code avec un autre établissement (seed : $*)"
  fresh "$tree"; fixtures; d1=$(digest)
  boot "$tree" "$@"
  sql "$Q" | sed 's/^/    /'
  echo "    users inchangés : $([ "$d1" = "$(digest)" ] && echo OUI || echo NON)"
  echo "== T2 établissement existant au school_code de la démo, CD-2026-0001 (seed : $*)"
  fresh "$tree"
  psql -X -q -v ON_ERROR_STOP=1 -d $D <<'SQL'
INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX');
INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
  SELECT id,'CD-2026-0001','ZZ-FX-26-902','FXH','École fictive héritée (non démo)','active' FROM countries WHERE iso_code='ZZ';
SQL
  boot "$tree" "$@"
  sql "SELECT '    comptes créés dans l''établissement fictif : '||count(*)||' ; rôles : '||coalesce(string_agg(DISTINCT u.role, ',' ORDER BY u.role),'')
       FROM users u JOIN schools s ON s.id=u.school_id WHERE s.school_code='CD-2026-0001'"
  sql "SELECT '    user_roles actifs dans cet établissement : '||count(*) FROM user_roles r JOIN schools s ON s.id=r.school_id WHERE s.school_code='CD-2026-0001' AND r.status='active'"
  sql "SELECT '    comptes plateforme (school_id NULL) créés : '||count(*) FROM users WHERE school_id IS NULL"
  sql "SELECT '    pays ajoutés : '||count(*) FROM countries WHERE iso_code <> 'ZZ'"
}

for side in avant apres; do
  if [ $side = avant ]; then tree=$1; env_seed=(NODE_ENV=development); else tree=$2; env_seed=(NODE_ENV=development SOMAFRIK_DEMO_SEED_AUTHORIZED=true); fi
  echo "############ ARBRE ${side^^} : $(git -C "$tree" rev-parse HEAD)"
  scenarios "$tree" "${env_seed[@]}"
done

psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $D WITH (FORCE)"
echo "résidu : $(psql -X -At -d postgres -c "SELECT count(*) FROM pg_database WHERE datname='$D'")"
