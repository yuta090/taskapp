/**
 * Database types for TaskApp (DDL v0.2)
 *
 * These types should be generated from Supabase CLI in production:
 * npx supabase gen types typescript --project-id <project-id> > src/types/database.ts
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

// Task status values
export type TaskStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'considering'

// Ball ownership
export type BallSide = 'client' | 'internal' | 'agency' | 'vendor'

// Comment visibility
export type CommentVisibility = 'client' | 'internal' | 'vendor' | 'agency_only'

/** Wiki の版の種類。確定したときの控えだけを見分けるための印 */
export type WikiVersionKind = 'autosave' | 'decided' | 'implemented'

// Task type
export type TaskType = 'task' | 'spec'

// Decision state for spec tasks
export type DecisionState = 'considering' | 'decided' | 'implemented'

// Client scope for portal visibility
export type ClientScope = 'deliverable' | 'internal'

// Estimate status
export type EstimateStatus = 'none' | 'pending' | 'approved' | 'rejected'

// Meeting status
export type MeetingStatus = 'planned' | 'in_progress' | 'ended'

// Review status
export type ReviewStatus = 'open' | 'approved' | 'changes_requested' | 'cancelled'

// Review approval state
export type ApprovalState = 'pending' | 'approved' | 'blocked'

// Notification channel
export type NotificationChannel = 'in_app' | 'email'

// Task event actions (recommended values)
export type TaskEventAction =
  | 'TASK_CREATE'
  | 'TASK_UPDATE'
  | 'PASS_BALL'
  | 'SET_OWNERS'
  | 'CONSIDERING_DECIDE'
  | 'SPEC_DECIDE'
  | 'SPEC_IMPLEMENT'
  | 'REVIEW_OPEN'
  | 'REVIEW_APPROVE'
  | 'REVIEW_BLOCK'
  | 'MEETING_START'
  | 'MEETING_END'
  | string // Allow custom actions

// Evidence types for decisions
export type EvidenceType = 'meeting' | 'chat' | 'email' | 'call' | 'other'

// Org membership role
export type OrgRole = 'owner' | 'member' | 'client'

// Space membership role
export type SpaceRole = 'admin' | 'editor' | 'viewer' | 'client' | 'vendor'

// Invite role
export type InviteRole = 'client' | 'member' | 'vendor'

// Billing status
export type BillingStatus = 'active' | 'trialing' | 'past_due' | 'canceled'

// Scheduling proposal status
export type ProposalStatus = 'open' | 'confirmed' | 'cancelled' | 'expired'

// Slot response type
export type SlotResponseType = 'available' | 'unavailable_but_proceed' | 'unavailable'

// Respondent side
export type RespondentSide = 'client' | 'internal'

// Video conference provider
export type VideoProvider = 'zoom' | 'google_meet' | 'teams'

// AI秘書 Stage5 期限リマインド: occurrence のテンプレラベル(offset_minutesとは独立)
export type DueReminderKind = 'due_soon' | 'due_today' | 'overdue_confirm'

// occurrence のライフサイクル状態
export type DueReminderOccurrenceStatus = 'pending' | 'leased' | 'sent' | 'suppressed' | 'canceled'

export interface Database {
  public: {
    Tables: {
      profiles: {
        Row: {
          id: string
          display_name: string
          avatar_url: string | null
          is_superadmin: boolean
          onboarding_flags: Record<string, boolean>
          due_reminder_enabled: boolean
          created_at: string
          updated_at: string
        }
        Insert: {
          id: string
          display_name?: string
          avatar_url?: string | null
          is_superadmin?: boolean
          onboarding_flags?: Record<string, boolean>
          due_reminder_enabled?: boolean
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          display_name?: string
          avatar_url?: string | null
          is_superadmin?: boolean
          onboarding_flags?: Record<string, boolean>
          due_reminder_enabled?: boolean
          created_at?: string
          updated_at?: string
        }
      }
      organizations: {
        Row: {
          id: string
          name: string
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          name: string
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          name?: string
          created_at?: string
          updated_at?: string
        }
      }
      org_memberships: {
        Row: {
          id: string
          org_id: string
          user_id: string
          role: OrgRole
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          user_id: string
          role: OrgRole
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          user_id?: string
          role?: OrgRole
          created_at?: string
        }
      }
      spaces: {
        Row: {
          id: string
          org_id: string
          type: 'project' | 'personal'
          name: string
          owner_user_id: string | null
          preset_genre: string | null
          archived_at: string | null
          archived_by: string | null
          group_id: string | null
          sort_order: number
          portal_visible_sections: {
            tasks: boolean
            requests: boolean
            all_tasks: boolean
            files: boolean
            meetings: boolean
            wiki: boolean
            history: boolean
          }
          // 既定の利益率・協力会社向けの表示設定は社内専用の別表 space_agency_settings にある（useSpaceRow が埋め込みで読む）
          agency_mode: boolean
          /** 社内承認の既定の承認者(承認者選択の初期値) */
          default_reviewer_ids: string[]
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          type: 'project' | 'personal'
          name: string
          owner_user_id?: string | null
          preset_genre?: string | null
          archived_at?: string | null
          archived_by?: string | null
          group_id?: string | null
          sort_order?: number
          portal_visible_sections?: {
            tasks: boolean
            requests: boolean
            all_tasks: boolean
            files: boolean
            meetings: boolean
            wiki: boolean
            history: boolean
          }
          agency_mode?: boolean
          default_reviewer_ids?: string[]
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          type?: 'project' | 'personal'
          name?: string
          owner_user_id?: string | null
          preset_genre?: string | null
          archived_at?: string | null
          archived_by?: string | null
          group_id?: string | null
          sort_order?: number
          portal_visible_sections?: {
            tasks: boolean
            requests: boolean
            all_tasks: boolean
            files: boolean
            meetings: boolean
            wiki: boolean
            history: boolean
          }
          agency_mode?: boolean
          default_reviewer_ids?: string[]
          created_at?: string
        }
      }
      space_agency_settings: {
        Row: {
          space_id: string
          org_id: string
          default_margin_rate: number | null
          vendor_settings: {
            show_client_name: boolean
            allow_client_comments: boolean
          }
          created_at: string
          updated_at: string
        }
        Insert: {
          space_id: string
          org_id?: string
          default_margin_rate?: number | null
          vendor_settings?: {
            show_client_name: boolean
            allow_client_comments: boolean
          }
          created_at?: string
          updated_at?: string
        }
        Update: {
          space_id?: string
          org_id?: string
          default_margin_rate?: number | null
          vendor_settings?: {
            show_client_name: boolean
            allow_client_comments: boolean
          }
          created_at?: string
          updated_at?: string
        }
      }
      space_groups: {
        Row: {
          id: string
          org_id: string
          name: string
          sort_order: number
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          name: string
          sort_order?: number
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          name?: string
          sort_order?: number
          created_at?: string
        }
      }
      space_memberships: {
        Row: {
          id: string
          space_id: string
          user_id: string
          role: SpaceRole
          created_at: string
        }
        Insert: {
          id?: string
          space_id: string
          user_id: string
          role: SpaceRole
          created_at?: string
        }
        Update: {
          id?: string
          space_id?: string
          user_id?: string
          role?: SpaceRole
          created_at?: string
        }
      }
      invites: {
        Row: {
          id: string
          org_id: string
          space_id: string
          email: string
          role: InviteRole
          token: string
          expires_at: string
          accepted_at: string | null
          created_by: string
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          email: string
          role: InviteRole
          token: string
          expires_at: string
          accepted_at?: string | null
          created_by: string
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          email?: string
          role?: InviteRole
          token?: string
          expires_at?: string
          accepted_at?: string | null
          created_by?: string
          created_at?: string
        }
      }
      plans: {
        Row: {
          id: string
          name: string
          projects_limit: number | null
          members_limit: number | null
          clients_limit: number | null
          storage_limit_bytes: number | null
          stripe_product_id: string | null
          stripe_price_id: string | null
          is_active: boolean
          created_at: string
        }
        Insert: {
          id: string
          name: string
          projects_limit?: number | null
          members_limit?: number | null
          clients_limit?: number | null
          storage_limit_bytes?: number | null
          stripe_product_id?: string | null
          stripe_price_id?: string | null
          is_active?: boolean
          created_at?: string
        }
        Update: {
          id?: string
          name?: string
          projects_limit?: number | null
          members_limit?: number | null
          clients_limit?: number | null
          storage_limit_bytes?: number | null
          stripe_product_id?: string | null
          stripe_price_id?: string | null
          is_active?: boolean
          created_at?: string
        }
      }
      org_billing: {
        Row: {
          org_id: string
          plan_id: string
          status: BillingStatus
          stripe_customer_id: string | null
          stripe_subscription_id: string | null
          current_period_end: string | null
          cancel_at_period_end: boolean
          created_at: string
          updated_at: string
        }
        Insert: {
          org_id: string
          plan_id: string
          status?: BillingStatus
          stripe_customer_id?: string | null
          stripe_subscription_id?: string | null
          current_period_end?: string | null
          cancel_at_period_end?: boolean
          created_at?: string
          updated_at?: string
        }
        Update: {
          org_id?: string
          plan_id?: string
          status?: BillingStatus
          stripe_customer_id?: string | null
          stripe_subscription_id?: string | null
          current_period_end?: string | null
          cancel_at_period_end?: boolean
          created_at?: string
          updated_at?: string
        }
      }
      tasks: {
        Row: {
          id: string
          org_id: string
          space_id: string
          milestone_id: string | null
          parent_task_id: string | null
          title: string
          description: string | null
          status: TaskStatus
          priority: number | null
          assignee_id: string | null
          // 招待中の担当者（invites.id）。あとから足した列なので、既存のテスト用データや
          // 一部の select が持たなくても壊れないよう任意にしている（DB では NULL 可の実在列）
          assignee_invite_id?: string | null
          start_date: string | null
          due_date: string | null
          ball: BallSide
          origin: BallSide
          type: TaskType
          spec_path: string | null
          wiki_page_id: string | null
          decision_state: DecisionState | null
          client_scope: ClientScope
          estimated_cost: number | null
          estimate_status: EstimateStatus
          completed_at: string | null
          is_sample: boolean
          // 期限(due_date)の正本。NULL=TaskApp正本(編集可)／値=期限を管理する外部import接続のid(編集不可)。
          // 強制はDBトリガー trg_guard_external_due(AI秘書 Stage5 PR-0)。
          due_authority_connection_id: string | null
          // サービス全体の通し番号(TP-42等の表示に使う)。tasks_short_id_seq のトリガーで自動採番
          // される実在列(bigint・スキーマ上はnull許容で、トリガーが挿入時に値を埋める)。
          // 楽観的更新でDB反映前のタスクは値を持たないため、この型でも null を許容する。
          short_id: number | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          milestone_id?: string | null
          parent_task_id?: string | null
          title: string
          description?: string | null
          status?: TaskStatus
          priority?: number | null
          assignee_id?: string | null
          assignee_invite_id?: string | null
          start_date?: string | null
          due_date?: string | null
          ball?: BallSide
          origin?: BallSide
          type?: TaskType
          spec_path?: string | null
          wiki_page_id?: string | null
          decision_state?: DecisionState | null
          client_scope?: ClientScope
          estimated_cost?: number | null
          estimate_status?: EstimateStatus
          completed_at?: string | null
          is_sample?: boolean
          due_authority_connection_id?: string | null
          short_id?: number | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          milestone_id?: string | null
          parent_task_id?: string | null
          title?: string
          description?: string | null
          status?: TaskStatus
          priority?: number | null
          assignee_id?: string | null
          assignee_invite_id?: string | null
          start_date?: string | null
          due_date?: string | null
          ball?: BallSide
          origin?: BallSide
          type?: TaskType
          spec_path?: string | null
          wiki_page_id?: string | null
          decision_state?: DecisionState | null
          client_scope?: ClientScope
          estimated_cost?: number | null
          estimate_status?: EstimateStatus
          completed_at?: string | null
          is_sample?: boolean
          due_authority_connection_id?: string | null
          short_id?: number | null
          created_at?: string
          updated_at?: string
        }
      }
      task_owners: {
        Row: {
          id: string
          org_id: string
          space_id: string
          task_id: string
          side: BallSide
          user_id: string
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          task_id: string
          side: BallSide
          user_id: string
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          task_id?: string
          side?: BallSide
          user_id?: string
          created_at?: string
        }
      }
      task_internal_metrics: {
        Row: {
          task_id: string
          org_id: string
          space_id: string
          actual_hours: number | null
          created_at: string
          updated_at: string
        }
        Insert: {
          task_id: string
          org_id?: string
          space_id?: string
          actual_hours?: number | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          task_id?: string
          org_id?: string
          space_id?: string
          actual_hours?: number | null
          created_at?: string
          updated_at?: string
        }
      }
      task_pricing: {
        Row: {
          id: string
          org_id: string
          space_id: string
          task_id: string
          cost_hours: number | null
          cost_unit_price: number | null
          cost_total: number | null
          sell_mode: 'margin' | 'fixed'
          margin_rate: number | null
          sell_total: number | null
          vendor_submitted_at: string | null
          agency_approved_at: string | null
          client_approved_at: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          task_id: string
          cost_hours?: number | null
          cost_unit_price?: number | null
          sell_mode?: 'margin' | 'fixed'
          margin_rate?: number | null
          sell_total?: number | null
          vendor_submitted_at?: string | null
          agency_approved_at?: string | null
          client_approved_at?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          task_id?: string
          cost_hours?: number | null
          cost_unit_price?: number | null
          sell_mode?: 'margin' | 'fixed'
          margin_rate?: number | null
          sell_total?: number | null
          vendor_submitted_at?: string | null
          agency_approved_at?: string | null
          client_approved_at?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      task_events: {
        Row: {
          id: string
          org_id: string
          space_id: string
          task_id: string
          actor_id: string
          meeting_id: string | null
          action: string
          payload: Json
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          task_id: string
          actor_id: string
          meeting_id?: string | null
          action: string
          payload?: Json
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          task_id?: string
          actor_id?: string
          meeting_id?: string | null
          action?: string
          payload?: Json
          created_at?: string
        }
      }
      task_comments: {
        Row: {
          id: string
          org_id: string
          space_id: string
          task_id: string
          actor_id: string
          body: string
          visibility: 'client' | 'internal' | 'vendor' | 'agency_only'
          reply_to_id: string | null
          /** @で名指しした人の user_id（最大20人）。既定は空配列 */
          mention_user_ids: string[]
          created_at: string
          updated_at: string
          deleted_at: string | null
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          task_id: string
          actor_id: string
          body: string
          visibility?: 'client' | 'internal' | 'vendor' | 'agency_only'
          reply_to_id?: string | null
          mention_user_ids?: string[]
          created_at?: string
          updated_at?: string
          deleted_at?: string | null
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          task_id?: string
          actor_id?: string
          body?: string
          visibility?: 'client' | 'internal' | 'vendor' | 'agency_only'
          reply_to_id?: string | null
          mention_user_ids?: string[]
          created_at?: string
          updated_at?: string
          deleted_at?: string | null
        }
      }
      meetings: {
        Row: {
          id: string
          org_id: string
          space_id: string
          title: string
          held_at: string | null
          // notes はどの画面でも読まないため、一覧・詳細の select では省いている
          // （notes を含む select だけが notes を返す）。
          notes?: string | null
          status: MeetingStatus
          started_at: string | null
          ended_at: string | null
          minutes_md: string | null
          summary_subject: string | null
          summary_body: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          title: string
          held_at?: string | null
          notes?: string | null
          status?: MeetingStatus
          started_at?: string | null
          ended_at?: string | null
          minutes_md?: string | null
          summary_subject?: string | null
          summary_body?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          title?: string
          held_at?: string | null
          notes?: string | null
          status?: MeetingStatus
          started_at?: string | null
          ended_at?: string | null
          minutes_md?: string | null
          summary_subject?: string | null
          summary_body?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      meeting_participants: {
        Row: {
          id: string
          org_id: string
          space_id: string
          meeting_id: string
          user_id: string
          side: BallSide
          created_by: string | null
          created_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          meeting_id: string
          user_id: string
          side: BallSide
          created_by?: string | null
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          meeting_id?: string
          user_id?: string
          side?: BallSide
          created_by?: string | null
          created_at?: string
        }
      }
      reviews: {
        Row: {
          id: string
          org_id: string
          space_id: string
          task_id: string
          status: ReviewStatus
          created_by: string
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          task_id: string
          status?: ReviewStatus
          created_by: string
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          task_id?: string
          status?: ReviewStatus
          created_by?: string
          created_at?: string
          updated_at?: string
        }
      }
      review_approvals: {
        Row: {
          id: string
          org_id: string
          review_id: string
          reviewer_id: string
          state: ApprovalState
          blocked_reason: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          review_id: string
          reviewer_id: string
          state?: ApprovalState
          blocked_reason?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          review_id?: string
          reviewer_id?: string
          state?: ApprovalState
          blocked_reason?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      notifications: {
        Row: {
          id: string
          org_id: string
          space_id: string
          to_user_id: string
          channel: NotificationChannel
          type: string
          dedupe_key: string
          payload: Json
          created_at: string
          read_at: string | null
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          to_user_id: string
          channel: NotificationChannel
          type: string
          dedupe_key: string
          payload?: Json
          created_at?: string
          read_at?: string | null
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          to_user_id?: string
          channel?: NotificationChannel
          type?: string
          dedupe_key?: string
          payload?: Json
          created_at?: string
          read_at?: string | null
        }
      }
      announcements: {
        Row: {
          id: string
          org_id: string | null
          title: string
          body: string
          category: 'info' | 'feature' | 'maintenance' | 'important'
          published: boolean
          created_by: string | null
          created_at: string
        }
        Insert: {
          id?: string
          org_id?: string | null
          title: string
          body?: string
          category?: 'info' | 'feature' | 'maintenance' | 'important'
          published?: boolean
          created_by?: string | null
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string | null
          title?: string
          body?: string
          category?: 'info' | 'feature' | 'maintenance' | 'important'
          published?: boolean
          created_by?: string | null
          created_at?: string
        }
      }
      announcement_reads: {
        Row: {
          announcement_id: string
          user_id: string
          read_at: string
        }
        Insert: {
          announcement_id: string
          user_id: string
          read_at?: string
        }
        Update: {
          announcement_id?: string
          user_id?: string
          read_at?: string
        }
      }
      api_keys: {
        Row: {
          id: string
          org_id: string
          space_id: string
          name: string
          key_hash: string
          key_prefix: string
          created_by: string
          last_used_at: string | null
          expires_at: string | null
          is_active: boolean
          created_at: string
          crm_enabled: boolean
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          name: string
          key_hash: string
          key_prefix: string
          created_by: string
          last_used_at?: string | null
          expires_at?: string | null
          is_active?: boolean
          created_at?: string
          crm_enabled?: boolean
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          name?: string
          key_hash?: string
          key_prefix?: string
          created_by?: string
          last_used_at?: string | null
          expires_at?: string | null
          is_active?: boolean
          created_at?: string
          crm_enabled?: boolean
        }
      }
      milestones: {
        Row: {
          id: string
          org_id: string
          space_id: string
          name: string
          start_date: string | null
          due_date: string | null
          order_key: number
          completed_at: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          name: string
          start_date?: string | null
          due_date?: string | null
          order_key?: number
          completed_at?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          name?: string
          start_date?: string | null
          due_date?: string | null
          order_key?: number
          completed_at?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      wiki_pages: {
        Row: {
          id: string
          org_id: string
          space_id: string
          title: string
          body: string
          tags: string[]
          parent_page_id: string | null
          milestone_id: string | null
          pinned_at: string | null
          sort_order: number | null
          is_folder: boolean
          created_by: string
          updated_by: string
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          title: string
          body?: string
          tags?: string[]
          parent_page_id?: string | null
          milestone_id?: string | null
          pinned_at?: string | null
          sort_order?: number | null
          is_folder?: boolean
          created_by: string
          updated_by: string
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          title?: string
          body?: string
          tags?: string[]
          parent_page_id?: string | null
          milestone_id?: string | null
          pinned_at?: string | null
          sort_order?: number | null
          is_folder?: boolean
          created_by?: string
          updated_by?: string
          created_at?: string
          updated_at?: string
        }
      }
      wiki_page_versions: {
        Row: {
          id: string
          org_id: string
          page_id: string
          title: string
          body: string
          created_by: string
          created_at: string
          /** autosave=自動保存の控え / decided・implemented=タスクを確定したときの控え */
          kind: WikiVersionKind
          /** kind が autosave でないとき、その確定を行ったタスク */
          task_id: string | null
        }
        // kind / task_id は画面から入れられない（列ごとの権限で SECURITY DEFINER の
        // RPC だけに許している）。偽の「確定時点の控え」を作らせないため
        Insert: {
          id?: string
          org_id: string
          page_id: string
          title: string
          body: string
          created_by: string
          created_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          page_id?: string
          title?: string
          body?: string
          created_by?: string
          created_at?: string
        }
      }
      wiki_page_publications: {
        Row: {
          id: string
          org_id: string
          milestone_id: string
          source_page_id: string
          published_title: string
          published_body: string
          published_by: string
          published_at: string
        }
        Insert: {
          id?: string
          org_id: string
          milestone_id: string
          source_page_id: string
          published_title: string
          published_body: string
          published_by: string
          published_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          milestone_id?: string
          source_page_id?: string
          published_title?: string
          published_body?: string
          published_by?: string
          published_at?: string
        }
      }
      scheduling_proposals: {
        Row: {
          id: string
          org_id: string
          space_id: string
          title: string
          description: string | null
          duration_minutes: number
          status: ProposalStatus
          version: number
          confirmed_slot_id: string | null
          confirmed_meeting_id: string | null
          confirmed_at: string | null
          confirmed_by: string | null
          video_provider: VideoProvider | null
          meeting_url: string | null
          external_meeting_id: string | null
          expires_at: string | null
          created_by: string
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          org_id: string
          space_id: string
          title: string
          description?: string | null
          duration_minutes?: number
          status?: ProposalStatus
          version?: number
          confirmed_slot_id?: string | null
          confirmed_meeting_id?: string | null
          confirmed_at?: string | null
          confirmed_by?: string | null
          video_provider?: VideoProvider | null
          meeting_url?: string | null
          external_meeting_id?: string | null
          expires_at?: string | null
          created_by: string
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          org_id?: string
          space_id?: string
          title?: string
          description?: string | null
          duration_minutes?: number
          status?: ProposalStatus
          version?: number
          confirmed_slot_id?: string | null
          confirmed_meeting_id?: string | null
          confirmed_at?: string | null
          confirmed_by?: string | null
          video_provider?: VideoProvider | null
          meeting_url?: string | null
          external_meeting_id?: string | null
          expires_at?: string | null
          created_by?: string
          created_at?: string
          updated_at?: string
        }
      }
      proposal_slots: {
        Row: {
          id: string
          proposal_id: string
          start_at: string
          end_at: string
          slot_order: number
          created_at: string
        }
        Insert: {
          id?: string
          proposal_id: string
          start_at: string
          end_at: string
          slot_order?: number
          created_at?: string
        }
        Update: {
          id?: string
          proposal_id?: string
          start_at?: string
          end_at?: string
          slot_order?: number
          created_at?: string
        }
      }
      proposal_respondents: {
        Row: {
          id: string
          proposal_id: string
          user_id: string
          side: RespondentSide
          is_required: boolean
          created_at: string
        }
        Insert: {
          id?: string
          proposal_id: string
          user_id: string
          side: RespondentSide
          is_required?: boolean
          created_at?: string
        }
        Update: {
          id?: string
          proposal_id?: string
          user_id?: string
          side?: RespondentSide
          is_required?: boolean
          created_at?: string
        }
      }
      slot_responses: {
        Row: {
          id: string
          slot_id: string
          respondent_id: string
          response: SlotResponseType
          responded_at: string
        }
        Insert: {
          id?: string
          slot_id: string
          respondent_id: string
          response: SlotResponseType
          responded_at?: string
        }
        Update: {
          id?: string
          slot_id?: string
          respondent_id?: string
          response?: SlotResponseType
          responded_at?: string
        }
      }
      // ⚠ integration_connections はこの Database 型に長らく未登録だった(admin clientが
      // createSupabaseClient<Database>ではなく無型で使われてきたため)。AI秘書 Stage5 PR-0で
      // last_import_success_at の型を足す必要が出たため、現行スキーマに合わせて最小限を追加する
      // (実運用のフル列挙ではなく、TaskApp側から参照実績/参照予定のある列のみ)。
      integration_connections: {
        Row: {
          id: string
          provider: string
          owner_type: string
          owner_id: string
          org_id: string
          status: string
          import_enabled: boolean
          import_config: Json
          poll_cursor: string | null
          // 鮮度証明: この接続の import が全ページ取得成功後にのみ前進する(部分失敗では前進しない)。
          // AI秘書 Stage5 PR-0(§4.3/§6)。
          last_import_success_at: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          provider: string
          owner_type: string
          owner_id: string
          org_id: string
          status?: string
          import_enabled?: boolean
          import_config?: Json
          poll_cursor?: string | null
          last_import_success_at?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          provider?: string
          owner_type?: string
          owner_id?: string
          org_id?: string
          status?: string
          import_enabled?: boolean
          import_config?: Json
          poll_cursor?: string | null
          last_import_success_at?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      // AI秘書 Stage5 期限リマインド(PR-0でスキーマのみ導入。planner/sender は PR-1・型はここで先取り)。
      task_due_reminder_occurrences: {
        Row: {
          id: string
          task_id: string
          kind: DueReminderKind
          offset_minutes: number
          due_snapshot: string
          scheduled_at: string
          status: DueReminderOccurrenceStatus
          leased_until: string | null
          attempt: number
          send_count: number
          sent_at: string | null
          suppress_reason: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          task_id: string
          kind: DueReminderKind
          offset_minutes: number
          due_snapshot: string
          scheduled_at: string
          status?: DueReminderOccurrenceStatus
          leased_until?: string | null
          attempt?: number
          send_count?: number
          sent_at?: string | null
          suppress_reason?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          task_id?: string
          kind?: DueReminderKind
          offset_minutes?: number
          due_snapshot?: string
          scheduled_at?: string
          status?: DueReminderOccurrenceStatus
          leased_until?: string | null
          attempt?: number
          send_count?: number
          sent_at?: string | null
          suppress_reason?: string | null
          created_at?: string
          updated_at?: string
        }
      }
      crm_space_access: {
        Row: {
          space_id: string
          org_id: string
          user_id: string
          can_write: boolean
          granted_by: string | null
          granted_at: string
        }
        // クライアントが書ける列は (space_id, org_id, user_id, can_write) の insert と can_write の update だけ
        // （granted_by / granted_at は DB が入れる）
        Insert: {
          space_id: string
          org_id: string
          user_id: string
          can_write?: boolean
        }
        Update: {
          can_write?: boolean
        }
      }
      crm_accounts: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          name: string
          name_kana: string | null
          type: string | null
          industry: string | null
          rating: string | null
          phone: string | null
          /** phone から DB が作る数字だけの列（書けない） */
          phone_digits: string | null
          website: string | null
          account_number: string | null
          account_source: string | null
          /** 法人番号（13桁の数字） */
          corporate_number: string | null
          annual_revenue: number | null
          number_of_employees: number | null
          parent_id: string | null
          billing_postal_code: string | null
          billing_state: string | null
          billing_city: string | null
          billing_street: string | null
          billing_country: string | null
          description: string
          owner_id: string | null
          archived_at: string | null
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at / phone_digits（DB が入れる）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          name: string
          name_kana?: string | null
          type?: string | null
          industry?: string | null
          rating?: string | null
          phone?: string | null
          website?: string | null
          account_number?: string | null
          account_source?: string | null
          corporate_number?: string | null
          annual_revenue?: number | null
          number_of_employees?: number | null
          parent_id?: string | null
          billing_postal_code?: string | null
          billing_state?: string | null
          billing_city?: string | null
          billing_street?: string | null
          billing_country?: string | null
          description?: string
          owner_id?: string | null
          archived_at?: string | null
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          name?: string
          name_kana?: string | null
          type?: string | null
          industry?: string | null
          rating?: string | null
          phone?: string | null
          website?: string | null
          account_number?: string | null
          account_source?: string | null
          corporate_number?: string | null
          annual_revenue?: number | null
          number_of_employees?: number | null
          parent_id?: string | null
          billing_postal_code?: string | null
          billing_state?: string | null
          billing_city?: string | null
          billing_street?: string | null
          billing_country?: string | null
          description?: string
          owner_id?: string | null
          archived_at?: string | null
        }
      }
      crm_contacts: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 取引先（同じ space の crm_accounts の id）。SF どおり空も可 */
          account_id: string | null
          last_name: string
          first_name: string | null
          /** last_name と first_name から DB が作る表示名（書けない） */
          name: string
          last_name_kana: string | null
          first_name_kana: string | null
          title: string | null
          department: string | null
          email: string | null
          phone: string | null
          mobile_phone: string | null
          /** phone と mobile_phone から DB が作る数字だけの列（書けない） */
          phone_digits: string | null
          lead_source: string | null
          description: string
          owner_id: string | null
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at / name / phone_digits（DB が入れる）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          account_id?: string | null
          last_name: string
          first_name?: string | null
          last_name_kana?: string | null
          first_name_kana?: string | null
          title?: string | null
          department?: string | null
          email?: string | null
          phone?: string | null
          mobile_phone?: string | null
          lead_source?: string | null
          description?: string
          owner_id?: string | null
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          account_id?: string | null
          last_name?: string
          first_name?: string | null
          last_name_kana?: string | null
          first_name_kana?: string | null
          title?: string | null
          department?: string | null
          email?: string | null
          phone?: string | null
          mobile_phone?: string | null
          lead_source?: string | null
          description?: string
          owner_id?: string | null
        }
      }
      crm_lead_statuses: {
        Row: {
          id: string
          space_id: string
          org_id: string
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** リードの status が指す値（日本語。判定には使わず、下の属性で判定する） */
          api_name: string
          /** 表示名。画面には必ずこちらを出す */
          label: string
          sort_order: number
          /** 新規のリードの既定の状況（space に 1 つ） */
          is_default: boolean
          /** 取引開始済み（変換の関数がこの状況を入れる） */
          is_converted: boolean
        }
        // クライアントは読むだけ。設定の変更は rpc_crm_*_create / update / delete / reorder から（設定画面）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          api_name: string
          label: string
          sort_order: number
          is_default?: boolean
          is_converted?: boolean
        }
        Update: {
          api_name?: string
          label?: string
          sort_order?: number
          is_default?: boolean
          is_converted?: boolean
        }
      }
      crm_leads: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          last_name: string
          first_name: string | null
          /** last_name と first_name から DB が作る表示名（書けない） */
          name: string
          last_name_kana: string | null
          first_name_kana: string | null
          company: string
          company_kana: string | null
          title: string | null
          email: string | null
          phone: string | null
          mobile_phone: string | null
          /** phone と mobile_phone から DB が作る数字だけの列（書けない） */
          phone_digits: string | null
          website: string | null
          /** リード状況（crm_lead_statuses の api_name）。渡さなければ DB が既定を入れる */
          status: string
          lead_source: string | null
          industry: string | null
          rating: string | null
          annual_revenue: number | null
          number_of_employees: number | null
          postal_code: string | null
          state: string | null
          city: string | null
          street: string | null
          country: string | null
          description: string
          owner_id: string | null
          /** 取引開始済み。変換の関数だけが書く（画面からは更新できない） */
          is_converted: boolean
          converted_date: string | null
          converted_account_id: string | null
          converted_contact_id: string | null
          converted_opportunity_id: string | null
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at / name / phone_digits / is_converted / converted_*（DB が入れる）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          last_name: string
          first_name?: string | null
          last_name_kana?: string | null
          first_name_kana?: string | null
          company: string
          company_kana?: string | null
          title?: string | null
          email?: string | null
          phone?: string | null
          mobile_phone?: string | null
          website?: string | null
          status?: string
          lead_source?: string | null
          industry?: string | null
          rating?: string | null
          annual_revenue?: number | null
          number_of_employees?: number | null
          postal_code?: string | null
          state?: string | null
          city?: string | null
          street?: string | null
          country?: string | null
          description?: string
          owner_id?: string | null
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          last_name?: string
          first_name?: string | null
          last_name_kana?: string | null
          first_name_kana?: string | null
          company?: string
          company_kana?: string | null
          title?: string | null
          email?: string | null
          phone?: string | null
          mobile_phone?: string | null
          website?: string | null
          status?: string
          lead_source?: string | null
          industry?: string | null
          rating?: string | null
          annual_revenue?: number | null
          number_of_employees?: number | null
          postal_code?: string | null
          state?: string | null
          city?: string | null
          street?: string | null
          country?: string | null
          description?: string
          owner_id?: string | null
        }
      }
      crm_opportunity_stages: {
        Row: {
          id: string
          space_id: string
          org_id: string
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 商談の stage_name が指す値（日本語。判定には使わず、下の属性で判定する） */
          api_name: string
          /** 表示名。画面には必ずこちらを出す */
          label: string
          sort_order: number
          is_active: boolean
          is_closed: boolean
          is_won: boolean
          /** 受注後の手続き中（未完了のまま売上は立っている） */
          is_post_win: boolean
          /** 新規の商談の既定のフェーズ（space に 1 つ） */
          is_default: boolean
          default_probability: number
          forecast_category: string
        }
        // クライアントは読むだけ。設定の変更は rpc_crm_*_create / update / delete / reorder から（設定画面）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          api_name: string
          label: string
          sort_order: number
          is_active?: boolean
          is_closed?: boolean
          is_won?: boolean
          is_post_win?: boolean
          is_default?: boolean
          default_probability: number
          forecast_category?: string
        }
        Update: {
          api_name?: string
          label?: string
          sort_order?: number
          is_active?: boolean
          is_closed?: boolean
          is_won?: boolean
          is_post_win?: boolean
          is_default?: boolean
          default_probability?: number
          forecast_category?: string
        }
      }
      crm_opportunities: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 取引先（同じ space の crm_accounts の id）。商談のある取引先は消せない */
          account_id: string | null
          name: string
          /** フェーズ（crm_opportunity_stages の api_name） */
          stage_name: string
          amount: number | null
          /** 完了予定日（YYYY-MM-DD） */
          close_date: string
          probability: number | null
          forecast_category: string | null
          /** フェーズから DB のトリガーが写す（書けない） */
          is_closed: boolean
          /** 同上 */
          is_won: boolean
          type: string | null
          lead_source: string | null
          next_step: string | null
          description: string
          owner_id: string | null
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at / is_closed / is_won（DB が入れる）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          account_id?: string | null
          name: string
          stage_name?: string
          amount?: number | null
          close_date?: string
          probability?: number | null
          forecast_category?: string | null
          type?: string | null
          lead_source?: string | null
          next_step?: string | null
          description?: string
          owner_id?: string | null
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          account_id?: string | null
          name?: string
          stage_name?: string
          amount?: number | null
          close_date?: string
          probability?: number | null
          forecast_category?: string | null
          type?: string | null
          lead_source?: string | null
          next_step?: string | null
          description?: string
          owner_id?: string | null
        }
      }
      crm_opportunity_contact_roles: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 商談（同じ space の crm_opportunities の id）。必須 */
          opportunity_id: string
          /** 責任者（同じ space の crm_contacts の id）。必須。同じ商談に同じ責任者は 1 回だけ */
          contact_id: string
          /** SF の API 値（Decision Maker など）。DB は値を縛らない（SF の取り込みで別の値が来うる） */
          role: string | null
          /** 主。1 つの商談に 1 件まで。付け替えは「今の主を false → 新しい行を true」の順 */
          is_primary: boolean
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at（DB が入れる）。
        // opportunity_id・contact_id は作るときだけ（付け替えは外して付け直す）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          opportunity_id: string
          contact_id: string
          role?: string | null
          is_primary?: boolean
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          role?: string | null
          is_primary?: boolean
        }
      }
      crm_account_projects: {
        Row: {
          id: string
          /** 営業の space（取引先のある space） */
          space_id: string
          org_id: string
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 取引先（同じ space の crm_accounts の id）。取引先を消すと、この行も消える */
          account_id: string
          /** 結ぶ納品プロジェクトの space（同じ組織の別の space。営業の space 自身は不可）。結ぶ人が社内メンバーであること */
          project_space_id: string
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at（DB が入れる）。
        // 結び直しは外して付け直す（update の権限は付けていない）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          account_id: string
          project_space_id: string
        }
        Update: Record<string, never>
      }
      crm_task_statuses: {
        Row: {
          id: string
          space_id: string
          org_id: string
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** ToDo の status が指す値（日本語。判定には使わず、下の属性で判定する） */
          api_name: string
          /** 表示名。画面には必ずこちらを出す */
          label: string
          sort_order: number
          /** 状況を渡さない ToDo の既定（space に 1 つ） */
          is_default: boolean
          /** 完了（ToDo の is_closed に写る） */
          is_closed: boolean
        }
        // クライアントは読むだけ。設定の変更は rpc_crm_*_create / update / delete / reorder から（設定画面）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          api_name: string
          label: string
          sort_order: number
          is_default?: boolean
          is_closed?: boolean
        }
        Update: {
          api_name?: string
          label?: string
          sort_order?: number
          is_default?: boolean
          is_closed?: boolean
        }
      }
      crm_custom_field_defs: {
        Row: {
          id: string
          space_id: string
          org_id: string
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 付ける種類（Account / Contact / Opportunity / Lead / Task） */
          sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          /** custom_fields のキー（英数字と _ で最後が __c） */
          api_name: string
          /** 表示名。画面には必ずこちらを出す */
          label: string
          data_type:
            | 'text'
            | 'textarea'
            | 'number'
            | 'currency'
            | 'percent'
            | 'date'
            | 'datetime'
            | 'checkbox'
            | 'picklist'
            | 'email'
            | 'phone'
            | 'url'
          /** 選択リストの選択肢（ほかの型は空の配列） */
          picklist_values: string[]
          sort_order: number
        }
        // クライアントは読むだけ。書くのは rpc_crm_custom_field_def_create / update / delete
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          api_name: string
          label: string
          data_type: string
          picklist_values?: string[]
          sort_order?: number
        }
        Update: {
          label?: string
          picklist_values?: string[]
          sort_order?: number
        }
      }
      /** 一覧の保存する見方（本人だけ。filters は URL のクエリのキー → 値） */
      crm_saved_views: {
        Row: {
          id: string
          space_id: string
          org_id: string
          user_id: string
          updated_by: string | null
          created_at: string
          updated_at: string
          sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          /** 前後の空白なし・1〜40 文字。同じ人・space・種類で大文字小文字を問わず重ねない */
          name: string
          filters: Record<string, string>
        }
        // user_id は DB が auth.uid() を入れる（書けない）
        Insert: {
          space_id: string
          org_id: string
          sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          name: string
          filters?: Record<string, string>
        }
        Update: {
          name?: string
          filters?: Record<string, string>
        }
      }
      crm_activities: {
        Row: {
          id: string
          space_id: string
          org_id: string
          sf_id: string | null
          custom_fields: Json
          created_by: string | null
          updated_by: string | null
          created_at: string
          updated_at: string
          /** 'Task'（ToDo）か 'Event'（行動。画面は PR8） */
          sobject: 'Task' | 'Event'
          subject: string
          description: string
          owner_id: string | null
          /** 関連先（誰）: 責任者かリードのどちらか 1 つ。リードは PR5 から */
          who_contact_id: string | null
          who_lead_id: string | null
          /** 関連先（何）: 取引先か商談のどちらか 1 つ */
          what_account_id: string | null
          what_opportunity_id: string | null
          /** 関連先から DB のトリガーが決める取引先（書けない。取引先の履歴を引くため） */
          account_id: string | null
          // Task
          /** 期日（YYYY-MM-DD） */
          activity_date: string | null
          /** 状況（crm_task_statuses の api_name）。Task は必須 */
          status: string | null
          priority: string | null
          task_subtype: string | null
          call_type: string | null
          /** 状況から DB のトリガーが写す（書けない） */
          is_closed: boolean
          /** 完了にした時刻。DB のトリガーが入れる（書けない） */
          completed_at: string | null
          is_reminder_set: boolean
          reminder_at: string | null
          // Event
          start_at: string | null
          end_at: string | null
          is_all_day: boolean
          location: string | null
        }
        // クライアントが書けない列: created_by / updated_by / created_at / updated_at / account_id / is_closed / completed_at（who_lead_id は PR5 で insert を開けた）
        Insert: {
          id?: string
          space_id: string
          org_id: string
          sf_id?: string | null
          custom_fields?: Json
          sobject: 'Task' | 'Event'
          subject: string
          description?: string
          owner_id?: string | null
          who_contact_id?: string | null
          who_lead_id?: string | null
          what_account_id?: string | null
          what_opportunity_id?: string | null
          activity_date?: string | null
          status?: string | null
          priority?: string | null
          task_subtype?: string | null
          call_type?: string | null
          is_reminder_set?: boolean
          reminder_at?: string | null
          start_at?: string | null
          end_at?: string | null
          is_all_day?: boolean
          location?: string | null
        }
        Update: {
          sf_id?: string | null
          custom_fields?: Json
          sobject?: 'Task' | 'Event'
          subject?: string
          description?: string
          owner_id?: string | null
          who_contact_id?: string | null
          what_account_id?: string | null
          what_opportunity_id?: string | null
          activity_date?: string | null
          status?: string | null
          priority?: string | null
          task_subtype?: string | null
          call_type?: string | null
          is_reminder_set?: boolean
          reminder_at?: string | null
          start_at?: string | null
          end_at?: string | null
          is_all_day?: boolean
          location?: string | null
        }
      }
    }
    Functions: {
      rpc_pass_ball: {
        Args: {
          task_id: string
          ball: BallSide
          client_owner_ids: string[]
          internal_owner_ids: string[]
          reason?: string
          meeting_id?: string
        }
        Returns: { ok: boolean }
      }
      rpc_decide_considering: {
        Args: {
          task_id: string
          decision_text: string
          on_behalf_of: BallSide
          evidence: EvidenceType
          client_confirmed_by?: string
          meeting_id?: string
        }
        Returns: { ok: boolean }
      }
      rpc_set_spec_state: {
        Args: {
          task_id: string
          decision_state: DecisionState
          meeting_id?: string
          note?: string
        }
        Returns: { ok: boolean }
      }
      rpc_api_key_set_crm_enabled: {
        Args: {
          p_key: string
          p_enabled: boolean
        }
        Returns: undefined
      }
      crm_authorize: {
        Args: {
          p_key_id: string
          p_user_id: string
          p_space_id: string
          p_action: string
        }
        Returns: { allowed: boolean; reason: string; can_write: boolean }
      }
      rpc_crm_enable_space: {
        Args: {
          p_space: string
        }
        Returns: undefined
      }
      rpc_crm_search: {
        Args: {
          p_space: string
          p_q: string
        }
        Returns: Array<{
          kind: 'account' | 'contact' | 'lead' | 'opportunity'
          id: string
          title: string
          subtitle: string
          extra: string
        }>
      }
      rpc_crm_stage_create: {
        Args: {
          p_space: string
          p_api_name: string
          p_label?: string | null
          p_default_probability?: number | null
          p_is_closed?: boolean | null
          p_is_won?: boolean | null
          p_is_post_win?: boolean | null
          p_forecast_category?: string | null
          p_is_default?: boolean | null
          p_is_active?: boolean | null
        }
        /** フェーズを足す（付けられる人・二要素認証済み）。並びは最後。名前の重複は 23505、不変条件に反する変更は 22023（message は picklist: で始まる） */
        Returns: Tables['crm_opportunity_stages']['Row']
      }
      rpc_crm_stage_update: {
        Args: {
          p_id: string
          p_api_name?: string | null
          p_label?: string | null
          p_is_active?: boolean | null
          p_is_closed?: boolean | null
          p_is_won?: boolean | null
          p_is_post_win?: boolean | null
          p_is_default?: boolean | null
          p_default_probability?: number | null
          p_forecast_category?: string | null
        }
        /** null は「変えない」。名前を変えると、使っている商談の stage_name も外部キーの cascade で追従する（確度・売上予測分類は上書きしない） */
        Returns: Tables['crm_opportunity_stages']['Row']
      }
      rpc_crm_stage_delete: {
        Args: {
          p_id: string
        }
        /** 使われていないフェーズだけ消せる。使われていたら 22023（無効にするよう案内する） */
        Returns: undefined
      }
      rpc_crm_stage_reorder: {
        Args: {
          p_space: string
          p_ids: string[]
          /** 画面が見ていた並び。今の並びと違えば 40001 */
          p_prev_ids?: string[] | null
        }
        /** space のフェーズの id を全部、新しい順で渡す。1 回で並べ替える */
        Returns: Tables['crm_opportunity_stages']['Row'][]
      }
      rpc_crm_lead_status_create: {
        Args: {
          p_space: string
          p_api_name: string
          p_label?: string | null
          p_is_converted?: boolean | null
          p_is_default?: boolean | null
        }
        Returns: Tables['crm_lead_statuses']['Row']
      }
      rpc_crm_lead_status_update: {
        Args: {
          p_id: string
          p_api_name?: string | null
          p_label?: string | null
          p_is_default?: boolean | null
          p_is_converted?: boolean | null
        }
        Returns: Tables['crm_lead_statuses']['Row']
      }
      rpc_crm_lead_status_delete: {
        Args: {
          p_id: string
        }
        Returns: undefined
      }
      rpc_crm_lead_status_reorder: {
        Args: {
          p_space: string
          p_ids: string[]
          /** 画面が見ていた並び。今の並びと違えば 40001 */
          p_prev_ids?: string[] | null
        }
        Returns: Tables['crm_lead_statuses']['Row'][]
      }
      rpc_crm_task_status_create: {
        Args: {
          p_space: string
          p_api_name: string
          p_label?: string | null
          p_is_closed?: boolean | null
          p_is_default?: boolean | null
        }
        Returns: Tables['crm_task_statuses']['Row']
      }
      rpc_crm_task_status_update: {
        Args: {
          p_id: string
          p_api_name?: string | null
          p_label?: string | null
          p_is_default?: boolean | null
          p_is_closed?: boolean | null
        }
        Returns: Tables['crm_task_statuses']['Row']
      }
      rpc_crm_task_status_delete: {
        Args: {
          p_id: string
        }
        Returns: undefined
      }
      rpc_crm_task_status_reorder: {
        Args: {
          p_space: string
          p_ids: string[]
          /** 画面が見ていた並び。今の並びと違えば 40001 */
          p_prev_ids?: string[] | null
        }
        Returns: Tables['crm_task_statuses']['Row'][]
      }
      rpc_crm_custom_field_def_create: {
        Args: {
          p_space: string
          p_sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          p_api_name: string
          p_label: string
          p_data_type: string
          p_picklist_values?: string[] | null
        }
        Returns: Tables['crm_custom_field_defs']['Row']
      }
      rpc_crm_custom_field_def_update: {
        Args: {
          p_id: string
          p_label?: string | null
          p_picklist_values?: string[] | null
          p_sort_order?: number | null
        }
        Returns: Tables['crm_custom_field_defs']['Row']
      }
      rpc_crm_custom_field_def_delete: {
        Args: {
          p_id: string
        }
        Returns: undefined
      }
      crm_check_custom_fields: {
        Args: {
          p_space: string
          p_object: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          p_set?: Json | null
        }
        /** 定義の型・選択肢に合わない値があれば 22023（custom_field_invalid: 項目名: 理由）。合えば何も返さない */
        Returns: undefined
      }
      crm_update_record: {
        Args: {
          p_space: string
          p_object: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          p_id: string
          p_std?: Json | null
          p_set?: Json | null
          p_remove?: string[] | null
        }
        /** 標準の列（許可リストの列だけ）と独自の項目を 1 回で書く。更新後の行。行が無い・書けないときは null。独自の項目が外れたら 22023 で、列も書かない */
        Returns: Json | null
      }
      rpc_crm_custom_field_def_reorder: {
        Args: {
          p_space: string
          p_sobject: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          /** その種類の定義の id を、新しい順にすべて渡す（過不足があると 22023） */
          p_ids: string[]
        }
        /** 並べ替えたあとの、その種類の定義（sort_order 順） */
        Returns: Tables['crm_custom_field_defs']['Row'][]
      }
      crm_merge_custom_fields: {
        Args: {
          p_space: string
          p_object: 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'
          p_id: string
          p_set?: Json | null
          p_remove?: string[] | null
        }
        /** 更新後の行（その表の 1 行ぶん）。行が無い・書けない行（取引開始済みのリード）は null */
        Returns: Json | null
      }
      rpc_crm_lead_convert: {
        Args: {
          p_lead: string
          p_account_id?: string | null
          p_account_name?: string | null
          p_create_opportunity?: boolean
          p_opportunity_name?: string | null
          p_owner_id?: string | null
        }
        Returns: {
          account_id: string
          contact_id: string
          opportunity_id: string | null
          account_created: boolean
        }
      }
      rpc_review_open: {
        Args: {
          task_id: string
          reviewer_ids: string[]
          meeting_id?: string
        }
        Returns: { ok: boolean }
      }
      rpc_review_approve: {
        Args: {
          task_id: string
          meeting_id?: string
        }
        Returns: { ok: boolean }
      }
      rpc_review_block: {
        Args: {
          task_id: string
          blocked_reason: string
          meeting_id?: string
        }
        Returns: { ok: boolean }
      }
      rpc_meeting_start: {
        Args: {
          meeting_id: string
        }
        Returns: { ok: boolean }
      }
      rpc_meeting_end: {
        Args: {
          meeting_id: string
        }
        Returns: {
          ok: boolean
          summary_subject: string
          summary_body: string
          counts: {
            decided: number
            open: number
            ball_client: number
          }
        }
      }
      rpc_generate_meeting_minutes: {
        Args: {
          meeting_id: string
        }
        Returns: {
          email_subject: string
          email_body: string
          in_app_title: string
          in_app_body: string
          counts: {
            decided: number
            open: number
            ball_client: number
          }
          nearest_due: string | null
        }
      }
      rpc_confirm_proposal_slot: {
        Args: {
          p_proposal_id: string
          p_slot_id: string
        }
        Returns: {
          ok: boolean
          meeting_id?: string
          slot_start?: string
          slot_end?: string
          error?: string
          current_status?: string
          required?: number
          eligible?: number
        }
      }
    }
  }
}

// Utility types for easier access
export type Tables = Database['public']['Tables']
export type Profile = Tables['profiles']['Row']
export type Organization = Tables['organizations']['Row']
export type OrgMembership = Tables['org_memberships']['Row']
export type Space = Tables['spaces']['Row']
export type SpaceAgencySettings = Tables['space_agency_settings']['Row']
export type SpaceMembership = Tables['space_memberships']['Row']
export type Invite = Tables['invites']['Row']
export type Plan = Tables['plans']['Row']
export type OrgBilling = Tables['org_billing']['Row']
// 実績工数(actual_hours)は tasks の列ではなく社内専用の別表 task_internal_metrics にあり、読むときに埋め込みで
// 一緒に読んでこの形にまとめる（src/lib/supabase/queries.ts）
export type Task = Tables['tasks']['Row'] & { actual_hours: number | null }
export type TaskInsert = Tables['tasks']['Insert']
export type TaskUpdate = Tables['tasks']['Update']
export type TaskOwner = Tables['task_owners']['Row']
export type TaskInternalMetrics = Tables['task_internal_metrics']['Row']
export type TaskPricingRow = Tables['task_pricing']['Row']
export type TaskPricingInsert = Tables['task_pricing']['Insert']
export type TaskPricingUpdate = Tables['task_pricing']['Update']
export type TaskEvent = Tables['task_events']['Row']
export type TaskComment = Tables['task_comments']['Row']
export type TaskCommentInsert = Tables['task_comments']['Insert']
export type TaskCommentUpdate = Tables['task_comments']['Update']
export type Meeting = Tables['meetings']['Row']
export type MeetingParticipant = Tables['meeting_participants']['Row']
export type Review = Tables['reviews']['Row']
export type ReviewApproval = Tables['review_approvals']['Row']
export type Notification = Tables['notifications']['Row']
export type AnnouncementRow = Tables['announcements']['Row']
export type AnnouncementInsert = Tables['announcements']['Insert']
export type AnnouncementReadRow = Tables['announcement_reads']['Row']
export type ApiKey = Tables['api_keys']['Row']
export type Milestone = Tables['milestones']['Row']
export type MilestoneInsert = Tables['milestones']['Insert']
export type MilestoneUpdate = Tables['milestones']['Update']
export type WikiPage = Tables['wiki_pages']['Row']
export type WikiPageInsert = Tables['wiki_pages']['Insert']
export type WikiPageUpdate = Tables['wiki_pages']['Update']
export type WikiPageVersion = Tables['wiki_page_versions']['Row']
export type WikiPagePublication = Tables['wiki_page_publications']['Row']
export type SchedulingProposal = Tables['scheduling_proposals']['Row']
export type SchedulingProposalInsert = Tables['scheduling_proposals']['Insert']
export type SchedulingProposalUpdate = Tables['scheduling_proposals']['Update']
export type ProposalSlot = Tables['proposal_slots']['Row']
export type ProposalSlotInsert = Tables['proposal_slots']['Insert']
export type ProposalRespondent = Tables['proposal_respondents']['Row']
export type ProposalRespondentInsert = Tables['proposal_respondents']['Insert']
export type SlotResponse = Tables['slot_responses']['Row']
export type SlotResponseInsert = Tables['slot_responses']['Insert']
export type CrmSpaceAccess = Tables['crm_space_access']['Row']
export type CrmAccount = Tables['crm_accounts']['Row']
export type CrmAccountInsert = Tables['crm_accounts']['Insert']
export type CrmAccountUpdate = Tables['crm_accounts']['Update']
export type CrmContact = Tables['crm_contacts']['Row']
export type CrmContactInsert = Tables['crm_contacts']['Insert']
export type CrmContactUpdate = Tables['crm_contacts']['Update']
export type CrmLeadStatus = Tables['crm_lead_statuses']['Row']
export type CrmLead = Tables['crm_leads']['Row']
export type CrmLeadInsert = Tables['crm_leads']['Insert']
export type CrmLeadUpdate = Tables['crm_leads']['Update']
export type CrmOpportunityStage = Tables['crm_opportunity_stages']['Row']
export type CrmOpportunity = Tables['crm_opportunities']['Row']
export type CrmOpportunityInsert = Tables['crm_opportunities']['Insert']
export type CrmOpportunityUpdate = Tables['crm_opportunities']['Update']
export type CrmOpportunityContactRole = Tables['crm_opportunity_contact_roles']['Row']
export type CrmOpportunityContactRoleInsert = Tables['crm_opportunity_contact_roles']['Insert']
export type CrmOpportunityContactRoleUpdate = Tables['crm_opportunity_contact_roles']['Update']
export type CrmAccountProject = Tables['crm_account_projects']['Row']
export type CrmAccountProjectInsert = Tables['crm_account_projects']['Insert']
export type CrmTaskStatus = Tables['crm_task_statuses']['Row']
export type CrmCustomFieldDef = Tables['crm_custom_field_defs']['Row']
export type CrmSavedView = Tables['crm_saved_views']['Row']
export type CrmActivity = Tables['crm_activities']['Row']
export type CrmActivityInsert = Tables['crm_activities']['Insert']
export type CrmActivityUpdate = Tables['crm_activities']['Update']
export type SpaceGroup = Tables['space_groups']['Row']
export type SpaceGroupInsert = Tables['space_groups']['Insert']
export type SpaceGroupUpdate = Tables['space_groups']['Update']
export type IntegrationConnectionRow = Tables['integration_connections']['Row']
export type IntegrationConnectionUpdate = Tables['integration_connections']['Update']
export type TaskDueReminderOccurrence = Tables['task_due_reminder_occurrences']['Row']
export type TaskDueReminderOccurrenceInsert = Tables['task_due_reminder_occurrences']['Insert']
export type TaskDueReminderOccurrenceUpdate = Tables['task_due_reminder_occurrences']['Update']
