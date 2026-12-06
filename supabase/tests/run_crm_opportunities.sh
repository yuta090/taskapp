#!/usr/bin/env bash
# =============================================================================
# CRM PR3（*_crm_opportunities.sql）の検証ハーネス
#
# 起動済みの Postgres（scripts/verify-migrations-from-scratch.sh と同じ 127.0.0.1:55432）に使い捨ての DB を作り、
# _local_bootstrap.sql → 権限の代役（harness/space_role_boundary_setup.sql・supabase_function_default_acl.sql）→
# supabase/migrations を先頭から順に verbatim で流す。本 migration はもう 1 回流す（冪等）。
# そのあと PR1 と同じ crm_access_accounts_seed.sql → crm_opportunities_assert.sql で挙動を確かめる（PASS[label] / FAIL[label]）。
#
# 使い方:
#   bash supabase/tests/run_crm_opportunities.sh          # 全 PASS を期待
#   RED=1 bash supabase/tests/run_crm_opportunities.sh    # 本 migration を流さずに回し、assert が落ちることを確かめる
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
DB="crm_opportunities_test_$$"
RED="${RED:-0}"

shopt -s nullglob
targets=("$MIG"/*_crm_opportunities.sql)
shopt -u nullglob
if [ "${#targets[@]}" -ne 1 ]; then echo "target migration not found or ambiguous: ${targets[*]:-none}"; exit 1; fi
TARGET="${targets[0]}"
# 本体（crm_opportunities_sync_stage）を差し替えた後続の migration。本体を流し直したら、これも流し直す
FIXES=("$MIG"/*_crm_opp_explicit_probability.sql)
# さらに後続の PR13（選択肢の設定）。商談のトリガー関数を definer に差し替えるので、流し直したら最後にこれも流し直す（最終の定義で確かめる）
PICKS=("$MIG"/*_crm_picklist_settings.sql)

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
  for f in "${FIXES[@]}"; do [ -f "$f" ] && apply_tx "$f"; done
  for f in "${PICKS[@]}"; do [ -f "$f" ] && apply_tx "$f"; done
fi

echo "== seed =="
apply_plain "$TST/crm_access_accounts_seed.sql"

echo "== checks: crm_opportunities_assert.sql =="
OUT="$WORK/checks.out"
set +e
# assert 側が後追い投入の確認で本 migration をもう 1 回流す（\i）。RED のときは何も流さない
ASSERT_TARGET="$TARGET"
ASSERT_FIX="${FIXES[0]:-/dev/null}"
[ -f "$ASSERT_FIX" ] || ASSERT_FIX="/dev/null"
ASSERT_PICK="${PICKS[0]:-/dev/null}"
[ -f "$ASSERT_PICK" ] || ASSERT_PICK="/dev/null"
if [ "$RED" = "1" ]; then ASSERT_TARGET="/dev/null"; ASSERT_FIX="/dev/null"; ASSERT_PICK="/dev/null"; fi
PGOPTIONS='--client-min-messages=notice' psql "$conn" -v ON_ERROR_STOP=1 -v target_migration="$ASSERT_TARGET" -v fix_migration="$ASSERT_FIX" -v picklist_migration="$ASSERT_PICK" -f "$TST/crm_opportunities_assert.sql" > "$OUT" 2>&1
rc=$?
set -e
if [ "$rc" -ne 0 ] || grep -q "ERROR" "$OUT"; then
  echo "HARNESS ERROR:"; grep -B2 -A3 "ERROR" "$OUT" | head -40; exit 1
fi
if ! grep -q "CRM OPPORTUNITIES CHECKS DONE" "$OUT"; then
  echo "HARNESS ERROR: assert did not reach the end"; tail -20 "$OUT"; exit 1
fi

RES="$WORK/results.txt"
grep -oE "(PASS|FAIL)\[[a-z0-9_]+\].*" "$OUT" > "$RES" || true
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
  echo "CRM OPPORTUNITIES CHECKS FAILED"; exit 1
fi
echo "CRM OPPORTUNITIES CHECKS PASSED"
