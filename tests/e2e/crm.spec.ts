import { test, expect } from './fixtures'
import { type SupabaseClient } from '@supabase/supabase-js'
import { type Page } from '@playwright/test'
import { createAdminDb } from './adminDb'

/**
 * 営業（CRM）を画面から1件ずつ作って消す通し。本番（https://agentpm.app）のデモ組織で回す。
 *
 * 取引先 → 責任者 → 商談 → ToDo の順に画面で作り、逆順（ToDo → 商談 → 責任者 → 取引先）に画面で消す。
 * 作るたびに一覧へ出ることと、DB（service role で読む）に行が届いたことの両方を確かめる。
 * 画面は先に楽観表示するので、一覧に出ただけでは DB に保存されたことにならない
 * （保存は遅れて届くため、DB の確認は expect.poll で待つ）。
 *
 * 権限は crm_space_access（space × 人の表）。E2E_EMAIL のユーザーに行が無ければ service role で
 * 付け、終わったら自分が付けた行だけ外す。もともとあった行は触らない。
 * 取引先・商談を消すには「チェックを付けられる人」（組織の owner / admin など）でもある必要がある
 * （src/components/crm/useCrmInspector.tsx の canDelete）。
 *
 * 名前は毎回 `[E2E] CRM <timestamp>` で始める。後片付けはこの接頭辞の行だけを消す（他の回・他のデータは触らない）。
 */

const ORG = '00000000-0000-0000-0000-000000000001'
const SPACE = '00000000-0000-0000-0000-000000000010'

const E2E_EMAIL = process.env.E2E_EMAIL || 'demo@example.com'
const BASE_URL = process.env.BASE_URL || 'http://localhost:4000'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || ''

// 同時に走っても混ざらないよう、毎回変える
const PREFIX = `[E2E] CRM ${Date.now()}`
const ACCOUNT_NAME = `${PREFIX} 取引先`
const CONTACT_NAME = `${PREFIX} 責任者`
const OPPORTUNITY_NAME = `${PREFIX} 商談`
const TODO_SUBJECT = `${PREFIX} ToDo`

const CRM_BASE = `/${ORG}/project/${SPACE}/crm`

let admin: SupabaseClient
let userId = ''
// このテストが crm_space_access の行を付けたか（付けたときだけ、最後に外す）
let grantedAccess = false
let needsEnable = false

async function userIdOf(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
  if (error) throw new Error(`ユーザー一覧を取れません: ${error.message}`)
  const user = data.users.find((u) => u.email === email)
  if (!user) throw new Error(`${email} のユーザーがいません（E2E_EMAIL を確かめてください）`)
  return user.id
}

type Row = { id: string } & Record<string, unknown>

/** 名前（または件名）が完全に一致する行を、この space から探す */
async function rowsNamed(table: string, column: string, value: string): Promise<Row[]> {
  const { data, error } = await admin.from(table).select('*').eq('space_id', SPACE).eq(column, value)
  if (error) throw new Error(`${table} を読めません: ${error.message}`)
  return (data ?? []) as Row[]
}

/** DB に1行だけ届くまで待ち、その行を返す（保存は画面より遅れて届く） */
async function expectOneRow(table: string, column: string, value: string): Promise<Row> {
  await expect
    .poll(async () => (await rowsNamed(table, column, value)).length, {
      message: `${table} に「${value}」が1行届く`,
      timeout: 20_000,
    })
    .toBe(1)
  return (await rowsNamed(table, column, value))[0]
}

/** DB から消えるまで待つ */
async function expectNoRow(table: string, column: string, value: string): Promise<void> {
  await expect
    .poll(async () => (await rowsNamed(table, column, value)).length, {
      message: `${table} から「${value}」が消える`,
      timeout: 20_000,
    })
    .toBe(0)
}

/** 一覧の行（行の testid は各 *Client.tsx の data-testid）。名前で1行に絞る */
function listRow(page: Page, kind: 'account' | 'contact' | 'opportunity' | 'todo', text: string) {
  return page.getByTestId(new RegExp(`^crm-${kind}-row-`)).filter({ hasText: text })
}

async function openTab(page: Page, label: 'ToDo' | '商談' | '取引先' | '責任者') {
  await page.getByRole('navigation', { name: '営業のタブ' }).getByRole('link', { name: label, exact: true }).click()
}

/** 右の Inspector で「削除」→「削除する」を押す */
async function deleteInInspector(page: Page, inspectorTestId: string) {
  const inspector = page.getByTestId(inspectorTestId)
  await expect(inspector).toBeVisible({ timeout: 15_000 })
  await inspector.getByRole('button', { name: '削除', exact: true }).click()
  await inspector.getByRole('button', { name: '削除する', exact: true }).click()
}

test.beforeAll(async () => {
  test.skip(
    !BASE_URL.includes('agentpm.app'),
    '営業は NEXT_PUBLIC_CRM_ORG_IDS の許可リストの組織だけで開く。手元のサーバーではデモ組織が入っていないことがあるので、本番（agentpm.app）向けだけ回す'
  )
  test.skip(
    !SUPABASE_URL || !SERVICE_ROLE_KEY,
    'NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が無いので飛ばす'
  )
  admin = createAdminDb()
  userId = await userIdOf(E2E_EMAIL)

  const { data: existing, error: readError } = await admin
    .from('crm_space_access')
    .select('can_write')
    .eq('space_id', SPACE)
    .eq('user_id', userId)
    .maybeSingle()
  if (readError) throw new Error(`crm_space_access を読めません: ${readError.message}`)

  if (!existing) {
    // 付けるのは画面から（使い始めのボタン）。DB に直接入れるとフェーズ・ToDo 状況の初期値が入らず、商談を作れない
    needsEnable = true
  } else if (!(existing as { can_write: boolean }).can_write) {
    // 見るだけの行を勝手に書き換えない。作れないので、人が決める
    throw new Error('E2E_EMAIL のユーザーは CRM を「見る」だけで「編集」が無いため、作成のテストができません')
  }
})

test.afterAll(async () => {
  if (!admin) return
  // 今回の接頭辞の行だけ。子から先に消す（商談は取引先の削除で連鎖しない）
  await admin.from('crm_activities').delete().eq('space_id', SPACE).like('subject', `${PREFIX}%`)
  await admin.from('crm_opportunities').delete().eq('space_id', SPACE).like('name', `${PREFIX}%`)
  await admin.from('crm_contacts').delete().eq('space_id', SPACE).like('last_name', `${PREFIX}%`)
  await admin.from('crm_accounts').delete().eq('space_id', SPACE).like('name', `${PREFIX}%`)
  if (grantedAccess) {
    await admin.from('crm_space_access').delete().eq('space_id', SPACE).eq('user_id', userId)
  }
})

test.describe('営業: 画面から作って消す', () => {
  test('取引先・責任者・商談・ToDo を作り、逆順に消す', async ({ page }) => {
    if (needsEnable) {
      await test.step('設定の「営業」で使い始める（自分にチェックが付く）', async () => {
        await page.goto(`/${ORG}/project/${SPACE}/settings`)
        await page.getByRole('button', { name: '営業', exact: true }).click()
        await page.getByRole('button', { name: '営業機能を使い始める' }).click()
        await expect
          .poll(async () => {
            const { data } = await admin
              .from('crm_space_access')
              .select('can_write')
              .eq('space_id', SPACE)
              .eq('user_id', userId)
              .maybeSingle()
            return (data as { can_write: boolean } | null)?.can_write ?? null
          }, { timeout: 15_000 })
          .toBe(true)
        grantedAccess = true
      })
    }
    test.setTimeout(240_000)
    // 確認ダイアログ（window.confirm）が出る作りに変わっても止まらないよう、受けておく
    page.on('dialog', (dialog) => void dialog.accept())

    let accountId = ''

    await test.step('取引先を作る', async () => {
      await page.goto(`${CRM_BASE}/accounts`)
      const input = page.getByRole('textbox', { name: '取引先名を入力' })
      await expect(input).toBeVisible({ timeout: 30_000 })
      await input.fill(ACCOUNT_NAME)
      await input.press('Enter')

      await expect(listRow(page, 'account', ACCOUNT_NAME)).toBeVisible({ timeout: 15_000 })
      const row = await expectOneRow('crm_accounts', 'name', ACCOUNT_NAME)
      accountId = row.id
    })

    await test.step('責任者を、その取引先に作る', async () => {
      await openTab(page, '責任者')
      const lastName = page.getByRole('textbox', { name: '姓を入力' })
      await expect(lastName).toBeVisible({ timeout: 15_000 })
      await lastName.fill(CONTACT_NAME)

      const picker = page.getByRole('combobox', { name: '取引先を選ぶ' })
      await picker.click()
      await picker.fill(ACCOUNT_NAME)
      await page.getByRole('option', { name: ACCOUNT_NAME }).click()
      await lastName.press('Enter')

      await expect(listRow(page, 'contact', CONTACT_NAME)).toBeVisible({ timeout: 15_000 })
      const row = await expectOneRow('crm_contacts', 'last_name', CONTACT_NAME)
      expect(row.account_id).toBe(accountId)
    })

    await test.step('商談を、その取引先に作る', async () => {
      await openTab(page, '商談')
      const name = page.getByRole('textbox', { name: '商談名を入力' })
      await expect(name).toBeVisible({ timeout: 15_000 })
      await name.fill(OPPORTUNITY_NAME)

      const picker = page.getByRole('combobox', { name: '取引先を選ぶ' })
      await picker.click()
      await picker.fill(ACCOUNT_NAME)
      await page.getByRole('option', { name: ACCOUNT_NAME }).click()
      await name.press('Enter')

      await expect(listRow(page, 'opportunity', OPPORTUNITY_NAME)).toBeVisible({ timeout: 15_000 })
      const row = await expectOneRow('crm_opportunities', 'name', OPPORTUNITY_NAME)
      expect(row.account_id).toBe(accountId)
    })

    await test.step('ToDo を作る', async () => {
      await openTab(page, 'ToDo')
      const subject = page.getByRole('textbox', { name: 'ToDo の件名を入力' })
      await expect(subject).toBeVisible({ timeout: 15_000 })
      await subject.fill(TODO_SUBJECT)
      await subject.press('Enter')

      await expect(listRow(page, 'todo', TODO_SUBJECT)).toBeVisible({ timeout: 15_000 })
      const row = await expectOneRow('crm_activities', 'subject', TODO_SUBJECT)
      expect(row.sobject).toBe('Task')
      expect(row.owner_id).toBe(userId)
    })

    // ここからは開き直して、保存された結果を読み込んだ一覧から消す（手元の楽観表示ではなく）
    await test.step('ToDo を消す', async () => {
      await page.goto(`${CRM_BASE}/todos`)
      const row = listRow(page, 'todo', TODO_SUBJECT)
      await expect(row).toBeVisible({ timeout: 30_000 })
      await row.click()
      await deleteInInspector(page, 'crm-activity-inspector')

      await expect(listRow(page, 'todo', TODO_SUBJECT)).toHaveCount(0, { timeout: 15_000 })
      await expectNoRow('crm_activities', 'subject', TODO_SUBJECT)
    })

    await test.step('商談を消す', async () => {
      await openTab(page, '商談')
      const row = listRow(page, 'opportunity', OPPORTUNITY_NAME)
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.click()
      await deleteInInspector(page, 'crm-opportunity-inspector')

      await expect(listRow(page, 'opportunity', OPPORTUNITY_NAME)).toHaveCount(0, { timeout: 15_000 })
      await expectNoRow('crm_opportunities', 'name', OPPORTUNITY_NAME)
    })

    await test.step('責任者を消す', async () => {
      await openTab(page, '責任者')
      const row = listRow(page, 'contact', CONTACT_NAME)
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.click()
      await deleteInInspector(page, 'crm-contact-inspector')

      await expect(listRow(page, 'contact', CONTACT_NAME)).toHaveCount(0, { timeout: 15_000 })
      await expectNoRow('crm_contacts', 'last_name', CONTACT_NAME)
    })

    await test.step('取引先を消す', async () => {
      await openTab(page, '取引先')
      const row = listRow(page, 'account', ACCOUNT_NAME)
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.click()
      await deleteInInspector(page, 'crm-account-inspector')

      await expect(listRow(page, 'account', ACCOUNT_NAME)).toHaveCount(0, { timeout: 15_000 })
      await expectNoRow('crm_accounts', 'name', ACCOUNT_NAME)
    })
  })
})
