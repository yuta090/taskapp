import { z } from 'zod'
import { getSupabaseClient } from '../supabase/client.js'
import { getAuthContext } from '../config.js'
import { logUsage } from '../auth/authorize.js'
import { checkAuth } from '../auth/helpers.js'
import { assertCrmAccess } from '../auth/crmAccess.js'
import { ToolUserError } from '../errors.js'
import { hideDbError } from '../lib/dbErrors.js'
import { consumeCrmWriteQuota } from '../auth/crmWriteQuota.js'
import { confirmCrmDelete, dryRunCrmDelete } from '../auth/crmDelete.js'
import { actionNotAllowedReason } from '../lib/authReasonLabels.js'
import {
  CRM_OBJECTS,
  CRM_OBJECT_NAMES,
  isCrmObjectName,
  toSfRecord,
  type CrmObjectName,
  type SfRecord,
} from '../lib/crmSf.js'
import {
  CRM_OPERATORS,
  CRM_QUERY_DEFAULT_LIMIT,
  CRM_QUERY_MAX_CONDITIONS,
  CRM_QUERY_MAX_LIMIT,
  encodeCursor,
  nonStandardFieldNames,
  planCrmQuery,
} from '../lib/crmQuery.js'
import { planCrmWrite, type CrmRefRequest, type CrmScalar } from '../lib/crmWrite.js'

/**
 * 営業データ（CRM）を SF（Salesforce）の形で読む・書く道具。
 *
 * 認可は 2 段。checkAuth（鍵 × space × 役割）のあとに、必ず assertCrmAccess（DB の crm_authorize。
 * 鍵の「営業データを扱う」の印・持ち主・今も社内か・その space の CRM のチェック）を通す。
 * 書く道具は assertCrmAccess(write) のあとに、鍵ごとの書き込みの回数（1 分に 60 回）も数える。
 * 表は service role で読み書きするので RLS が効かない。行は必ず space_id で絞り、参照は同じ space の行だけにする。
 * SOQL は解釈しない。入力は決まった形で、読む道具はレコードや ID の配列を受けない。
 * **書く道具は 1 件ずつ**（crm_upsert はレコード 1 件・crm_delete は ID 1 件）。まとめて書く入口（bulk・配列）は作らない。
 * 項目名は schema.ts にある SF の名前だけ（packages/mcp-server/src/lib/crmSf.ts に写してある）。
 * crm_delete は消す道具なので CLI だけ（リモート MCP には出さない）。
 */

/** カスタム項目の定義 1 件（crm_custom_field_defs の行のうち、MCP が使う列） */
interface CustomFieldDefRow {
  sobject: string
  api_name: string
  label: string
  data_type: string
  picklist_values: string[] | null
  sort_order: number
}

/**
 * この space のカスタム項目の定義を、並び順どおりに読む（表は service role で読むので、必ず space_id で絞る）。
 * sobject を渡すと、その種類のものだけ
 */
async function loadCustomFieldDefs(spaceId: string, context: string, sobject?: CrmObjectName): Promise<CustomFieldDefRow[]> {
  const supabase = getSupabaseClient()
  let query = supabase
    .from('crm_custom_field_defs')
    .select('sobject, api_name, label, data_type, picklist_values, sort_order')
    .eq('space_id', spaceId)
  if (sobject) query = query.eq('sobject', sobject)
  const { data, error } = await query.order('sort_order', { ascending: true }).order('api_name', { ascending: true })
  if (error) throw hideDbError(error, context, 'カスタム項目の定義の取得に失敗しました')
  return (data ?? []) as unknown as CustomFieldDefRow[]
}

const objectDescription = `種類（${CRM_OBJECT_NAMES.join(' / ')}）。Task は ToDo`

// ---------------------------------------------------------------------------
// crm_describe
// ---------------------------------------------------------------------------

export const crmDescribeSchema = z.object({
  spaceId: z.string().describe('プロジェクトID（必須）'),
  object: z.string().optional().describe(`種類を 1 つに絞る（${CRM_OBJECT_NAMES.join(' / ')}）。省略すると全部`),
})

export async function crmDescribe(input: z.infer<typeof crmDescribeSchema>) {
  const { ctx } = await checkAuth(input.spaceId, 'read', 'crm_describe', 'crm')
  await assertCrmAccess(ctx, input.spaceId, 'read')

  let names: readonly CrmObjectName[] = CRM_OBJECT_NAMES
  if (input.object !== undefined) {
    if (!isCrmObjectName(input.object)) {
      throw new ToolUserError(`object は ${CRM_OBJECT_NAMES.join(' / ')} のどれかにしてください`, 400)
    }
    names = [input.object]
  }

  const defs = await loadCustomFieldDefs(input.spaceId, 'crm_describe')

  return {
    objects: names.map((name) => ({
      name,
      label: CRM_OBJECTS[name].label,
      fields: [
        ...CRM_OBJECTS[name].fields.map((f) => ({
          name: f.sf,
          label: f.label,
          type: f.type as string,
          readOnly: f.readOnly,
          // 条件・並び順に使えるのは、表の列が 1 つに決まる項目だけ
          filterable: f.columns.length === 1,
          custom: false,
        })),
        // この space で定義したカスタム項目（custom_fields に入る）。読み書きできるが、条件・並び順には使えない
        ...defs
          .filter((d) => d.sobject === name)
          .map((d) => ({
            name: d.api_name,
            label: d.label,
            type: d.data_type,
            readOnly: false,
            filterable: false,
            custom: true,
            ...(d.data_type === 'picklist' ? { picklistValues: d.picklist_values ?? [] } : {}),
          })),
      ],
    })),
    operators: [...CRM_OPERATORS],
    query: {
      defaultLimit: CRM_QUERY_DEFAULT_LIMIT,
      maxLimit: CRM_QUERY_MAX_LIMIT,
      maxConditions: CRM_QUERY_MAX_CONDITIONS,
      note: 'SOQL は使えません。fields・conditions・order・limit・cursor で指定します。条件は AND でつなぎます',
    },
  }
}

// ---------------------------------------------------------------------------
// crm_query
// ---------------------------------------------------------------------------

const conditionSchema = z.object({
  field: z.string(),
  operator: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
})

export const crmQuerySchema = z.object({
  spaceId: z.string().describe('プロジェクトID（必須）'),
  object: z.string().describe(objectDescription),
  fields: z
    .array(z.string())
    .optional()
    .describe(
      '返す項目（SF の項目名）。省略すると標準の全項目。カスタム項目は fields に名前を書いたときだけ返す。Id は必ず返す。使える項目は crm_describe で確かめる'
    ),
  conditions: z
    .array(conditionSchema)
    .optional()
    .describe(
      `絞り込み条件（AND）。各条件は { field: SFの項目名, operator: ${CRM_OPERATORS.join(' ')}, value: 値 }。` +
        'LIKE は文字の項目だけ（% が使える・大文字小文字は区別しない）。value に null を渡すと = は空・!= は空でない。日付は 2026-10-05・日時は 2026-10-05T09:00:00Z'
    ),
  order: z.string().optional().describe('並び順。「項目名」または「項目名 desc」。省略すると更新が新しい順'),
  limit: z.number().optional().describe(`件数（1〜${CRM_QUERY_MAX_LIMIT}、省略すると ${CRM_QUERY_DEFAULT_LIMIT}）`),
  cursor: z.string().optional().describe('続きの印。前の結果の nextCursor をそのまま渡す（同じ検索のときだけ使える）'),
})

export interface CrmQueryResult {
  object: CrmObjectName
  /** 今回返した件数 */
  totalSize: number
  /** 続きが無ければ true */
  done: boolean
  /** 続きがあるときだけ。次の呼び出しの cursor に渡す */
  nextCursor?: string
  records: SfRecord[]
}

export async function crmQuery(input: z.infer<typeof crmQuerySchema>): Promise<CrmQueryResult> {
  const { ctx } = await checkAuth(input.spaceId, 'read', 'crm_query', 'crm')
  await assertCrmAccess(ctx, input.spaceId, 'read')

  // fields・条件・並び順に標準の項目に無い名前があるときだけ、カスタム項目の定義を読む
  const customNames =
    isCrmObjectName(input.object) && nonStandardFieldNames(input).length > 0
      ? (await loadCustomFieldDefs(input.spaceId, 'crm_query', input.object)).map((d) => d.api_name)
      : []
  const plan = planCrmQuery(input.spaceId, input, customNames)

  const supabase = getSupabaseClient()
  // 行は必ず space_id で絞る（service role は RLS を通らない）
  let query = supabase.from(plan.table).select(plan.columns.join(',')).eq('space_id', input.spaceId)
  // 活動の表は ToDo（Task）と行事（Event）が同居している
  if (plan.object === 'Task') query = query.eq('sobject', 'Task')

  for (const f of plan.filters) {
    switch (f.op) {
      case 'eq':
        query = query.eq(f.column, f.value as string | number | boolean)
        break
      case 'neq':
        query = query.neq(f.column, f.value as string | number | boolean)
        break
      case 'lt':
        query = query.lt(f.column, f.value as string | number)
        break
      case 'lte':
        query = query.lte(f.column, f.value as string | number)
        break
      case 'gt':
        query = query.gt(f.column, f.value as string | number)
        break
      case 'gte':
        query = query.gte(f.column, f.value as string | number)
        break
      case 'ilike':
        query = query.ilike(f.column, f.value as string)
        break
      case 'is_null':
        query = query.is(f.column, null)
        break
      case 'not_null':
        query = query.not(f.column, 'is', null)
        break
    }
  }

  for (const o of plan.order) query = query.order(o.column, { ascending: o.ascending })

  // 1 件多く読んで、続きがあるかを知る
  const { data, error } = await query.range(plan.offset, plan.offset + plan.limit)
  if (error) throw hideDbError(error, 'crm_query', '営業データの取得に失敗しました')

  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>
  const hasMore = rows.length > plan.limit
  const wanted = new Set(plan.fields)
  const wantedCustom = new Map(plan.customFields.map((n) => [n.toLowerCase(), n]))

  const records = rows.slice(0, plan.limit).map((row) => {
    const record = toSfRecord(plan.object, row)
    // 同じ列から複数の項目が決まる（更新日時と SystemModstamp など）ので、頼まれた項目だけに絞る
    for (const key of Object.keys(record)) {
      if (key === 'attributes') continue
      const custom = wantedCustom.get(key.toLowerCase())
      if (custom !== undefined && custom !== key) {
        // 保存されている名前の大文字小文字が定義と違っても、定義の API 名で返す（定義の名前のキーがあれば、その値を使う）
        if (!Object.prototype.hasOwnProperty.call(record, custom)) record[custom] = record[key]
        delete record[key]
      } else if (custom === undefined && !wanted.has(key)) {
        delete record[key]
      }
    }
    // 頼まれたカスタム項目は、値が無い行でも null で出す（行ごとに形が変わらないように）
    for (const name of plan.customFields) if (!(name in record)) record[name] = null
    return record
  })

  return {
    object: plan.object,
    totalSize: records.length,
    done: !hasMore,
    ...(hasMore ? { nextCursor: encodeCursor(plan.offset + plan.limit, plan.signature) } : {}),
    records,
  }
}

// ---------------------------------------------------------------------------
// crm_list_spaces
// ---------------------------------------------------------------------------

export const crmListSpacesSchema = z.object({})

/** 範囲の指定が無い鍵（CLI の鍵など）で、持ち主の CRM のチェックから候補を拾う上限 */
const CRM_LIST_SPACES_CANDIDATE_LIMIT = 100

/**
 * この鍵で営業データを読める space の id と名前。外の AI が spaceId を知る入口。
 * 候補は鍵の範囲（space の鍵ならその space・allowedSpaceIds があればその一覧・無ければ持ち主の CRM のチェック）。
 * 候補ごとに crm_authorize(read) を通し、通ったものだけを返す。鍵の範囲の外は DB に聞かない。
 */
export async function crmListSpaces(_input: z.infer<typeof crmListSpacesSchema>) {
  const ctx = getAuthContext()
  if (!ctx.allowedActions.includes('read')) {
    throw new ToolUserError(actionNotAllowedReason('read'), 403)
  }
  if (!ctx.userId) {
    throw new ToolUserError('この鍵には持ち主が設定されていないため、営業データを扱えません。鍵を作り直してください', 403)
  }

  const supabase = getSupabaseClient()

  let candidates: string[]
  if (ctx.scope === 'space') {
    candidates = ctx.spaceId ? [ctx.spaceId] : []
  } else if (ctx.allowedSpaceIds) {
    candidates = ctx.allowedSpaceIds
  } else {
    const { data, error } = await supabase
      .from('crm_space_access')
      .select('space_id')
      .eq('user_id', ctx.userId)
      .eq('org_id', ctx.orgId)
      .limit(CRM_LIST_SPACES_CANDIDATE_LIMIT)
    if (error) throw hideDbError(error, 'crm_list_spaces', 'プロジェクトの一覧の取得に失敗しました')
    candidates = ((data ?? []) as Array<{ space_id: string }>).map((r) => r.space_id)
  }
  candidates = [...new Set(candidates)]

  // 断られた（403）ものは外し、確認そのものの失敗は空にせずエラーで返す
  const checked = await Promise.all(
    candidates.map(async (spaceId) => {
      try {
        await assertCrmAccess(ctx, spaceId, 'read')
        return spaceId
      } catch (e) {
        if (e instanceof ToolUserError && e.status === 403) return null
        throw e
      }
    })
  )
  const readable = checked.filter((id): id is string => id !== null)

  let spaces: Array<{ id: string; name: string }> = []
  if (readable.length > 0) {
    const { data, error } = await supabase
      .from('spaces')
      .select('id, name')
      .in('id', readable)
      .eq('org_id', ctx.orgId)
    if (error) throw hideDbError(error, 'crm_list_spaces', 'プロジェクトの一覧の取得に失敗しました')
    spaces = ((data ?? []) as Array<{ id: string; name: string | null }>).map((s) => ({
      id: s.id,
      name: s.name || '（名称未設定）',
    }))
  }

  void logUsage({ ctx, spaceId: '', action: 'read', toolName: 'crm_list_spaces', success: true })
  return { spaces }
}

// ---------------------------------------------------------------------------
// 書く道具の共通
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requireObjectName(object: string): CrmObjectName {
  if (!isCrmObjectName(object)) {
    throw new ToolUserError(`object は ${CRM_OBJECT_NAMES.join(' / ')} のどれかにしてください`, 400)
  }
  return object
}

/** 書き込みで DB が断った理由を、呼んだ人に見せてよい決まった日本語にする。当てはまらないものは中身を隠す */
function mapWriteError(error: { code?: string; message?: string }, context: string): Error {
  switch (error.code) {
    case '23502':
      return new ToolUserError(
        '必須の項目が足りないか、空にできない項目を空にしました（Account は Name、Contact・Lead は LastName、Lead は Company、Opportunity は Name、Task は Subject が必須です）',
        400,
        { cause: error }
      )
    case '23503':
      return new ToolUserError(
        'フェーズ・状況などの値が、このプロジェクトに無いものです。使える値は営業データの設定画面で確かめてください',
        400,
        { cause: error }
      )
    case '23505':
      return new ToolUserError('同じ SfId__c（SF の Id）のレコードが、このプロジェクトにすでにあります', 409, { cause: error })
    case '23514':
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
    case '22001':
      return new ToolUserError(
        '値が決まりに合っていません（文字数・桁数・範囲・形式を確かめてください。法人番号は 13 桁の数字、確度は 0〜100 です）',
        400,
        { cause: error }
      )
    case '22023': {
      const message = error.message ?? ''
      // カスタム項目の値が定義の型・選択肢に合わない。DB の文は「どの項目が・なぜ」だけで内部の情報を含まないのでそのまま返す
      if (message.startsWith('custom_field_invalid:')) {
        return new ToolUserError(message, 400, { cause: error })
      }
      if (message.includes('lead already converted')) {
        return new ToolUserError('取引開始済みのリードには、ToDo を付けられません', 409, { cause: error })
      }
      if (message.includes('does not match is_converted')) {
        return new ToolUserError(
          'この値は設定できません。取引開始済みの状況へ変えるには crm_convert_lead を使ってください',
          400,
          { cause: error }
        )
      }
      return hideDbError(error, context, '営業データの書き込みに失敗しました。しばらくしてからやり直してください')
    }
    default:
      return hideDbError(error, context, '営業データの書き込みに失敗しました。しばらくしてからやり直してください')
  }
}

type DbResult = { data: unknown; error: { code?: string; message?: string } | null }

/**
 * SF の Id は、15 文字（大文字小文字を区別）と 18 文字（15 文字＋確認の 3 文字）が同じ行を指す。
 * 先頭 15 文字で、同じ space の中だけ探す（15 文字で取り込んだ行を、18 文字の upsert で二重に作らない）。
 * `_` は 1 文字に当たるので、18 文字ちょうどのものだけが like に当たる
 */
function sfIdFilter(sfId: string): string {
  const head = sfId.slice(0, 15)
  return `sf_id.eq.${head},sf_id.like.${head}___`
}

/** 同じ先頭 15 文字の行が複数あって 1 行に決められない（maybeSingle の PGRST116） */
function ambiguousSfId(error: { code?: string; message?: string }): ToolUserError | null {
  if (error.code !== 'PGRST116') return null
  return new ToolUserError(
    '同じ SfId__c（SF の Id の先頭 15 文字）のレコードがこのプロジェクトに複数あり、1 件に決められません。何も書いていません。uuid の Id で指定してください',
    409,
    { cause: error }
  )
}

// ---------------------------------------------------------------------------
// crm_upsert
// ---------------------------------------------------------------------------

export const crmUpsertSchema = z.object({
  spaceId: z.string().describe('プロジェクトID（必須）'),
  object: z.string().describe(objectDescription),
  record: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .describe(
      '書くレコード 1 件。{ SFの項目名: 値 }。値は文字・数・true/false・null のどれか（配列・入れ子は不可）。' +
        'Id に uuid を付けるとそのレコードを更新（無ければエラー）、15/18 文字の SF の Id なら同じ SfId__c を探して更新（無ければ作る）、Id が無ければ作る。' +
        '参照（OwnerId・AccountId・ParentId・WhatId・WhoId）は、このプロジェクトの行だけ指せる。null を渡した項目は空にする（作るときは無視）。' +
        '読み取り専用の項目（Name・IsClosed・CreatedDate など）と attributes は付けない。独自の項目は XXX__c の名前で渡す。使える項目は crm_describe で確かめる'
    ),
})

export interface CrmUpsertResult {
  success: true
  operation: 'created' | 'updated'
  Id: string
  record: SfRecord
}

/** 参照 1 つを、同じ space の行の id にする。見つからなければ 400（別の space の行は指せない） */
async function resolveRef(spaceId: string, ref: CrmRefRequest): Promise<Record<string, string | null>> {
  const supabase = getSupabaseClient()

  const find = async (table: string, value: string): Promise<string | null> => {
    let q = supabase.from(table).select('id').eq('space_id', spaceId)
    q = UUID_RE.test(value) ? q.eq('id', value) : q.or(sfIdFilter(value))
    const { data, error } = (await q.maybeSingle()) as DbResult
    if (error) throw ambiguousSfId(error) ?? hideDbError(error, 'crm_upsert (ref)', '参照先の確認に失敗しました。しばらくしてからやり直してください')
    return (data as { id: string } | null)?.id ?? null
  }
  const notFound = (what: string) =>
    new ToolUserError(`「${ref.sf}」に指定した${what}が、このプロジェクトに見つかりません（別のプロジェクトの行は指せません）`, 400)

  if (ref.target === 'owner') {
    if (ref.value === null) return { [ref.column as string]: null }
    // 営業データの権限があり、今も社内の人だけ（相手先・外部の協力者にされた人は外す）。判定は DB に任せる
    const { data, error } = await supabase.rpc('crm_owner_eligible', { p_space: spaceId, p_user: ref.value })
    if (error) throw hideDbError(error, 'crm_upsert (owner)', '担当者の確認に失敗しました。しばらくしてからやり直してください')
    if (data !== true) {
      throw new ToolUserError(`「${ref.sf}」の担当者は、このプロジェクトの営業データを使う設定がある社内の人だけ指せます`, 400)
    }
    return { [ref.column as string]: ref.value }
  }

  if (ref.target === 'account') {
    if (ref.value === null) return { [ref.column as string]: null }
    const id = await find('crm_accounts', ref.value)
    if (!id) throw notFound('取引先')
    return { [ref.column as string]: id }
  }

  if (ref.target === 'what') {
    const out: Record<string, string | null> = { what_opportunity_id: null, what_account_id: null }
    if (ref.value === null) return out
    const v = ref.value
    const order: Array<['crm_opportunities' | 'crm_accounts', string]> = UUID_RE.test(v)
      ? [['crm_opportunities', 'what_opportunity_id'], ['crm_accounts', 'what_account_id']]
      : v.startsWith('006')
        ? [['crm_opportunities', 'what_opportunity_id']]
        : [['crm_accounts', 'what_account_id']]
    for (const [table, column] of order) {
      const id = await find(table, v)
      if (id) {
        out[column] = id
        return out
      }
    }
    throw notFound('商談・取引先')
  }

  // who: 責任者 or リード
  const out: Record<string, string | null> = { who_contact_id: null, who_lead_id: null }
  if (ref.value === null) return out
  const v = ref.value
  const order: Array<['crm_contacts' | 'crm_leads', string]> = UUID_RE.test(v)
    ? [['crm_contacts', 'who_contact_id'], ['crm_leads', 'who_lead_id']]
    : v.startsWith('00Q')
      ? [['crm_leads', 'who_lead_id']]
      : [['crm_contacts', 'who_contact_id']]
  for (const [table, column] of order) {
    const id = await find(table, v)
    if (id) {
      out[column] = id
      return out
    }
  }
  throw notFound('責任者・リード')
}

/** 独自の項目の値が、この space の定義の型・選択肢に合うかを DB で確かめる（合わなければ 400。何も書かない） */
async function checkCustomFields(spaceId: string, object: CrmObjectName, set: Record<string, unknown>): Promise<void> {
  const { error } = await getSupabaseClient().rpc('crm_check_custom_fields', { p_space: spaceId, p_object: object, p_set: set })
  if (error) throw mapWriteError(error, 'crm_upsert (custom_fields check)')
}

export async function crmUpsert(input: z.infer<typeof crmUpsertSchema>): Promise<CrmUpsertResult> {
  const { ctx } = await checkAuth(input.spaceId, 'write', 'crm_upsert', 'crm')
  await assertCrmAccess(ctx, input.spaceId, 'write')
  await consumeCrmWriteQuota(ctx)

  const plan = planCrmWrite(input.object, input.record as Record<string, CrmScalar>)
  const spec = CRM_OBJECTS[plan.object]
  const isTask = plan.object === 'Task'
  const isLead = plan.object === 'Lead'
  const supabase = getSupabaseClient()

  // 1) 更新の相手を探す（同じ space の行だけ）
  type ExistingRow = { id: string; is_converted?: boolean }
  let existing: ExistingRow | null = null
  if (plan.id || plan.sfIdKey) {
    let q = supabase
      .from(spec.table)
      .select(isLead ? 'id, is_converted' : 'id')
      .eq('space_id', input.spaceId)
    if (isTask) q = q.eq('sobject', 'Task')
    q = plan.id ? q.eq('id', plan.id) : q.or(sfIdFilter(plan.sfIdKey as string))
    const { data, error } = (await q.maybeSingle()) as DbResult
    if (error) throw ambiguousSfId(error) ?? hideDbError(error, 'crm_upsert (lookup)', '営業データの取得に失敗しました')
    existing = (data as ExistingRow | null) ?? null
    if (!existing && plan.id) {
      throw new ToolUserError('Id のレコードが、このプロジェクトに見つかりません（新しく作るときは Id を付けないでください）', 404)
    }
  }
  if (existing && isLead && existing.is_converted) {
    throw new ToolUserError('取引開始済みのリードは書き換えられません', 409)
  }

  // 2) 参照を、同じ space の行に直す
  const refColumns: Record<string, string | null> = {}
  for (const ref of plan.refs) {
    const resolved = await resolveRef(input.spaceId, ref)
    if (existing && plan.object === 'Account' && ref.sf === 'ParentId' && resolved.parent_id === existing.id) {
      throw new ToolUserError('「ParentId」に自分自身は指せません', 400)
    }
    Object.assign(refColumns, resolved)
  }

  // 3) 書く
  if (existing) {
    const payload: Record<string, unknown> = { ...plan.columns, ...refColumns }
    const customSet = Object.fromEntries(Object.entries(plan.customFields).filter(([, v]) => v !== null))
    const customRemove = Object.entries(plan.customFields)
      .filter(([, v]) => v === null)
      .map(([key]) => key)
    const hasCustom = Object.keys(plan.customFields).length > 0
    if (Object.keys(payload).length === 0 && !hasCustom) {
      throw new ToolUserError('変える項目がありません。record に、Id のほかに書き換える項目を 1 つ以上入れてください', 400)
    }
    const gone = () => new ToolUserError('レコードが見つかりません（直前に消された・取引開始済みになった可能性があります）', 404)

    // 独自の項目の型・選択肢を、標準の項目を書く前に確かめる（あとで断られて、標準の項目だけ書き換わった状態にしない）
    if (Object.keys(customSet).length > 0) await checkCustomFields(input.spaceId, plan.object, customSet)

    let row: Record<string, unknown> | null = null
    // 列の更新。独自の項目は今の値を読んで書き戻さず（同時の更新を消してしまう）、あとで DB が 1 回の更新で足し合わせる
    if (Object.keys(payload).length > 0) {
      let q = supabase.from(spec.table).update(payload).eq('id', existing.id).eq('space_id', input.spaceId)
      if (isTask) q = q.eq('sobject', 'Task')
      if (isLead) q = q.eq('is_converted', false)
      const { data, error } = (await q.select('*').maybeSingle()) as DbResult
      if (error) throw mapWriteError(error, 'crm_upsert (update)')
      if (!data) throw gone()
      row = data as Record<string, unknown>
    }
    if (hasCustom) {
      const { data, error } = await supabase.rpc('crm_merge_custom_fields', {
        p_space: input.spaceId,
        p_object: plan.object,
        p_id: existing.id,
        p_set: customSet,
        p_remove: customRemove,
      })
      if (error) throw mapWriteError(error, 'crm_upsert (custom_fields)')
      if (!data) throw gone()
      row = data as Record<string, unknown>
    }
    const result = row as Record<string, unknown>
    return { success: true, operation: 'updated', Id: String(result.id), record: toSfRecord(plan.object, result) }
  }

  const { data: space, error: spaceError } = (await supabase
    .from('spaces')
    .select('org_id')
    .eq('id', input.spaceId)
    .maybeSingle()) as DbResult
  if (spaceError) throw hideDbError(spaceError, 'crm_upsert (space)', 'プロジェクトの確認に失敗しました')
  const orgId = (space as { org_id?: string } | null)?.org_id
  if (!orgId) throw new ToolUserError('プロジェクトが見つかりません', 404)

  const insert: Record<string, unknown> = {
    space_id: input.spaceId,
    org_id: orgId,
    // service role では auth.uid() が空なので、作った人は自分で入れる
    created_by: ctx.userId,
  }
  if (isTask) insert.sobject = 'Task'
  for (const [column, value] of Object.entries(plan.columns)) {
    if (value !== null) insert[column] = value
  }
  // 参照の列は、ToDo の WhatId・WhoId が「どちらか 1 つだけ」の制約を持つので、空の列も明示して入れる
  for (const [column, value] of Object.entries(refColumns)) {
    if (value !== null || column.startsWith('what_') || column.startsWith('who_')) insert[column] = value
  }
  // 担当者を省略した（または null を渡した）ときは、作った人（鍵の持ち主）にする
  if (insert.owner_id == null) insert.owner_id = ctx.userId
  if (plan.sfIdKey) insert.sf_id = plan.sfIdKey
  const custom = Object.fromEntries(Object.entries(plan.customFields).filter(([, v]) => v !== null))
  if (Object.keys(custom).length > 0) {
    await checkCustomFields(input.spaceId, plan.object, custom)
    insert.custom_fields = custom
  }

  const { data, error } = (await supabase.from(spec.table).insert(insert).select('*').single()) as DbResult
  if (error) throw mapWriteError(error, 'crm_upsert (insert)')
  const row = (data ?? {}) as Record<string, unknown>
  return { success: true, operation: 'created', Id: String(row.id), record: toSfRecord(plan.object, row) }
}

// ---------------------------------------------------------------------------
// crm_convert_lead
// ---------------------------------------------------------------------------

export const crmConvertLeadSchema = z.object({
  spaceId: z.string().describe('プロジェクトID（必須）'),
  leadId: z.string().uuid().describe('取引を開始する（変換する）リード 1 件の Id（uuid）'),
  accountId: z.string().uuid().optional().describe('既存の取引先に紐づけるときの Id（uuid）。省略すると新しい取引先を作る'),
  accountName: z.string().optional().describe('新しく作る取引先の名前。省略するとリードの会社名'),
  createOpportunity: z.boolean().optional().describe('商談も作るか。省略すると作る（SF と同じ）'),
  opportunityName: z.string().optional().describe('作る商談の名前。省略すると取引先の名前'),
  ownerId: z.string().uuid().optional().describe('作る取引先・責任者・商談の担当者（uuid）。省略するとリードの担当者'),
})

export interface CrmConvertLeadResult {
  success: true
  leadId: string
  accountId: string | null
  contactId: string | null
  opportunityId: string | null
  accountCreated: boolean
}

export async function crmConvertLead(input: z.infer<typeof crmConvertLeadSchema>): Promise<CrmConvertLeadResult> {
  const { ctx } = await checkAuth(input.spaceId, 'write', 'crm_convert_lead', 'crm')
  await assertCrmAccess(ctx, input.spaceId, 'write')
  await consumeCrmWriteQuota(ctx)

  const supabase = getSupabaseClient()

  // 変換の関数はリードの space を自分で決める。この鍵の space の外のリードを動かさないよう、先に確かめる
  const { data: lead, error: leadError } = (await supabase
    .from('crm_leads')
    .select('id')
    .eq('id', input.leadId)
    .eq('space_id', input.spaceId)
    .maybeSingle()) as DbResult
  if (leadError) throw hideDbError(leadError, 'crm_convert_lead (lead)', 'リードの確認に失敗しました')
  if (!lead) throw new ToolUserError('リードが、このプロジェクトに見つかりません', 404)

  const { data, error } = await supabase.rpc('rpc_crm_lead_convert_as', {
    p_actor: ctx.userId,
    p_lead: input.leadId,
    p_account_id: input.accountId ?? null,
    p_account_name: input.accountName ?? null,
    p_create_opportunity: input.createOpportunity ?? true,
    p_opportunity_name: input.opportunityName ?? null,
    p_owner_id: input.ownerId ?? null,
  })
  if (error) {
    switch (error.code) {
      case '42501':
        throw new ToolUserError('このリードを取引開始にする権限がありません', 403, { cause: error })
      case '22023':
        throw new ToolUserError(
          'このリードは取引開始済みか、担当者に指定した人がこのプロジェクトの営業データを使う設定になっていません',
          409,
          { cause: error }
        )
      case '23503':
        throw new ToolUserError('accountId の取引先が、このプロジェクトに見つかりません', 400, { cause: error })
      case 'P0002':
        throw new ToolUserError('リードが見つかりません', 404, { cause: error })
      default:
        throw hideDbError(error, 'crm_convert_lead', 'リードの取引開始に失敗しました。しばらくしてからやり直してください')
    }
  }

  const r = (data ?? {}) as { account_id?: string | null; contact_id?: string | null; opportunity_id?: string | null; account_created?: boolean }
  return {
    success: true,
    leadId: input.leadId,
    accountId: r.account_id ?? null,
    contactId: r.contact_id ?? null,
    opportunityId: r.opportunity_id ?? null,
    accountCreated: r.account_created === true,
  }
}

// ---------------------------------------------------------------------------
// crm_delete（消す。CLI だけ・リモート MCP には出さない）
// ---------------------------------------------------------------------------

export const crmDeleteSchema = z.object({
  spaceId: z.string().describe('プロジェクトID（必須）'),
  object: z.string().describe(objectDescription),
  id: z.string().uuid().describe('消すレコード 1 件の Id（uuid）'),
  dryRun: z.boolean().default(true).describe('true（既定）なら消さずに下見だけして確認トークンを返す。false なら confirmToken で実際に消す'),
  confirmToken: z.string().optional().describe('dryRun=false のときに必要な確認トークン（下見で出たもの。5 分有効・1 回だけ）'),
})

export interface CrmDeleteResult {
  success: true
  dryRun: boolean
  object: string
  id: string
  label?: string
  confirmToken?: string
  expiresInSeconds?: number
  deletedCount?: number
  message: string
}

export async function crmDelete(input: z.infer<typeof crmDeleteSchema>): Promise<CrmDeleteResult> {
  const { ctx } = await checkAuth(input.spaceId, 'delete', 'crm_delete', 'crm', input.id)
  await assertCrmAccess(ctx, input.spaceId, 'write')
  const object = requireObjectName(input.object)

  if (input.dryRun) {
    // 下見も書き込みの枠を使う（下見を数えないと、1 分の上限を迂回して token を量産できる）
    await consumeCrmWriteQuota(ctx)
    const r = await dryRunCrmDelete({ ctx, spaceId: input.spaceId, object, id: input.id })
    return {
      success: true,
      dryRun: true,
      object: r.object,
      id: r.id,
      label: r.label,
      confirmToken: r.confirmToken,
      expiresInSeconds: r.expiresInSeconds,
      message: `${CRM_OBJECTS[object].label}「${r.label}」を 1 件消します。確定するなら dryRun=false と confirmToken を付けて、もう一度呼んでください（元に戻せません）`,
    }
  }

  if (!input.confirmToken) {
    throw new ToolUserError('削除を実行するには confirmToken が必要です。先に dryRun=true で下見をして、出たトークンを渡してください', 400)
  }
  await consumeCrmWriteQuota(ctx)
  const r = await confirmCrmDelete({ ctx, confirmToken: input.confirmToken, spaceId: input.spaceId, object, id: input.id })
  return {
    success: true,
    dryRun: false,
    object: r.object,
    id: r.id,
    deletedCount: r.deletedCount,
    message: `${CRM_OBJECTS[object].label}を 1 件消しました`,
  }
}

// Tool definitions for MCP
export const crmTools = [
  {
    name: 'crm_describe',
    description: '営業データ（CRM）の種類と項目の一覧。crm_query で使える項目名・型・演算子を確かめる（SF 形式・読むだけ）',
    inputSchema: crmDescribeSchema,
    handler: crmDescribe,
  },
  {
    name: 'crm_query',
    description:
      '営業データ（取引先 Account・責任者 Contact・商談 Opportunity・リード Lead・ToDo Task）を SF 形式で読む。SOQL は使えず、fields・conditions・order・limit・cursor で指定する。カスタム項目は fields に名前を書いたときだけ返す（読むだけ）',
    inputSchema: crmQuerySchema,
    handler: crmQuery,
  },  {
    name: 'crm_list_spaces',
    description:
      '営業データ（CRM）を読めるプロジェクトの id と名前の一覧。crm_describe・crm_query に渡す spaceId を知るために最初に呼ぶ（読むだけ）',
    inputSchema: crmListSpacesSchema,
    handler: crmListSpaces,
  },
  {
    name: 'crm_upsert',
    description:
      '営業データ（取引先・責任者・商談・リード・ToDo）を SF 形式で 1 件書く（作る・更新する）。record は { SFの項目名: 値 } の 1 件だけで、配列やまとめ書きはできない。' +
      'Id が uuid なら更新・SF の Id（15/18 文字）なら同じ SfId__c を探して更新か作成・Id が無ければ作成。参照はこのプロジェクトの行だけ。読み取り専用の項目は書けない。1 分に 60 回まで（書く）',
    inputSchema: crmUpsertSchema,
    handler: crmUpsert,
  },
  {
    name: 'crm_convert_lead',
    description:
      'リード 1 件を取引開始にする（取引先・責任者・商談を作り、リードを取引開始済みにする。SF のリード変換と同じ）。既存の取引先に紐づけることもできる。1 分に 60 回まで（書く）',
    inputSchema: crmConvertLeadSchema,
    handler: crmConvertLead,
  },
  {
    name: 'crm_delete',
    description:
      '営業データを 1 件消す（CLI だけ。元に戻せない）。まず dryRun=true（既定）で下見をして確認トークンをもらい、dryRun=false と confirmToken で確定する。' +
      '取引先・商談・リードを消せるのは管理の権限がある人だけ。商談が紐づく取引先は消せない（書く）',
    inputSchema: crmDeleteSchema,
    handler: crmDelete,
  },
]
