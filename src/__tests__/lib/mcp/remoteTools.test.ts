import { describe, it, expect } from 'vitest'
import { REMOTE_TOOLS, isRemoteTool, isRemoteToolAllowedFor, CRM_REMOTE_TOOLS, isCrmRemoteTool, isCrmRemoteToolAllowedFor } from '@/lib/mcp/remoteTools'

/**
 * リモートMCP（ChatGPT 等の外部チャットからの接続）に出すツールの許可リスト。
 *
 * ⚠ ここを緩めると、外部のチャットから消したり承認したりできるようになる。
 * 足すときは「外のAIに任せてよいか」を1件ずつ判断すること。
 */

/** 消えたら困る・外に出してはいけないツール（名前が変わったらここも直す） */
const MUST_NOT_EXPOSE = [
  // 破壊的: 消す操作は外部チャットからさせない
  'task_delete',
  'wiki_delete',
  'milestone_delete',
  // 一括: 取り消しが効かない量の変更
  'task_import',
  'client_invite_bulk_create',
  // 承認: 責任者本人の行為。AIに代行させない
  'review_approve',
  'review_block',
  'review_open',
  'review_cancel',
  'spec_decide',
  // 招待・メンバー・プロジェクトの管理: 権限が動く操作
  'client_invite_create',
  'client_invite_resend',
  'client_add_to_space',
  'client_update',
  'space_create',
  'space_update',
  // ファイルの実体を置く操作
  'file_upload_url',
  'file_upload_complete',
]

describe('REMOTE_TOOLS — リモートMCPに出すツールの許可リスト', () => {
  it('外に出してはいけないツールが1つも入っていない', () => {
    const leaked = MUST_NOT_EXPOSE.filter((name) => REMOTE_TOOLS.includes(name))
    expect(leaked).toEqual([])
  })

  it('【破壊的】【横断】以外の入口として、読み取りの主要ツールが揃っている', () => {
    const essentials = [
      'task_list',
      'task_get',
      'task_list_my',
      'task_stale',
      'ball_query',
      'space_list',
      'meeting_list',
      'wiki_get',
      'wiki_list',
      'minutes_get',
      'dashboard_get',
    ]
    const missing = essentials.filter((name) => !REMOTE_TOOLS.includes(name))
    expect(missing).toEqual([])
  })

  it('書き込みは起票・更新・ボール渡しの3つだけ', () => {
    const writes = ['task_create', 'task_update', 'ball_pass']
    expect(writes.every((name) => REMOTE_TOOLS.includes(name))).toBe(true)
  })

  it('25本以下に収まっている（多いとAIが選べない）', () => {
    expect(REMOTE_TOOLS.length).toBeLessThanOrEqual(25)
  })

  it('重複が無い', () => {
    expect(new Set(REMOTE_TOOLS).size).toBe(REMOTE_TOOLS.length)
  })

  it('isRemoteTool は許可リストのものだけ true を返す', () => {
    expect(isRemoteTool('task_list')).toBe(true)
    expect(isRemoteTool('task_delete')).toBe(false)
    expect(isRemoteTool('存在しないツール')).toBe(false)
  })
})

describe('isRemoteToolAllowedFor — 接続ごとの権限で絞る', () => {
  const READ_ONLY = ['read']
  const READ_WRITE = ['read', 'write']

  it('「見るだけ」の接続では、書き込みの道具を出さない', () => {
    expect(isRemoteToolAllowedFor('task_create', READ_ONLY)).toBe(false)
    expect(isRemoteToolAllowedFor('task_update', READ_ONLY)).toBe(false)
    expect(isRemoteToolAllowedFor('ball_pass', READ_ONLY)).toBe(false)
  })

  it('「見るだけ」でも、読み取りの道具は出す', () => {
    expect(isRemoteToolAllowedFor('task_list', READ_ONLY)).toBe(true)
    expect(isRemoteToolAllowedFor('wiki_get', READ_ONLY)).toBe(true)
  })

  it('「見る＋書く」なら両方出す', () => {
    expect(isRemoteToolAllowedFor('task_list', READ_WRITE)).toBe(true)
    expect(isRemoteToolAllowedFor('task_create', READ_WRITE)).toBe(true)
  })

  it('許可リストの外は、どんな権限でも出さない', () => {
    expect(isRemoteToolAllowedFor('task_delete', ['read', 'write', 'delete', 'bulk'])).toBe(false)
    expect(isRemoteToolAllowedFor('review_approve', ['read', 'write'])).toBe(false)
  })

  it('権限が空なら何も出さない', () => {
    expect(isRemoteToolAllowedFor('task_list', [])).toBe(false)
  })
})

describe('CRM_REMOTE_TOOLS — 営業データ用の口に出す道具', () => {
  it('読む 3 本と、1 件ずつ書く 2 本だけ（crm_upsert・crm_convert_lead）', () => {
    expect([...CRM_REMOTE_TOOLS].sort()).toEqual([
      'crm_convert_lead',
      'crm_describe',
      'crm_list_spaces',
      'crm_query',
      'crm_upsert',
    ])
  })

  it('消す道具（crm_delete）は、リモートに出さない（CLI だけ）', () => {
    expect(CRM_REMOTE_TOOLS).not.toContain('crm_delete')
    expect(isCrmRemoteTool('crm_delete')).toBe(false)
    expect(isCrmRemoteToolAllowedFor('crm_delete', ['read', 'write', 'delete'])).toBe(false)
  })

  it('読む道具は read、書く道具は write を持つ接続にだけ許す', () => {
    expect(isCrmRemoteToolAllowedFor('crm_query', ['read'])).toBe(true)
    expect(isCrmRemoteToolAllowedFor('crm_query', ['write'])).toBe(false)
    expect(isCrmRemoteToolAllowedFor('crm_upsert', ['read'])).toBe(false)
    expect(isCrmRemoteToolAllowedFor('crm_upsert', ['read', 'write'])).toBe(true)
    expect(isCrmRemoteToolAllowedFor('crm_convert_lead', ['read'])).toBe(false)
    expect(isCrmRemoteToolAllowedFor('crm_convert_lead', ['write'])).toBe(true)
    expect(isCrmRemoteToolAllowedFor('task_list', ['read', 'write'])).toBe(false)
  })

  it('タスク用の許可リストとは混ぜない（営業データの道具はタスク用に出ず、逆も出ない）', () => {
    for (const name of CRM_REMOTE_TOOLS) expect(isRemoteTool(name)).toBe(false)
    for (const name of REMOTE_TOOLS) expect(isCrmRemoteTool(name)).toBe(false)
  })

  it('isCrmRemoteTool は許可リストのものだけ true を返す', () => {
    expect(isCrmRemoteTool('crm_query')).toBe(true)
    expect(isCrmRemoteTool('task_list')).toBe(false)
    expect(isCrmRemoteTool('crm_delete')).toBe(false)
  })
})
