#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Checks that the settings in docs/cloud/external-database.md really verify
# the database server's certificate, for each client the stack uses:
#   psql / pg_dump / pg_restore (libpq), the portal's Node driver (pg),
#   Keycloak's JDBC driver (pgjdbc) and Prisma's migration tool.
# For each: the right CA connects; another CA, a missing CA and a wrong host
# name are refused.
#
#   external-db-tls.test.sh certs DIR     make a private CA and a server
#                                         certificate for db.test.local
#   external-db-tls.test.sh run DIR       run the checks against a server
#                                         that uses them
#
# `run` needs: TLS_DB_PORT (default 5432), TLS_DB_USER, TLS_DB_PASSWORD,
# TLS_DB_NAME, and db.test.local resolving to the server (an /etc/hosts
# line). Needs psql, node (with the repo's dependencies installed), java
# and curl. Ends with "ok" or exits 1 naming the first failure.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"

fail() { echo "FAIL: $*" >&2; exit 1; }

certs() {
  local d="$1"; mkdir -p "$d"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$d/ca.key" -out "$d/ca.crt" -days 2 -subj "/CN=Test Private CA" 2>/dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$d/other.key" -out "$d/other.crt" -days 2 -subj "/CN=Other CA" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout "$d/server.key" -out "$d/server.csr" -subj "/CN=db.test.local" 2>/dev/null
  printf 'subjectAltName=DNS:db.test.local\n' > "$d/ext"
  openssl x509 -req -in "$d/server.csr" -CA "$d/ca.crt" -CAkey "$d/ca.key" -CAcreateserial -out "$d/server.crt" -days 2 -extfile "$d/ext" 2>/dev/null
  echo "certificates in $d"
}

run() {
  local d="$1" port="${TLS_DB_PORT:-5432}" user="${TLS_DB_USER:?}" db="${TLS_DB_NAME:?}"
  export PGPASSWORD="${TLS_DB_PASSWORD:?}"
  local host=db.test.local ip=127.0.0.1
  # expect NAME CMD...: first the right CA connects, then the three refusals.
  local jar="$d/pgjdbc.jar"
  local sum="157963d60ae66d607e09466e8c0cdf8087e9cb20d0159899ffca96bca2528460"
  # A jar that is already there (restored from CI's cache) is checked too: a
  # partial or tampered cache entry is thrown away and fetched again.
  if [[ -f "$jar" ]] && ! echo "$sum  $jar" | sha256sum -c - >/dev/null 2>&1; then
    echo "cached JDBC driver does not match its checksum; downloading it again" >&2
    rm -f "$jar"
  fi
  if [[ ! -f "$jar" ]]; then
    # Maven Central answers 429 to busy CI runners. CI restores the jar from
    # its cache; otherwise try the sources in turn (the same file, so the same
    # pinned checksum applies to all of them).
    local url got=0
    for url in \
      https://repo1.maven.org/maven2/org/postgresql/postgresql/42.7.7/postgresql-42.7.7.jar \
      https://maven-central.storage-download.googleapis.com/maven2/org/postgresql/postgresql/42.7.7/postgresql-42.7.7.jar \
      https://repo.maven.apache.org/maven2/org/postgresql/postgresql/42.7.7/postgresql-42.7.7.jar; do
      if curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$jar" "$url" \
        && echo "$sum  $jar" | sha256sum -c - >/dev/null 2>&1; then
        got=1; break
      fi
      rm -f "$jar"
    done
    [[ "$got" == 1 ]] || fail "could not download the JDBC driver with the pinned checksum from any source"
  fi
  cat > "$d/J.java" <<'JAVA'
import java.sql.*;
public class J { public static void main(String[] a) throws Exception {
  try (Connection c = DriverManager.getConnection(a[0], a[1], a[2])) { System.out.println("connected"); }
  catch (SQLException e) { System.out.println("refused"); } } }
JAVA
  javac -cp "$jar" -d "$d" "$d/J.java" 2>/dev/null
  cat > "$d/n.cjs" <<JS
const { Client } = require('${repo}/apps/portal-api/node_modules/pg');
(async () => {
  const c = new Client({ connectionString: process.argv[2] });
  try { await c.connect(); console.log('connected'); } catch (e) { console.log('refused'); } finally { await c.end().catch(() => {}); }
})();
JS

  check() {  # $1 = label, $2 = expected word, rest = command printing connected|refused
    local label="$1" want="$2"; shift 2
    local got; got="$("$@" 2>/dev/null | tail -1 || true)"
    [[ "$got" == "$want" ]] || fail "$label: expected $want, got '${got:-nothing}'"
  }
  psql_try() { psql "host=$1 port=$port user=$user dbname=$db $2" -Atc 'select 1' >/dev/null 2>&1 && echo connected || echo refused; }
  node_try() { node "$d/n.cjs" "postgresql://$user:$PGPASSWORD@$1:$port/$db?$2"; }
  jdbc_try() { java -cp "$d:$jar" J "jdbc:postgresql://$1:$port/$db?$2" "$user" "$PGPASSWORD" 2>/dev/null | tail -1; }
  prisma_try() {
    # `migrate status` lists the migrations once it is connected. P1011,
    # P1001 and P1010 mean it could not open the connection (TLS refused).
    # Anything else (a wrong password, say) is neither: the test stops.
    local out
    out="$(cd "$repo/apps/portal-api" && DATABASE_URL="postgresql://$user:$PGPASSWORD@$1:$port/$db?$2" \
      npx --no-install prisma migrate status 2>&1 || true)"
    if grep -q 'migrations found in\|Database schema is up to date' <<<"$out"; then echo connected
    elif grep -q 'P1011\|P1001\|P1010' <<<"$out"; then echo refused
    else echo "unexpected: $(tail -1 <<<"$out")"; fi
  }

  local ca="$d/ca.crt" other="$d/other.crt"
  # libpq (psql, pg_dump, pg_restore)
  check "psql right CA" connected psql_try $host "sslmode=verify-full sslrootcert=$ca"
  check "psql other CA" refused psql_try $host "sslmode=verify-full sslrootcert=$other"
  check "psql no CA" refused env HOME="$d/nohome" bash -c "$(declare -f psql_try); port=$port user=$user db=$db; psql_try $host 'sslmode=verify-full'"
  check "psql wrong host" refused psql_try $ip "sslmode=verify-full sslrootcert=$ca"
  # The portal's Node driver
  check "node right CA" connected node_try $host "sslmode=verify-full&sslrootcert=$ca"
  check "node other CA" refused node_try $host "sslmode=verify-full&sslrootcert=$other"
  check "node no CA" refused node_try $host "sslmode=verify-full"
  check "node wrong host" refused node_try $ip "sslmode=verify-full&sslrootcert=$ca"
  # Keycloak's JDBC driver
  check "jdbc right CA" connected jdbc_try $host "sslmode=verify-full&sslrootcert=$ca"
  check "jdbc other CA" refused jdbc_try $host "sslmode=verify-full&sslrootcert=$other"
  check "jdbc no CA" refused env HOME="$d/nohome" bash -c "$(declare -f jdbc_try); port=$port user=$user db=$db PGPASSWORD=$PGPASSWORD d=$d jar=$jar; jdbc_try $host 'sslmode=verify-full'"
  check "jdbc wrong host" refused jdbc_try $ip "sslmode=verify-full&sslrootcert=$ca"
  # Prisma's migration tool: it ignores sslrootcert and sslmode=verify-full
  # (it would accept any certificate), and takes sslaccept=strict plus the
  # root certificate in sslcert.
  check "prisma right CA" connected prisma_try $host "sslmode=require&sslaccept=strict&sslcert=$ca"
  check "prisma other CA" refused prisma_try $host "sslmode=require&sslaccept=strict&sslcert=$other"
  check "prisma no CA" refused prisma_try $host "sslmode=require&sslaccept=strict"
  check "prisma wrong host" refused prisma_try $ip "sslmode=require&sslaccept=strict&sslcert=$ca"
  echo "ok: every client verifies the server certificate with the documented settings"
}

case "${1:-}" in
  certs) certs "${2:?directory}" ;;
  run) run "$(cd "${2:?directory}" && pwd)" ;;
  *) echo "usage: $0 certs DIR | run DIR" >&2; exit 2 ;;
esac
