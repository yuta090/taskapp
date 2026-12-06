import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * 同意画面（営業データ用）。
 *
 * ⚠ 守るのは:
 *   - 営業データの見出しを出し、読める space をチェックボックスで並べる（既定オフ）
 *   - 読める space が 0 件なら「権限がありません」を出し、許可ボタンを出さない
 *   - 知らない resource は、同意画面を出さずエラー画面で止める
 *   - タスク用の画面は今までどおり（範囲の選択・組織の選択）
 */

const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const S1 = '11111111-1111-4111-8111-111111111111'

let spaces: { orgId: string; spaceId: string; spaceName: string }[] = []
let events: string[] = []

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`)
  },
}))

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'agentpm.app', 'x-forwarded-proto': 'https' }),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))

vi.mock('@/lib/mcp/oauth/store', () => ({
  getClient: async (id: string) =>
    id === 'cid-1' ? { clientId: 'cid-1', clientName: 'ChatGPT', redirectUris: [REDIRECT] } : null,
}))

vi.mock('@/lib/mcp/oauth/consent', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>
  return {
    ...actual,
    listConnectableOrgs: async () => {
      events.push('orgs:start')
      await new Promise((r) => setTimeout(r, 5))
      events.push('orgs:end')
      return [{ orgId: 'org-1', orgName: '自社' }]
    },
    listCrmSpaceOptions: async () => {
      events.push('spaces:start')
      await new Promise((r) => setTimeout(r, 5))
      events.push('spaces:end')
      return spaces
    },
  }
})

const { default: Page } = await import('@/app/oauth/authorize/page')

const BASE = {
  client_id: 'cid-1',
  redirect_uri: REDIRECT,
  state: 's',
  code_challenge: 'abc',
  code_challenge_method: 'S256',
  response_type: 'code',
}

async function render(extra: Record<string, string>) {
  const el = await Page({ searchParams: Promise.resolve({ ...BASE, ...extra }) })
  return renderToStaticMarkup(el)
}

beforeEach(() => {
  spaces = []
  events = []
})

describe('同意画面 — 営業データ', () => {
  const CRM = { resource: 'https://agentpm.app/api/mcp/crm' }

  it('見出しを出し、読める space をチェックボックスで並べる（既定オフ）', async () => {
    spaces = [{ orgId: 'org-1', spaceId: S1, spaceName: '案件A' }]
    const html = await render(CRM)
    expect(html).toContain('営業データ（取引先・商談・リード・責任者）')
    expect(html).toContain('案件A')
    expect(html).toContain('name="space_ids"')
    expect(html).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked/)
  })

  it('resource と scope を hidden で次へ運ぶ', async () => {
    spaces = [{ orgId: 'org-1', spaceId: S1, spaceName: '案件A' }]
    const html = await render({ ...CRM, scope: 'agentpm.crm' })
    expect(html).toContain('name="resource"')
    expect(html).toContain('name="scope"')
  })

  it('「見るだけ（既定）」と「見る＋書く」の選択肢を出し、削除はできないと添える', async () => {
    spaces = [{ orgId: 'org-1', spaceId: S1, spaceName: '案件A' }]
    const html = await render(CRM)
    expect(html).toContain('name="level"')
    const readRadio = html.match(/<input[^>]*name="level"[^>]*value="read"[^>]*>/)?.[0] ?? ''
    expect(readRadio).toContain('checked')
    expect(html).toContain('value="write"')
    expect(html).toContain('見る＋書く')
    expect(html).toContain('削除はできません')
  })

  it('読める space が 0 件なら「権限がありません」。許可ボタンは出さず、許可しないだけ出す', async () => {
    const html = await render(CRM)
    expect(html).toContain('権限がありません')
    expect(html).not.toContain('value="approve"')
    expect(html).toContain('value="deny"')
  })

  it('scope だけで営業データを求めたときも、営業データの画面になる', async () => {
    spaces = [{ orgId: 'org-1', spaceId: S1, spaceName: '案件A' }]
    const html = await render({ scope: 'agentpm.crm agentpm.read' })
    expect(html).toContain('営業データ（取引先・商談・リード・責任者）')
  })

  it('space の取得は、組織の取得と同時に始める（順番に待たない）', async () => {
    spaces = [{ orgId: 'org-1', spaceId: S1, spaceName: '案件A' }]
    await render(CRM)
    expect(events.slice(0, 2)).toEqual(['orgs:start', 'spaces:start'])
  })

  it('つなげない組織の space は並べない', async () => {
    spaces = [
      { orgId: 'org-1', spaceId: S1, spaceName: '案件A' },
      { orgId: 'org-x', spaceId: '99999999-9999-4999-8999-999999999999', spaceName: '他社案件' },
    ]
    const html = await render(CRM)
    expect(html).toContain('案件A')
    expect(html).not.toContain('他社案件')
  })

  it('知らない resource はエラー画面で止める', async () => {
    const html = await render({ resource: 'https://evil.test/api/mcp/crm' })
    expect(html).toContain('接続できません')
    expect(html).not.toContain('value="approve"')
  })
})

describe('同意画面 — タスク用は今までどおり', () => {
  it('組織の選択と範囲の選択を出し、営業データの見出しは出さない', async () => {
    const html = await render({})
    expect(html).toContain('name="level"')
    expect(html).not.toContain('営業データ（取引先・商談・リード・責任者）')
    expect(html).not.toContain('space_ids')
  })

  it('space の取得はしない', async () => {
    await render({})
    expect(events).not.toContain('spaces:start')
  })

  it('resource がオリジンだけ（末尾スラッシュ有無）でもタスク用', async () => {
    for (const resource of ['https://agentpm.app', 'https://agentpm.app/']) {
      const html = await render({ resource })
      expect(html).toContain('name="level"')
      expect(html).not.toContain('space_ids')
    }
  })

  it('resource=/api/mcp なら、scope に agentpm.crm があってもタスク用', async () => {
    const html = await render({ resource: 'https://agentpm.app/api/mcp', scope: 'agentpm.crm' })
    expect(html).toContain('name="level"')
    expect(html).not.toContain('space_ids')
  })
})
