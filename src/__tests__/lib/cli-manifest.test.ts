import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { getManifest } from '@/lib/cli-manifest'

/**
 * CLI に配るコマンド一覧（マニフェスト）の整合性。
 * CLI 側(packages/cli/src/manifest-validator.ts)が弾く形になっていないことを、
 * サーバー側の生成物に対して固定する。
 */
describe('cli-manifest', () => {
  const manifest = getManifest()

  it('checksum は commands の JSON の sha256 と一致する（CLI側の verifyChecksum と同じ計算）', () => {
    const computed = createHash('sha256').update(JSON.stringify(manifest.commands)).digest('hex')
    expect(manifest.checksum).toBe(`sha256:${computed}`)
  })

  it('全コマンド/オプションの名前と param は CLI 側の検証パターンを満たす', () => {
    const NAME_RE = /^[a-z][a-z0-9-]*$/
    const PARAM_RE = /^[a-zA-Z][a-zA-Z0-9]*$/
    const TOOL_RE = /^[a-z][a-z_]*$/
    for (const cmd of manifest.commands) {
      expect(cmd.name).toMatch(NAME_RE)
      for (const sub of cmd.subcommands ?? []) {
        expect(sub.name).toMatch(NAME_RE)
        expect(sub.tool).toMatch(TOOL_RE)
        for (const opt of sub.options) expect(opt.param).toMatch(PARAM_RE)
        if (sub.stdinFormat === 'text') expect(sub.stdinParam).toMatch(PARAM_RE)
      }
    }
  })

  it('task import が CSV テキストを stdin/--file で受ける形で定義されている', () => {
    const task = manifest.commands.find((c) => c.name === 'task')!
    const imp = task.subcommands!.find((s) => s.name === 'import')!
    expect(imp).toMatchObject({ tool: 'task_import', stdinMode: true, stdinFormat: 'text', stdinParam: 'csv' })
    const flags = imp.options.map((o) => o.flags)
    expect(flags).toEqual(expect.arrayContaining(['-s, --space-id <uuid>', '--stdin', '--no-dry-run']))
    const dry = imp.options.find((o) => o.param === 'dryRun')!
    expect(dry.type).toBe('negatable')
  })
})

describe('cli-manifest: file upload', () => {
  const manifest = getManifest()
  const file = manifest.commands.find((c) => c.name === 'file')!

  it('file upload は 3 段階アップロード（uploadMode + completeTool）として定義されている', () => {
    const up = file.subcommands!.find((s) => s.name === 'upload')!
    expect(up).toMatchObject({ tool: 'file_upload_url', uploadMode: true, completeTool: 'file_upload_complete' })
    const flags = up.options.map((o) => o.flags)
    expect(flags).toEqual(expect.arrayContaining(['-s, --space-id <uuid>', '-f, --file <path>', '--name <name>', '--mime-type <type>']))
    expect(up.options.find((o) => o.param === 'file')!.required).toBe(true)
  })

  it('file list は file_list を read で呼ぶ', () => {
    const ls = file.subcommands!.find((s) => s.name === 'list')!
    expect(ls.tool).toBe('file_list')
  })
})

describe('cli-manifest: notices（CLI に出すお知らせ）', () => {
  const manifest = getManifest()

  it('notices は id(一意・英数字と . _ -)・date(YYYY-MM-DD)・message(空でない)を持つ', () => {
    expect(Array.isArray(manifest.notices)).toBe(true)
    const ids = manifest.notices.map((n) => n.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const n of manifest.notices) {
      expect(n.id).toMatch(/^[A-Za-z0-9._-]{1,64}$/)
      expect(n.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(n.message.length).toBeGreaterThan(0)
      expect(n.message.length).toBeLessThanOrEqual(500)
    }
  })

  it('サーバーが残すお知らせは直近 10 件まで(古いものは消してよい: 一度出した分は各利用者の既読に残る)', () => {
    expect(manifest.notices.length).toBeLessThanOrEqual(10)
  })

  it('notices は checksum の対象外(commands だけ)なので、旧 CLI は無視して動ける', () => {
    const computed = createHash('sha256').update(JSON.stringify(manifest.commands)).digest('hex')
    expect(manifest.checksum).toBe(`sha256:${computed}`)
  })

  it('wiki create/update は本文を --file / --stdin のテキストで受け、task update は --wiki-page-id を持つ', () => {
    const wiki = manifest.commands.find((c) => c.name === 'wiki')!
    for (const name of ['create', 'update']) {
      const sub = wiki.subcommands!.find((s) => s.name === name)!
      expect(sub).toMatchObject({ stdinMode: true, stdinFormat: 'text', stdinParam: 'body' })
      expect(sub.options.map((o) => o.flags)).toEqual(expect.arrayContaining(['--stdin', '--format <fmt>', '--body <body>']))
    }
    const task = manifest.commands.find((c) => c.name === 'task')!
    const update = task.subcommands!.find((s) => s.name === 'update')!
    expect(update.options.some((o) => o.param === 'wikiPageId')).toBe(true)
  })

  it('file list / update があり、update は --file-id 必須で --description を持つ', () => {
    const file = manifest.commands.find((c) => c.name === 'file')!
    expect(file.subcommands!.map((s) => s.name)).toEqual(expect.arrayContaining(['list', 'upload', 'update']))
    const update = file.subcommands!.find((s) => s.name === 'update')!
    expect(update.tool).toBe('file_update')
    expect(update.options.find((o) => o.param === 'fileId')?.required).toBe(true)
    expect(update.options.some((o) => o.param === 'description')).toBe(true)
  })
})

/**
 * 作成時のステータス指定。以前は作成すると必ず「未着手(backlog)」になり、
 * 「最初から着手中で作る」には作成→update の2回叩きが要った。
 */
describe('cli-manifest: task create --status', () => {
  const manifest = getManifest()
  const create = manifest.commands
    .find((c) => c.name === 'task')!
    .subcommands!.find((s) => s.name === 'create')!

  it('task create が --status を受け取り、update と同じ 6 種から選ばせる', () => {
    const status = create.options.find((o) => o.param === 'status')
    expect(status).toBeDefined()
    expect(status!.flags).toBe('--status <status>')
    expect(status!.choices).toEqual([
      'backlog', 'todo', 'in_progress', 'in_review', 'done', 'considering',
    ])
  })
})

/**
 * Wiki の「フォルダ分け(親ページ)・マイルストーン紐づけ・ピン留め」は API 側では受け付けるのに、
 * CLI に配るコマンド一覧に載っていなかったため、CLI からは一切指定できなかった
 * （CLI のコマンドはこの manifest だけで決まる。packages/cli/src/commands/* は配線されていない）。
 */
describe('cli-manifest: wiki update の構造オプション', () => {
  const manifest = getManifest()
  const update = manifest.commands
    .find((c) => c.name === 'wiki')!
    .subcommands!.find((s) => s.name === 'update')!
  const byParam = (p: string) => update.options.filter((o) => o.param === p)

  it('親ページ・マイルストーンを指定できる（none で解除）', () => {
    expect(byParam('parentPageId').map((o) => o.flags)).toEqual(['--parent-page-id <id>'])
    expect(byParam('milestoneId').map((o) => o.flags)).toEqual(['--milestone-id <id>'])
  })

  it('ピン留めは --pinned / --no-pinned の対で指定できる', () => {
    const pinned = byParam('pinned')
    expect(pinned.map((o) => o.flags)).toEqual(['--pinned', '--no-pinned'])
    expect(pinned[0].type).toBe('bool')
    expect(pinned[1].type).toBe('negatable')
  })

  it('invite グループがあり、既定は社内メンバー招待（相手先は --role client）', () => {
    const invite = manifest.commands.find((c) => c.name === 'invite')!
    expect(invite.subcommands!.map((s) => s.name)).toEqual(['create', 'list', 'resend'])
    const create = invite.subcommands!.find((s) => s.name === 'create')!
    expect(create.tool).toBe('client_invite_create')
    const role = create.options.find((o) => o.param === 'role')!
    expect(role.default).toBe('member')
    expect(role.choices).toEqual(expect.arrayContaining(['member', 'client']))
    expect(create.options.find((o) => o.param === 'email')?.required).toBe(true)
  })

  it('client invite-create からも role を選べる（既定は相手先のまま）', () => {
    const client = manifest.commands.find((c) => c.name === 'client')!
    const create = client.subcommands!.find((s) => s.name === 'invite-create')!
    expect(create.options.find((o) => o.param === 'role')?.default).toBe('client')
  })

  it('task update でメール指定の担当割り当てができる（招待中の人も含む）', () => {
    const task = manifest.commands.find((c) => c.name === 'task')!
    const update = task.subcommands!.find((s) => s.name === 'update')!
    expect(update.options.some((o) => o.param === 'assigneeEmail')).toBe(true)
    expect(update.options.some((o) => o.param === 'assigneeInviteId')).toBe(true)
  })
})

/**
 * task list / list-my の --offset。limit の上限(100)しか無く、100件を超えるプロジェクトの
 * 「続きから取る」手段が CLI に無かった。
 */
describe('cli-manifest: task list --offset', () => {
  const manifest = getManifest()
  const task = manifest.commands.find((c) => c.name === 'task')!

  it('task list に --offset <n>（int・既定0）がある', () => {
    const list = task.subcommands!.find((s) => s.name === 'list')!
    const offset = list.options.find((o) => o.param === 'offset')
    expect(offset).toBeDefined()
    expect(offset!.flags).toBe('--offset <n>')
    expect(offset!.type).toBe('int')
    expect(offset!.default).toBe('0')
  })

  it('task list-my にも --offset <n>（int・既定0）がある', () => {
    const listMy = task.subcommands!.find((s) => s.name === 'list-my')!
    const offset = listMy.options.find((o) => o.param === 'offset')
    expect(offset).toBeDefined()
    expect(offset!.flags).toBe('--offset <n>')
    expect(offset!.type).toBe('int')
    expect(offset!.default).toBe('0')
  })
})

/**
 * activity は、データの変更の控え change_log を読む（packages/mcp-server/src/tools/activity.ts）。
 * 手書きで記録する activity log は廃止した（変更は DB が自動で記録する）。
 * --entity-table は見せてよい8表以外は400で断られるので、案内にその一覧を載せる。
 */
describe('cli-manifest: activity の案内', () => {
  const manifest = getManifest()
  const activity = manifest.commands.find((c) => c.name === 'activity')!
  const TABLES = ['tasks', 'milestones', 'meetings', 'wiki_pages', 'reviews', 'task_comments', 'files', 'scheduling_proposals']

  it('activity log（手書きの記録）は無い', () => {
    expect(activity.subcommands!.map((s) => s.name)).not.toContain('log')
    expect(activity.subcommands!.map((s) => s.tool)).not.toContain('activity_log')
  })

  it.each(['search', 'history'])('%s の --entity-table の説明に、見られる8表が並んでいる', (name) => {
    const sub = activity.subcommands!.find((s) => s.name === name)!
    const entityTable = sub.options.find((o) => o.param === 'entityTable')!
    for (const table of TABLES) expect(entityTable.description!).toContain(table)
  })

  it('search の --action は insert / update / delete から選ぶ', () => {
    const search = activity.subcommands!.find((s) => s.name === 'search')!
    expect(search.options.find((o) => o.param === 'action')!.choices).toEqual(['insert', 'update', 'delete'])
  })
})

/**
 * 承認依頼の取り消し。画面には「レビューを取り消す」があるのに CLI には無く、
 * レビュアーが離れた依頼を CLI 側から畳めなかった。
 */
describe('cli-manifest: review cancel', () => {
  const manifest = getManifest()
  const review = manifest.commands.find((c) => c.name === 'review')!

  it('review cancel が review_cancel を呼ぶ形で並んでいる', () => {
    const cancel = review.subcommands!.find((s) => s.name === 'cancel')!
    expect(cancel.tool).toBe('review_cancel')
  })

  it('取り消す対象は、他の review コマンドと同じく --space-id と --task-id で指す', () => {
    const cancel = review.subcommands!.find((s) => s.name === 'cancel')!
    const flags = cancel.options.map((o) => o.flags)
    expect(flags).toEqual(expect.arrayContaining(['-s, --space-id <uuid>', '--task-id <uuid>']))
    expect(cancel.options.find((o) => o.param === 'taskId')!.required).toBe(true)
  })
})

/**
 * 投票ブロック（Wiki・議事録）の CLI。仕様: docs/spec/DOC_VOTE_SPEC.md §7-7。
 * API キーは社内メンバー専用なので、投票を読める・押せる範囲（社内）はそのままで問題ない。
 */
describe('cli-manifest: vote（投票ブロック）', () => {
  const manifest = getManifest()
  const vote = manifest.commands.find((c) => c.name === 'vote')!

  it('list / show / cast が、それぞれ vote_list / vote_show / vote_cast を呼ぶ', () => {
    expect(vote.subcommands!.map((s) => s.name)).toEqual(['list', 'show', 'cast'])
    expect(vote.subcommands!.find((s) => s.name === 'list')!.tool).toBe('vote_list')
    expect(vote.subcommands!.find((s) => s.name === 'show')!.tool).toBe('vote_show')
    expect(vote.subcommands!.find((s) => s.name === 'cast')!.tool).toBe('vote_cast')
  })

  it('list は --wiki-page-id / --meeting-id をどちらも任意で持つ（どちらか片方は実行時に確かめる）', () => {
    const list = vote.subcommands!.find((s) => s.name === 'list')!
    const wikiPageId = list.options.find((o) => o.param === 'wikiPageId')!
    const meetingId = list.options.find((o) => o.param === 'meetingId')!
    expect(wikiPageId.required).toBeFalsy()
    expect(meetingId.required).toBeFalsy()
  })

  it('show / cast は --poll-id が必須', () => {
    const show = vote.subcommands!.find((s) => s.name === 'show')!
    const cast = vote.subcommands!.find((s) => s.name === 'cast')!
    expect(show.options.find((o) => o.param === 'pollId')!.required).toBe(true)
    expect(cast.options.find((o) => o.param === 'pollId')!.required).toBe(true)
  })

  it('cast の --choice は ok/ng/hold/none から選び、必須', () => {
    const cast = vote.subcommands!.find((s) => s.name === 'cast')!
    const choice = cast.options.find((o) => o.param === 'choice')!
    expect(choice.choices).toEqual(['ok', 'ng', 'hold', 'none'])
    expect(choice.required).toBe(true)
  })
})

/**
 * 営業データ（CRM）を SF 形式で読む・1 件ずつ書く CLI（PR10a 読む・PR11 書く）。
 * 道具側が checkAuth のあとに必ず crm_authorize を通す。まとめて書く入口（bulk・配列）は無い。
 */
describe('cli-manifest: crm（営業データを読む・書く）', () => {
  const manifest = getManifest()
  const crm = manifest.commands.find((c) => c.name === 'crm')!

  it('describe / query / upsert / convert-lead / delete が、それぞれの道具を呼ぶ', () => {
    expect(crm.subcommands!.map((s) => s.name)).toEqual(['describe', 'query', 'upsert', 'convert-lead', 'delete'])
    const toolOf = (name: string) => crm.subcommands!.find((s) => s.name === name)!.tool
    expect(toolOf('describe')).toBe('crm_describe')
    expect(toolOf('query')).toBe('crm_query')
    expect(toolOf('upsert')).toBe('crm_upsert')
    expect(toolOf('convert-lead')).toBe('crm_convert_lead')
    expect(toolOf('delete')).toBe('crm_delete')
  })

  it('upsert は --object と --record（JSON 1 件）が必須。convert-lead は --lead-id が必須', () => {
    const upsert = crm.subcommands!.find((s) => s.name === 'upsert')!
    expect(upsert.options.find((o) => o.param === 'object')!.required).toBe(true)
    const record = upsert.options.find((o) => o.param === 'record')!
    expect(record.required).toBe(true)
    expect(record.type).toBe('json')
    const convert = crm.subcommands!.find((s) => s.name === 'convert-lead')!
    expect(convert.options.find((o) => o.param === 'leadId')!.required).toBe(true)
  })

  it('delete は既定が下見。実行は --no-dry-run と --confirm-token（ID は 1 件）', () => {
    const del = crm.subcommands!.find((s) => s.name === 'delete')!
    const dry = del.options.find((o) => o.param === 'dryRun')!
    expect(dry.type).toBe('negatable')
    expect(dry.flags).toBe('--no-dry-run')
    expect(del.options.find((o) => o.param === 'confirmToken')!.dependsOn).toBe('no-dry-run')
    const id = del.options.find((o) => o.param === 'id')!
    expect(id.required).toBe(true)
    expect(id.type).toBeUndefined()
  })

  it('まとめて書く入口（bulk・複数 ID・ファイル）は無い', () => {
    for (const sub of crm.subcommands!) {
      for (const o of sub.options) {
        expect(o.flags).not.toMatch(/bulk|batch|--ids|--records|--file/i)
        // 複数の値を取るのは query の --fields だけ（書く道具は 1 件ずつ）
        if (sub.name !== 'query') expect(o.type).not.toBe('string[]')
      }
    }
  })

  it('どれも -s（space）を解決する（spaceId は必須の入力）', () => {
    for (const sub of crm.subcommands!) {
      const space = sub.options.find((o) => o.param === 'spaceId')!
      expect(space.resolve).toBe('spaceId')
    }
  })

  it('query は --object が必須で、--fields は複数・--conditions は JSON・--limit は整数', () => {
    const query = crm.subcommands!.find((s) => s.name === 'query')!
    expect(query.options.find((o) => o.param === 'object')!.required).toBe(true)
    expect(query.options.find((o) => o.param === 'fields')!.type).toBe('string[]')
    expect(query.options.find((o) => o.param === 'conditions')!.type).toBe('json')
    expect(query.options.find((o) => o.param === 'limit')!.type).toBe('int')
    expect(query.options.map((o) => o.param)).toEqual(
      expect.arrayContaining(['spaceId', 'object', 'fields', 'conditions', 'order', 'limit', 'cursor'])
    )
  })

  it('どの crm コマンドにも stdin・ファイルの入口（まとめてレコードを送る口）は無い', () => {
    for (const sub of crm.subcommands!) {
      expect(sub.stdinMode).toBeFalsy()
      expect(sub.uploadMode).toBeFalsy()
    }
  })
})

/**
 * 作ったあとの会議の題名・開催日時を直す（2026-11-11）。
 * 他の人の更新を消さないよう、minutes update と同じ --expected-updated-at を持つ。
 */
describe('cli-manifest: meeting update', () => {
  const manifest = getManifest()
  const meeting = manifest.commands.find((c) => c.name === 'meeting')!
  const update = () => meeting.subcommands!.find((s) => s.name === 'update')!

  it('meeting update が meeting_update を呼ぶ', () => {
    expect(update().tool).toBe('meeting_update')
  })

  it('--meeting-id 必須で、--title・--held-at・--expected-updated-at を持つ', () => {
    const byParam = Object.fromEntries(update().options.map((o) => [o.param, o]))
    expect(byParam.meetingId.required).toBe(true)
    expect(byParam.title.required).toBeFalsy()
    expect(byParam.heldAt.required).toBeFalsy()
    expect(byParam.expectedUpdatedAt.flags).toBe('--expected-updated-at <ts>')
    expect(byParam.spaceId).toBeDefined()
  })
})

/**
 * wiki create でフォルダを作る・親を指定して作る（2026-11-20）。
 * 画面の「新しいフォルダ」と同じ is_folder=true の行を CLI からも作れるようにする。
 */
describe('cli-manifest: wiki create --folder / --parent-page-id', () => {
  const manifest = getManifest()
  const wiki = manifest.commands.find((c) => c.name === 'wiki')!
  const create = () => wiki.subcommands!.find((s) => s.name === 'create')!

  it('--folder は値を取らないフラグで、folder に渡る', () => {
    const folder = create().options.find((o) => o.param === 'folder')!
    expect(folder.flags).toBe('--folder')
    expect(folder.type).toBe('bool')
  })

  it('--parent-page-id は任意で、parentPageId に渡る', () => {
    const parent = create().options.find((o) => o.param === 'parentPageId')!
    expect(parent.flags).toBe('--parent-page-id <id>')
    expect(parent.required).toBeFalsy()
  })

  it('使い方の例にフォルダ作成が載っている', () => {
    expect(create().examples!.some((e) => e.includes('--folder'))).toBe(true)
  })
})
