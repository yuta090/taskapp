# TaskApp Specification Index

> **Last Updated**: 2026-03-05
> **Status**: Production Ready (AT-001〜AT-012 実装済み、スケジューリング Phase 1-4 完了、プリセットシステム実装済み（9ジャンル）、内部運用対応済み、バーンダウンチャート実装済み、completed_at 追跡実装済み、GitHub/Slack連携実装済み、管理パネル実装済み)

このファイルは現行仕様の一覧です。古いバージョンは `docs/archive/` を参照。

---

## Current Specifications

### Core Specs

| Document | Version | Path | Description |
|----------|---------|------|-------------|
| **API Spec** | v0.4 | `api/API_SPEC_v0.4.md` | RPC・認証・招待・課金API |
| **DDL** | v0.3〜v0.8 | `db/DDL_v0.3.sql` 〜 `db/DDL_v0.8_space_archive.sql` | DBスキーマ（差分DDL） |
| **UI Rules** | current | `spec/UI_RULES_AND_SCREENS.md` | 3ペイン、Amber-500、UIルール |
| **Review Spec** | current | `spec/REVIEW_SPEC.md` | 受け入れテスト AT-001〜AT-012 |
| **Decisions** | v5 | `notes/DECISIONS_v5.md` | 設計判断の記録 |

### Feature Specs

| Document | Path | Description |
|----------|------|-------------|
| **Auth/Invite/Billing** | `spec/AUTH_INVITE_BILLING_SPEC.md` | 認証・招待・課金仕様 |
| **Assignee/Owner** | `spec/ASSIGNEE_OWNER_SPEC.md` | 担当者・オーナー仕様 |
| **Scheduling** | `spec/SCHEDULING_SPEC.md` | 日程調整・ビデオ会議・Google Calendar連携 (Phase 1-4) |
| **Project Presets** | `spec/PRESET_SYSTEM_SPEC.md` | ジャンル別プリセット（Wiki+マイルストーン自動生成） |
| **Internal Ops** | `spec/INTERNAL_OPS_SPEC.md` | クライアント不在時の内部運用対応（レビューUI・ラベル抽象化） |
| **決定の記録** | `spec/DECISION_RECORD_SPEC.md` | 確定するのはページでなく決定1件 v1.0（決める札の紐づけ方で完了の可否が決まる・確定時点の控えに名札・「凍結」は編集を止めない） |
| **Doc Links (Wiki/議事録)** | `spec/DOC_LINK_SPEC.md` | 本文からファイル・Wiki・議事録・タスクへリンクを貼る v1.1（画面と CLI/API で同じ形・同じタブで開いて戻れる・タスクの説明文の URL も押せる） |
| **Co-editing（同時編集）** | `spec/COEDITING_SPEC.md` | 議事録・Wiki の同時編集 v1.1（Yjs・正本は今の列のまま・器は編集中だけ・保存は書記1人）**議事録は実装済み（組織ごとに開く）・Wiki は未着手** |
| **投票ブロック** | `spec/DOC_VOTE_SPEC.md` | Wiki・議事録の投票 v1.0（OK/NG/保留・理由必須は作成時に固定・票は本文でなく DB・履歴は追記だけ・相手先の差し込みは台帳経由）**PR1（社内の Wiki）実装中** |
| **CRM（営業）** | `spec/CRM_SPEC.md` | SF の標準オブジェクトにそろえた営業機能 v1.0（space 単位・権限はチェックで付けた人だけ・フェーズは日本語 10 段・MCP は 1 件ずつで削除は CLI だけ・SF との同期は向きを設定で選ぶ）**設計確定・未実装（PR0〜PR25）** |
| **Data Table View** | `spec/DATA_TABLE_VIEW_SPEC.md` | ファイル(CSV/TSV)→表ビュー v0.1（読み取り専用）＋リッチ編集 v1.0 方針 |
| **Burndown Chart** | `spec/BURNDOWN_SPEC.md` | バーンダウンチャート & マイルストーン開始日（Phase 1-2.5） |
| **Design System** | `design/DESIGN_SYSTEM.md` | デザイントークン・ステータス色・コンポーネントパターン |
| **Space Archive & Folders** | `spec/SPACE_ARCHIVE_AND_FOLDERS_SPEC.md` | スペースアーカイブ・フォルダグループ |
| **GitHub Integration** | `spec/GITHUB_INTEGRATION_SPEC.md` | GitHub App連携・PR追跡・Webhook |
| **GitHub Issues Link** | `spec/GITHUB_ISSUES_LINK_SPEC.md` | GitHub Issues をタスクに添付（1:多・ミラーではない）・AgentPMからIssue作成（タイトルに [TP-番号]）・PR→Issue→タスクの自動紐づけ・全部閉じたら社内へ確認通知 v1.1（設計確定・未実装） |
| **Slack Integration** | `spec/SLACK_INTEGRATION_SPEC.md` | Slack Bot通知・コマンド・OAuth |
| **Admin Panel** | `spec/ADMIN_PANEL_SPEC.md` | スーパー管理者運用パネル（17ページ） |
| **Admin Funnel Analytics** | `spec/ADMIN_FUNNEL_ANALYTICS.md` | 会員登録後の節目（22個）と流入経路の記録・運営分析 v1.0 |
| **Estimate Workflow** | `spec/ESTIMATE_WORKFLOW_SPEC.md` | 見積もりワークフロー（金額提示→承認/再見積もり） |
| **Billing Document** | `spec/BILLING_DOCUMENT_SPEC.md` | 見積書・請求書の外部連携（freee請求書/MFクラウド請求書/Misoca。書類の作成と状態取り込みのみ・会計データは扱わない） |
| **Notification & Inbox** | `spec/NOTIFICATION_INBOX_SPEC.md` | 通知分類・アクション受信トレイ |
| **Settings UX** | `spec/SETTINGS_UX_SPEC.md` | 設定画面リデザイン（Phase 1-5） |
| **AI Estimation & Risk** | `spec/AI_ESTIMATION_RISK_SPEC.md` | AI見積もり支援・リスク予測 |
| **Task Export & API Keys** | `spec/TASK_EXPORT_API_KEYS_SPEC.md` | CSVエクスポート・APIキー・MCPツール |
| **CRM CSV Export** | `spec/CRM_CSV_EXPORT.md` | CRM 一覧 5 つの CSV 書き出し（取り込めば元に戻る形・CSV インジェクション対策・別プロジェクトへの引っ越し手順） |
| **UX Features** | `spec/UX_FEATURES_SPEC.md` | キーボードショートカット・コマンドパレット・オンボーディング |
| **Task Hierarchy** | `spec/MULTI_LEVEL_HIERARCHY_SPEC.md` | 多階層タスク（最大10階層・現行） |
| **Subtask Hierarchy (旧)** | `spec/SUBTASK_HIERARCHY_SPEC.md` | 親子タスク階層（1レベル・v2.1で廃止、履歴） |
| **Client Reminder** | `spec/CLIENT_REMINDER_SPEC.md` | クライアント滞留リマインドメール（1日3回・pg_cron） |
| **Browser Push** | `spec/BROWSER_PUSH_SPEC.md` | ブラウザ通知（Web Push・VAPID・pg_net dispatch） |
| **MCP Tool Governance** | `spec/MCP_TOOL_GOVERNANCE.md` | MCPツール4ティアアクセス制御 |
| **CLI Spec** | `spec/CLI_SPEC.md` | AgentPM CLI仕様 |
| **CLI Dynamic Manifest** | `spec/CLI_DYNAMIC_MANIFEST_SPEC.md` | CLI動的マニフェスト（JSON駆動コマンド登録） |
| **Estimate Workflow** | `spec/ESTIMATE_WORKFLOW_SPEC.md` | 見積もりワークフロー（送信→承認/再見積もり） |
| **AI Secretary Design** | `spec/AI_SECRETARY_DESIGN_v0.1.md` | AI秘書（回収・催促・証跡）設計骨格 v0.1（配管はStage 1実装済み） |
| **Channel Plumbing** | `spec/CHANNEL_PLUMBING_SPEC.md` | チャネル配管 Stage 1（channel_messagesログ・LINE webhook/送信・突合・添付保存・redaction・友だち追加QR導線） |
| **AI Secretary Stage 2** | `spec/AI_SECRETARY_STAGE2_DESIGN.md` | Stage 2 設計（秘書コンソール・グループLINE×日次タスク抽出・友だち特典・アカウント所有構造）— 2a/2b実装済み（2c友だち特典は未） |
| **AI Secretary Stage 2.5** | `spec/AI_SECRETARY_STAGE2_5_GROUP_UX.md` | グループ運用の現実対応パック（pickup_mode: all/mention_only/off・メンション即時タスク化・完了の記名/取り消し）— 実装済み |
| **AI Secretary Stage 2.6** | `spec/AI_SECRETARY_STAGE2_6_DUE_ASSIGNEE.md` | 申し送りの期限（日付＋時刻）と担当（名前ラベル／LINE userId／identity の3段・メンション優先）— 実装済み |
| **AI Secretary Stage 3** | `spec/AI_SECRETARY_STAGE3_INTEGRATIONS.md` | 外部ツール連携シンク（integration_sinks/配達outbox・Webhook/Notion/Google Sheets）— 実装済み |

### Prototypes

| Document | Path | Description |
|----------|------|-------------|
| **v29 (Base)** | `prototypes/TaskApp_MasterPrototype_v29.html` | 最新ベースプロトタイプ |
| **v29 Variants** | `prototypes/TaskApp_MasterPrototype_v29_*.html` | 機能別バリアント |

### Other Documents

| Document | Path | Description |
|----------|------|-------------|
| **Slack Setup** | `SLACK_SETUP.md` | Slack連携セットアップガイド |
| **GitHub Milestone Design** | `design/GITHUB_MILESTONE_INTEGRATION.md` | GitHubマイルストーン連携設計（**廃止**・`spec/GITHUB_ISSUES_LINK_SPEC.md` §12 に置換） |
| **UX Improvements** | `ux/*.md` | UX改善ドキュメント（20件） |
| **LP Design** | `LP_DESIGN_SPEC.md` | ランディングページデザイン仕様 |
| **Strong Points** | `STRONG_POINTS.md` | 製品強み・差別化ポイント |

### Templates

| Document | Path | Description |
|----------|------|-------------|
| **Meeting Minutes** | `spec/MEETING_MINUTES_TEMPLATE.md` | 議事録から札（タスク）を作る v1.1（チェックリスト行に Wiki ページのリンクを差し込む方式。「仕様書として扱う」の有無で決める札／ふつうのタスクが決まる。旧 `SPEC(/spec/…#…)` も動く） |
| **Review Spec Template** | `spec/REVIEW_SPEC_TEMPLATE.md` | レビュー仕様テンプレート |
| **UI Rules Template** | `spec/UI_RULES_AND_SCREENS_TEMPLATE.md` | UI仕様テンプレート |

---

## Implementation Status

### Completed (実装済み)

| AT | Feature | Status |
|----|---------|--------|
| AT-001 | 会議作成（参加者必須） | ✅ |
| AT-002 | 会議開始前は決定不可 | ✅ |
| AT-003 | 会議終了通知（冪等） | ✅ |
| AT-004 | 会議終了通知内容 | ✅ |
| AT-005 | 議事録パーサー | ✅ |
| AT-006 | 会議内SPEC決定ログ | ✅ |
| AT-007 | 会議外クライアント確定 | ✅ |
| AT-008 | 入力者/意思決定者分離 | ✅ |
| AT-009 | decided→implemented導線 | ✅ |
| AT-010 | クライアントダッシュボード | ✅ |
| AT-011 | 通知受信者ロジック | ✅ |
| AT-012 | DB制約（SPECタスク） | ✅ |

### Performance Optimization

| Document | Path | Description |
|----------|------|-------------|
| **最適化計画** | `PERFORMANCE_OPTIMIZATION_PLAN.md` | Claude×Codex分析に基づく4フェーズ最適化 (Phase 1-4 完了) |

### Scheduling (スケジューリング機能)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | コア日程調整 (提案・回答・確定) | ✅ |
| Phase 2 | Google Calendar連携 (FreeBusy + OAuth) | ✅ |
| Phase 3 | ビデオ会議連携 (Google Meet / Zoom / Teams) | ✅ |
| Phase 4 | Realtime + pg_cron リマインダー + 期限切れ自動処理 | ✅ |

### Project Presets (プリセットシステム)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | DB + 型定義 + RPC + API | ✅ |
| Phase 2 | UI（SpaceCreateSheet + LeftNav統合） | ✅ |
| Phase 3 | 全6ジャンルテンプレート + Wiki条件修正 | ✅ |
| Phase 4 | Codexコードレビュー対応 | ✅ |

### Internal Operations (内部運用対応)

| Phase | Feature | Status |
|-------|---------|--------|
| P0-1 | rpc_review_open 承認維持修正 + セキュリティ強化 | ✅ |
| P0-2 | レビューUI導線（TaskReviewSection + バッジ） | ✅ |
| P1-1 | 会議クライアント必須緩和 | ✅ |
| P1-2 | client_scope デフォルト internal 化 | ✅ |
| P1-3 | UXラベル抽象化（外部/社内） | ✅ |

### Burndown Chart (バーンダウンチャート)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | マイルストーン start_date 追加 (DB + 型 + Hook + UI + Gantt) | ✅ |
| Phase 1.5 | 監査ログ整備 (useTasks に4イベント追加) | ✅ |
| Phase 2 | バーンダウンチャート (API + 集計ロジック + SVG + ページ) | ✅ |
| Phase 2.5 | completed_at 追跡 (DB トリガー + 型 + UI + 既存コンシューマー修正) | ✅ |

### Actionable Inbox (受信トレイアクション対応)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | 通知分類（actionable/informational）+ 要対応バッジ + タイプ別アクションパネル | ✅ |

### Settings UX Redesign (設定画面リデザイン)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | サイドバーナビゲーション（5カテゴリ分類） | ✅ |
| Phase 2 | sonner toast通知（alert()廃止・14箇所置換） | ✅ |
| Phase 3 | 接続ステータスバッジ（connected/disconnected/warning） | ✅ |
| Phase 4 | セットアップバナー（3ステップウィザード） | ✅ |
| Phase 5 | 設定検索（`/` / `Cmd+K` ショートカット） | ✅ |

### Pre-Mortem Analysis (プリモーテム分析)

| Document | Path | Description |
|----------|------|-------------|
| **プリモーテム分析レポート** | `PRE_MORTEM_REPORT.md` | 7チーム42件の課題・失敗シナリオ・ロードマップ |
| **失敗確率20%以下達成計画** | `FAILURE_MITIGATION_PLAN.md` | 実施済み施策・コスト試算・料金戦略・損益分岐点 |
| **DBインデックス提案** | `db/DDL_v0.7_performance_indexes.sql` | パフォーマンス用複合インデックス10本 |

### Space Archive & Folders (スペース管理)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase A | スペースアーカイブ (DB + Hook + LeftNav動的化 + 設定UI) | ✅ |
| Phase B | スペースフォルダ (DB + Hook + グループアコーディオン + 管理UI) | ✅ |

### GitHub Integration (GitHub連携)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | GitHub App Webhook + PR同期 + リポジトリ連携 | ✅ |
| Phase 2 | タスク-PRリンク（手動・自動） | ✅ |
| Phase 2.5 | PR 取り込み時に社内の担当者・責任者へ通知 | ✅ |
| Phase 3 | GitHubマイルストーン連携（PR merge→タスク完了） | 廃止（Issues 連携仕様 §12 に置換・2026-09-10） |
| Phase 4 | GitHub Issues 連携（添付モデル・Issue作成・全部閉じたら社内へ確認通知。`spec/GITHUB_ISSUES_LINK_SPEC.md`） | 設計確定・未実装 |

### Slack Integration (Slack連携)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | OAuth2 + Bot通知 + チャンネル連携 | ✅ |
| Phase 2 | スラッシュコマンド + インタラクション | ✅ |
| Phase 3 | モーダルUI + ユーザーマッピング | ✅ |

### Admin Panel (管理パネル)

| Phase | Feature | Status |
|-------|---------|--------|
| Phase 1 | ダッシュボード + ユーザー/組織/スペース管理 | ✅ |
| Phase 2 | 課金・招待・ログ・通知管理 | ✅ |
| Phase 3 | DBテーブルビューア + デザインシステムプレビュー | ✅ |

### Planned (計画中)

| Feature | Priority | Notes |
|---------|----------|-------|
| Stripe課金 | Medium | Pro/Enterpriseプラン |
| ネイティブアプリ | Medium | React Native (Expo) — `NATIVE_APP_MIGRATION_SPEC.md` |
| モバイルレスポンシブ | Medium | ポータル最適化 — `MOBILE_RESPONSIVE_SPEC.md` |
| ポータルUX改善 | Medium | alert→toast, トークン延長 — `PORTAL_UX_FIXES_SPEC.md` |
| Sentry監視 | Low | エラーモニタリング — `SENTRY_MONITORING_SPEC.md` |
| バックアップ/DR | Low | ヘルスチェック + PITR — `BACKUP_DR_SPEC.md` |
| 課金実装 | Medium | 制限 + Freeプラン — `BILLING_IMPLEMENTATION_SPEC.md` |

---

## Quick Reference

### Data Model Core Concepts

```
ball = 'client' | 'internal'     # 誰がボールを持っているか
origin = 'client' | 'internal'   # 誰が起票したか
type = 'task' | 'spec'           # 仕様タスクかどうか
decision_state = 'considering' | 'decided' | 'implemented'
```

### UI Rules (違反=バグ)

- **3ペイン固定**: [LeftNav: 240px] - [Main: flex-1] - [Inspector: 400px]
- **Inspector重複禁止**: 常にMainを縮小
- **Amber-500**: クライアント可視要素
- **楽観的更新**: 保存ボタン禁止
- **モーダル禁止**: タスク詳細

### Key RPC Functions

| RPC | Purpose |
|-----|---------|
| `rpc_pass_ball` | ボール移動 + 監査ログ |
| `rpc_decide_considering` | 検討中→決定 |
| `rpc_set_spec_state` | SPEC状態遷移 |
| `rpc_meeting_start/end` | 会議ライフサイクル |
| `rpc_parse_meeting_minutes` | 議事録→タスク生成 |
| `rpc_confirm_proposal_slot` | 日程調整スロット確定→会議自動作成 |
| `rpc_create_space_with_preset` | プリセット付きSpace原子的作成 |
| `rpc_review_open` | レビュー依頼（承認維持 + セキュリティ検証） |
| `GET /api/burndown` | バーンダウンチャート日次集計API |
| `GET /api/export/tasks` | タスクCSVエクスポート |
| `POST /api/tools` | MCP ツールAPI（Bearer Token認証） |
| `POST /api/github/webhook` | GitHub Webhook受信 |
| `POST /api/slack/notify` | Slack通知送信 |

---

## Archive

古いバージョンは以下を参照:

- `docs/archive/api/` - API Spec v0.2, v0.3
- `docs/archive/db/` - DDL v0.1, v0.2
- `docs/archive/notes/` - DECISIONS v1-v4
- `docs/archive/prototypes/` - Prototype v9-v28
