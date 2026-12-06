#!/usr/bin/env bash
# =============================================================================
# CRM PR13（*_crm_picklist_settings.sql）の検証ハーネス
#
# 起動済みの Postgres（scripts/verify-migrations-from-scratch.sh と同じ 127.0.0.1:55432）に使い捨ての DB を作り、
# _local_bootstrap.sql → 権限の代役（harness/space_role_boundary_setup.sql・supabase_function_default_acl.sql）→
# supabase/migrations を先頭から順に verbatim で流す。本 migration はもう 1 回流す（冪等）。
# そのあと PR1 と同じ crm_access_accounts_seed.sql → crm_picklist_settings_assert.sql で挙動を確かめる（PASS[label] / FAIL[label]）。
#
# 使い方:
#   bash supabase/tests/run_crm_picklist_settings.sh          # 全 PASS を期待
#   RED=1 bash supabase/tests/run_crm_picklist_settings.sh    # 本 migration を流さずに回し、assert が落ちることを確かめる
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
DB="crm_pls_test_$$"
RED="${RED:-0}"

shopt -s nullglob
targets=("$MIG"/*_crm_picklist_settings.sql)
shopt -u nullglob
if [ "${#targets[@]}" -gt 1 ] || { [ "${#targets[@]}" -eq 0 ] && [ "$RED" != "1" ]; }; then echo "target migration not found or ambiguous: ${targets[*]:-none}"; exit 1; fi
TARGET="${targets[0]:-}"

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

echo "== checks: crm_picklist_settings_assert.sql =="
OUT="$WORK/checks.out"
set +e
PGOPTIONS='--client-min-messages=notice' psql "$conn" -v ON_ERROR_STOP=1 -f "$TST/crm_picklist_settings_assert.sql" > "$OUT" 2>&1
rc=$?
set -e
if [ "$rc" -ne 0 ] || grep -q "ERROR" "$OUT"; then
  echo "HARNESS ERROR:"; grep -B2 -A3 "ERROR" "$OUT" | head -40; exit 1
fi
if ! grep -q "CRM PICKLIST SETTINGS CHECKS DONE" "$OUT"; then
  echo "HARNESS ERROR: assert did not reach the end"; tail -20 "$OUT"; exit 1
fi

RES="$WORK/results.txt"
grep -oE "(PASS|FAIL)\[[a-z0-9_]+\].*" "$OUT" > "$RES" || true

# -----------------------------------------------------------------------------
# 同時実行: リードの変換と、そのリードの状況の名前の変更（追従）が重なってもデッドロックしないこと
#   変換は、リードの行を取る前に crm_leads の ROW EXCLUSIVE を取る（取らないと、
#   「変換: リードの行 → 表の ROW EXCLUSIVE」と「設定: 表の SHARE ROW EXCLUSIVE → リードの行」が逆順で、40P01 になる）。
#   順序を決めるため、3 つの接続を時間差で動かす:
#     C(0 秒)  crm_accounts を ACCESS EXCLUSIVE で 2.5 秒握る（変換が取引先を作るところで止める）
#     B(0.5 秒) リードを変換する（C が済むまで、取引先の作成で待つ）
#     A(1 秒)  そのリードの状況の名前を変える（B がリードの行を持ったまま止まっている間に、追従で同じ行を書きに行く）
# -----------------------------------------------------------------------------
if [ "$RED" != "1" ]; then
  echo "== concurrency: lead convert vs. lead status rename =="
  CS1='b1000000-0000-0000-0000-000000000001'
  CO1='a1000000-0000-0000-0000-000000000001'
  CADM='c1000000-0000-0000-0000-000000000009'
  CLX='94400000-0000-0000-0000-0000000000e1'
  CCLAIMS="{\"sub\":\"$CADM\",\"role\":\"authenticated\",\"aal\":\"aal1\"}"
  psql "$conn" -qtA -v ON_ERROR_STOP=1 -c "insert into public.crm_leads (id, space_id, org_id, last_name, company, status) values ('$CLX','$CS1','$CO1','同時','同時商事','フォロー中')" >/dev/null
  CSID="$(psql "$conn" -qtA -c "select id from public.crm_lead_statuses where space_id = '$CS1' and api_name = 'フォロー中'")"
  psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/dl_c.out" 2>&1 <<SQL &
begin;
lock table public.crm_accounts in access exclusive mode;
select pg_sleep(2.5);
commit;
SQL
  pid_c=$!
  sleep 0.5
  psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/dl_b.out" 2>&1 <<SQL &
select 'convert=' || ((public._crm_lead_convert_impl('$CADM', '$CLX', null, '同時変換の取引先', false, null, null)) ->> 'account_created');
SQL
  pid_b=$!
  sleep 0.5
  psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/dl_a.out" 2>&1 <<SQL &
begin;
set local role authenticated;
select set_config('request.jwt.claims', '$CCLAIMS', true);
select 'rename=' || ((public.rpc_crm_lead_status_update('$CSID'::uuid, p_api_name => 'フォロー中同時')).api_name);
commit;
SQL
  pid_a=$!
  rc_c=0; rc_b=0; rc_a=0
  wait "$pid_c" || rc_c=$?
  wait "$pid_b" || rc_b=$?
  wait "$pid_a" || rc_a=$?
  DL_OUT="$(cat "$WORK/dl_c.out" "$WORK/dl_b.out" "$WORK/dl_a.out" | tr '\n' ' ')"
  if [ "$rc_c$rc_b$rc_a" = "000" ] && grep -q '^convert=true' "$WORK/dl_b.out" && grep -q '^rename=フォロー中同時' "$WORK/dl_a.out"; then
    echo "PASS[conc_convert_vs_rename]: both finished" >> "$RES"
  else
    echo "FAIL[conc_convert_vs_rename]: rc=$rc_c$rc_b$rc_a $DL_OUT" >> "$RES"
  fi
  CST="$(psql "$conn" -qtA -c "select status || ':' || is_converted::text from public.crm_leads where id = '$CLX'")"
  if [ "$CST" = "取引開始済み:true" ]; then echo "PASS[conc_lead_converted]: $CST" >> "$RES"; else echo "FAIL[conc_lead_converted]: got $CST" >> "$RES"; fi

  # migration の当て方: 商談の表が使われている間は、待たずに全体が失敗し（nowait）、空いたら当たる
  #   待つと、リード → 商談の順に表を取る migration が、商談 → リードの順に取る商談の削除とデッドロックしうる
  psql "$conn" -qtA -v ON_ERROR_STOP=1 > "$WORK/nw_c.out" 2>&1 <<SQL &
begin;
lock table public.crm_opportunities in row exclusive mode;
select pg_sleep(4);
commit;
SQL
  pid_nw=$!
  sleep 0.7
  nw_start=$(date +%s)
  if apply_tx "$TARGET" 2> "$WORK/nw_apply.err"; then nw_ok=1; else nw_ok=0; fi
  nw_sec=$(( $(date +%s) - nw_start ))
  wait "$pid_nw" || true
  if [ "$nw_ok" = "0" ] && grep -q "could not obtain lock" "$WORK/nw_apply.err" && [ "$nw_sec" -lt 3 ]; then
    echo "PASS[conc_migration_nowait]: failed in ${nw_sec}s without waiting" >> "$RES"
  else
    echo "FAIL[conc_migration_nowait]: ok=$nw_ok sec=$nw_sec $(head -c 300 "$WORK/nw_apply.err" | tr '\n' ' ')" >> "$RES"
  fi
  if apply_tx "$TARGET" 2> "$WORK/nw_apply2.err"; then echo "PASS[conc_migration_reapply_after]: applied" >> "$RES"; else echo "FAIL[conc_migration_reapply_after]: $(head -c 300 "$WORK/nw_apply2.err" | tr '\n' ' ')" >> "$RES"; fi
fi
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
  echo "CRM PICKLIST SETTINGS CHECKS FAILED"; exit 1
fi
echo "CRM PICKLIST SETTINGS CHECKS PASSED"
