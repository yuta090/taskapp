#!/usr/bin/env bash
# =============================================================================
# CRM PR21b（*_crm_sf_apply.sql）の検証ハーネス
#
# 起動済みの Postgres（scripts/verify-migrations-from-scratch.sh と同じ 127.0.0.1:55432）に使い捨ての DB を作り、
# _local_bootstrap.sql → 権限の代役（harness/space_role_boundary_setup.sql・supabase_function_default_acl.sql）→
# supabase/migrations を先頭から順に verbatim で流す。本 migration はもう 1 回流す（冪等）。
# そのあと PR1 と同じ crm_access_accounts_seed.sql → crm_sf_apply_assert.sql → 2 セッションの同時実行 → crm_sf_apply_assert_tail.sql で
# 挙動を確かめる（PASS[label] / FAIL[label]）。
#
# 使い方:
#   bash supabase/tests/run_crm_sf_apply.sh          # 全 PASS を期待
#   RED=1 bash supabase/tests/run_crm_sf_apply.sh    # 本 migration を流さずに回し、assert が落ちることを確かめる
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
DB="crm_sfa_test_$$"
RED="${RED:-0}"

shopt -s nullglob
targets=("$MIG"/*_crm_sf_apply.sql)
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

echo "== checks: crm_sf_apply_assert.sql =="
OUT="$WORK/checks.out"
set +e
PGOPTIONS='--client-min-messages=notice' psql "$conn" -v ON_ERROR_STOP=1 -f "$TST/crm_sf_apply_assert.sql" > "$OUT" 2>&1
rc=$?
set -e
if [ "$rc" -ne 0 ] || grep -q "ERROR" "$OUT"; then
  echo "HARNESS ERROR:"; grep -B2 -A3 "ERROR" "$OUT" | head -40; exit 1
fi
if ! grep -q "CRM SF APPLY CHECKS DONE" "$OUT"; then
  echo "HARNESS ERROR: assert did not reach the end"; tail -20 "$OUT"; exit 1
fi

RES="$WORK/results.txt"
grep -oE "(PASS|FAIL)\[[a-z0-9_]+\].*" "$OUT" > "$RES" || true
record(){ echo "$1" >> "$RES"; }

S1='b1000000-0000-0000-0000-000000000001'
O1='a1000000-0000-0000-0000-000000000001'

echo "== concurrency c1: 候補を読んだあとに別の人が sf_id を書き換える =="
E6='e1000000-0000-0000-0000-000000000006'
psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/c1_b.out" 2>&1 <<SQL &
begin;
update public.crm_accounts set sf_id = '001000000000007AAA' where id = '$E6';
select pg_sleep(2);
commit;
SQL
B_PID=$!
sleep 0.7
psql "$conn" -qtA > "$WORK/c1_a.out" 2>&1 <<SQL || true
select 'a=' || test.st(r) || '/' || coalesce(test.cnt(r, 'id_conflict'), '-')
  from (select test.apply((select val from test.v where k = 'run_c1')::uuid, (select val from test.v where k = 'p_c1')::jsonb) as r) x;
SQL
wait "$B_PID" || true
A_LINE="$(grep -m1 -o 'a=.*' "$WORK/c1_a.out" || true)"
if [ "$A_LINE" = "a=done/1" ]; then record "PASS[conc_c1_id_conflict]: $A_LINE"; else record "FAIL[conc_c1_id_conflict]: got ${A_LINE:-<none>} $(head -3 "$WORK/c1_a.out")"; fi
ROW="$(psql "$conn" -qtA -c "select name || ':' || sf_id from public.crm_accounts where id = '$E6'")"
if [ "$ROW" = "手元6:001000000000007AAA" ]; then record "PASS[conc_c1_row_kept]: $ROW"; else record "FAIL[conc_c1_row_kept]: got $ROW"; fi

echo "== concurrency c2: 責任者の取引先の付け替え中に活動を付ける =="
E8='e1000000-0000-0000-0000-000000000008'
F1='f1000000-0000-0000-0000-000000000001'
psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/c2_a.out" 2>&1 <<SQL &
begin;
update public.crm_contacts set account_id = '$E8' where id = '$F1';
select pg_sleep(2);
commit;
SQL
A_PID=$!
sleep 0.7
psql "$conn" -qtA > "$WORK/c2_b.out" 2>&1 <<SQL || true
insert into public.crm_activities (space_id, org_id, sobject, subject, who_contact_id) values ('$S1', '$O1', 'Task', '付け替え中の電話', '$F1');
SQL
wait "$A_PID" || true
ACC="$(psql "$conn" -qtA -c "select account_id from public.crm_activities where who_contact_id = '$F1' and subject = '付け替え中の電話'")"
if [ "$ACC" = "$E8" ]; then record "PASS[conc_c2_activity_follows]: $ACC"; else record "FAIL[conc_c2_activity_follows]: got ${ACC:-<none>} $(head -3 "$WORK/c2_b.out")"; fi

echo "== checks: crm_sf_apply_assert_tail.sql =="
OUT2="$WORK/checks_tail.out"
set +e
PGOPTIONS='--client-min-messages=notice' psql "$conn" -v ON_ERROR_STOP=1 -f "$TST/crm_sf_apply_assert_tail.sql" > "$OUT2" 2>&1
rc=$?
set -e
if [ "$rc" -ne 0 ] || grep -q "ERROR" "$OUT2"; then
  echo "HARNESS ERROR (tail):"; grep -B2 -A3 "ERROR" "$OUT2" | head -40; exit 1
fi
if ! grep -q "CRM SF APPLY TAIL DONE" "$OUT2"; then
  echo "HARNESS ERROR: tail did not reach the end"; tail -20 "$OUT2"; exit 1
fi
grep -oE "(PASS|FAIL)\[[a-z0-9_]+\].*" "$OUT2" >> "$RES" || true
if [ -n "${KEEP_OUT:-}" ]; then cat "$OUT" "$OUT2" > "$KEEP_OUT"; fi
NPASS="$(grep -c '^PASS\[' "$RES" || true)"
NFAIL="$(grep -c '^FAIL\[' "$RES" || true)"

if [ "$RED" = "1" ]; then
  grep '^FAIL\[' "$RES" | head -15 | sed 's/^/  /'
  echo "PASS: $NPASS  FAIL: $NFAIL"
  if [ "$NFAIL" -eq 0 ]; then echo "RED NOT REPRODUCED: no assert failed without the migration"; exit 1; fi
  echo "RED CONFIRMED: $NFAIL assert(s) fail without the migration"
  exit 0
fi

grep '^FAIL\[' "$RES" | sed 's/^/  /' || true
echo "PASS: $NPASS  FAIL: $NFAIL"
if [ "$NFAIL" -ne 0 ] || [ "$NPASS" -eq 0 ]; then
  echo "CRM SF APPLY CHECKS FAILED"; exit 1
fi
echo "CRM SF APPLY CHECKS PASSED"
