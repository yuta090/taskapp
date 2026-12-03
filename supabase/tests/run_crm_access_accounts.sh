#!/usr/bin/env bash
# =============================================================================
# CRM PR1（*_crm_access_accounts.sql）の検証ハーネス
#
# 起動済みの Postgres（scripts/verify-migrations-from-scratch.sh と同じ 127.0.0.1:55432）に使い捨ての DB を作り、
# _local_bootstrap.sql → 権限の代役（harness/space_role_boundary_setup.sql・supabase_function_default_acl.sql）→
# supabase/migrations を先頭から順に verbatim で流す。本 migration はもう 1 回流す（冪等）。
# そのあと crm_access_accounts_seed.sql → crm_access_accounts_assert.sql で挙動を確かめる（PASS[label] / FAIL[label]）。
# 続けて GREEN のときだけ:
#   conc_*      2 つの接続から同じ人が rpc_crm_enable_space を同時に呼んでも、行は 1 つ・どちらもエラーにならない
#   selfcheck_* 欠けた crm_ の表がある DB に本 migration を流すと、末尾の確認で止まる（1 トランザクションで流して取り消す）
#   allowlist_* anon が実行できる definer の許容リストに crm の関数が無い
#
# 使い方:
#   bash supabase/tests/run_crm_access_accounts.sh          # 全 PASS を期待
#   RED=1 bash supabase/tests/run_crm_access_accounts.sh    # 本 migration を流さずに回し、assert が落ちることを確かめる
#   PGPORT=<番号> で接続先のポートを変えられる
# 必要: PostgreSQL 17（psql）。場所は PGBIN で変えられる。
# =============================================================================
set -euo pipefail

PGBIN="${PGBIN:-/opt/homebrew/opt/postgresql@17/bin}"
if [ -x "$PGBIN/psql" ]; then export PATH="$PGBIN:$PATH"; fi

TST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$TST/../.." && pwd)"
MIG="$REPO/supabase/migrations"
PORT="${PGPORT:-55432}"
HOST="127.0.0.1"
DB="crm_access_accounts_test_$$"
RED="${RED:-0}"

shopt -s nullglob
targets=("$MIG"/*_crm_access_accounts.sql)
shopt -u nullglob
if [ "${#targets[@]}" -ne 1 ]; then echo "target migration not found or ambiguous: ${targets[*]:-none}"; exit 1; fi
TARGET="${targets[0]}"

pg_isready -h "$HOST" -p "$PORT" -q || { echo "Postgres が $HOST:$PORT で起動していません"; exit 1; }

WORK="$(mktemp -d)"
cleanup(){ psql -h "$HOST" -p "$PORT" -U postgres -q -c "drop database if exists \"$DB\";" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

conn="host=$HOST port=$PORT user=postgres dbname=$DB"
apply_plain(){ PGOPTIONS='--client-min-messages=warning' psql "$conn" -q -v ON_ERROR_STOP=1 -f "$1" >/dev/null; }
apply_tx(){ PGOPTIONS='--client-min-messages=warning' psql "$conn" -q -v ON_ERROR_STOP=1 -1 -f "$1" >/dev/null; }

psql -h "$HOST" -p "$PORT" -U postgres -q -c "create database \"$DB\";"

echo "== bootstrap + Supabase の権限の代役 =="
apply_plain "$TST/_local_bootstrap.sql"
apply_tx "$TST/harness/space_role_boundary_setup.sql"
apply_tx "$TST/harness/supabase_function_default_acl.sql"

echo "== migrations (verbatim) =="
n=0
for f in $(ls "$MIG"/*.sql | sort); do
  if [ "$RED" = "1" ] && [ "$f" = "$TARGET" ]; then echo "   RED: skip $(basename "$f")"; continue; fi
  if ! apply_plain "$f" 2>"$WORK/mig_err.txt"; then
    echo "failed: $(basename "$f")"; head -20 "$WORK/mig_err.txt"; exit 1
  fi
  n=$((n + 1))
done
echo "   applied $n migrations"

if [ "$RED" != "1" ]; then
  echo "== target migration again (idempotent, one transaction): $(basename "$TARGET") =="
  apply_tx "$TARGET"
fi

echo "== seed =="
apply_plain "$TST/crm_access_accounts_seed.sql"

echo "== checks: crm_access_accounts_assert.sql =="
OUT="$WORK/checks.out"
set +e
PGOPTIONS='--client-min-messages=notice' psql "$conn" -v ON_ERROR_STOP=1 -f "$TST/crm_access_accounts_assert.sql" > "$OUT" 2>&1
rc=$?
set -e
if [ "$rc" -ne 0 ] || grep -q "ERROR" "$OUT"; then
  echo "HARNESS ERROR:"; grep -B2 -A3 "ERROR" "$OUT" | head -40; exit 1
fi
if ! grep -q "CRM ACCESS ACCOUNTS CHECKS DONE" "$OUT"; then
  echo "HARNESS ERROR: assert did not reach the end"; tail -20 "$OUT"; exit 1
fi

RES="$WORK/results.txt"
grep -oE "(PASS|FAIL)\[[a-z0-9_]+\].*" "$OUT" > "$RES" || true

if [ "$RED" = "1" ]; then
  NPASS="$(grep -c '^PASS\[' "$RES" || true)"
  NFAIL="$(grep -c '^FAIL\[' "$RES" || true)"
  grep '^FAIL\[' "$RES" | head -15 | sed 's/^/  /'
  echo "PASS: $NPASS  FAIL: $NFAIL"
  if [ "$NFAIL" -eq 0 ]; then echo "RED NOT REPRODUCED: no assert failed without the migration"; exit 1; fi
  echo "RED CONFIRMED: $NFAIL assert(s) fail without the migration"
  exit 0
fi

record(){ echo "$1" >> "$RES"; }

echo "== concurrency: two sessions call rpc_crm_enable_space for the same person =="
S1='b1000000-0000-0000-0000-000000000001'
CC='c1000000-0000-0000-0000-000000000013'
CLAIMS="{\"sub\":\"$CC\",\"role\":\"authenticated\",\"aal\":\"aal1\"}"
psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/conc_a.out" 2>&1 <<SQL &
begin;
set local role authenticated;
select set_config('request.jwt.claims', '$CLAIMS', true);
select 'a=' || public.rpc_crm_enable_space('$S1')::text;
select pg_sleep(2);
commit;
SQL
A_PID=$!
sleep 0.7
psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/conc_b.out" 2>&1 <<SQL || true
begin;
set local role authenticated;
select set_config('request.jwt.claims', '$CLAIMS', true);
select 'b=' || public.rpc_crm_enable_space('$S1')::text
       || ' waited=' || (extract(epoch from clock_timestamp() - statement_timestamp()) > 0.5)::text;
commit;
SQL
wait "$A_PID" || true
if grep -q "ERROR" "$WORK/conc_a.out" "$WORK/conc_b.out"; then
  record "FAIL[conc_no_errors]: $(grep -h ERROR "$WORK/conc_a.out" "$WORK/conc_b.out" | head -1)"
else
  record "PASS[conc_no_errors]: both sessions finished"
fi
B_LINE="$(grep -m1 '^b=' "$WORK/conc_b.out" || true)"
if [ "$B_LINE" = "b= waited=true" ]; then record "PASS[conc_second_waited]: $B_LINE"; else record "FAIL[conc_second_waited]: got ${B_LINE:-<none>}"; fi
CNT="$(psql "$conn" -qtA -c "select count(*) || ':' || bool_and(can_write) from public.crm_space_access where space_id = '$S1' and user_id = '$CC'")"
if [ "$CNT" = "1:true" ]; then record "PASS[conc_one_row]: $CNT"; else record "FAIL[conc_one_row]: got $CNT, want 1:true"; fi

echo "== self-check: 欠けた crm_ の表があると本 migration の末尾の確認で止まる（1 トランザクションで流し、取り消す） =="
SC_ERR="$WORK/selfcheck.txt"
set +e
{ echo "create table public.crm_zz_selfcheck (id uuid primary key, space_id uuid not null, org_id uuid not null);"; cat "$TARGET"; } \
  | PGOPTIONS='--client-min-messages=warning' psql "$conn" -q -v ON_ERROR_STOP=1 -1 >/dev/null 2>"$SC_ERR"
sc_rc=$?
set -e
if [ "$sc_rc" -ne 0 ] && grep -q "crm_zz_selfcheck" "$SC_ERR"; then
  record "PASS[selfcheck_stops_on_bad_crm_table]: stopped ($(grep -m1 -o 'crm_zz_selfcheck:[^,]*' "$SC_ERR" | head -1))"
else
  record "FAIL[selfcheck_stops_on_bad_crm_table]: rc=$sc_rc $(head -1 "$SC_ERR")"
fi
left="$(psql "$conn" -qtA -c "select coalesce(to_regclass('public.crm_zz_selfcheck')::text, 'none')")"
if [ "$left" = "none" ]; then record "PASS[selfcheck_rolled_back]: table not left"; else record "FAIL[selfcheck_rolled_back]: table left"; fi

echo "== allowlist: anon が実行できる definer の許容リストに crm の関数が無い =="
if grep -vE '^[[:space:]]*(#|$)' "$TST/allowlist/anon_definer_functions.txt" | grep -qi crm; then
  record "FAIL[allowlist_no_crm]: crm function found in allowlist"
else
  record "PASS[allowlist_no_crm]: none"
fi

sed 's/^/  /' "$RES"
NPASS="$(grep -c '^PASS\[' "$RES" || true)"
NFAIL="$(grep -c '^FAIL\[' "$RES" || true)"
echo "PASS: $NPASS  FAIL: $NFAIL"
if [ "$NFAIL" -ne 0 ] || [ "$NPASS" -eq 0 ]; then
  echo "CRM ACCESS ACCOUNTS CHECKS FAILED"; exit 1
fi
echo "CRM ACCESS ACCOUNTS CHECKS PASSED"
