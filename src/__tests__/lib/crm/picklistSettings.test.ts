import { describe, it, expect } from 'vitest'
import {
  PICKLIST_KINDS,
  PICKLIST_KIND_LABELS,
  FORECAST_CATEGORIES,
  validatePicklistLabel,
  validatePicklistApiName,
  validateProbability,
  picklistErrorMessage,
  moveId,
  swapWithPartner,
  sortPicklistRows,
} from '@/lib/crm/picklistSettings'

describe('picklistSettings の定数', () => {
  it('3 つの表の種類に表示名がある', () => {
    expect(PICKLIST_KINDS).toEqual(['stage', 'lead_status', 'task_status'])
    expect(PICKLIST_KIND_LABELS.stage).toBe('商談のフェーズ')
    expect(PICKLIST_KIND_LABELS.lead_status).toBe('リードの状況')
    expect(PICKLIST_KIND_LABELS.task_status).toBe('ToDo の状況')
  })

  it('売上予測分類は DB の check と同じ 5 つ', () => {
    expect(FORECAST_CATEGORIES).toEqual(['Omitted', 'Pipeline', 'BestCase', 'Commit', 'Closed'])
  })
})

describe('validatePicklistLabel / validatePicklistApiName', () => {
  it('前後の空白を除いて 1〜80 文字なら通る', () => {
    expect(validatePicklistLabel('  提案  ')).toBeNull()
    expect(validatePicklistApiName('提案')).toBeNull()
    expect(validatePicklistLabel('あ'.repeat(80))).toBeNull()
  })

  it('空・空白だけ・81 文字以上は断る', () => {
    expect(validatePicklistLabel('')).toBe('表示名は 1〜80 文字にしてください')
    expect(validatePicklistLabel('   ')).toBe('表示名は 1〜80 文字にしてください')
    expect(validatePicklistLabel('あ'.repeat(81))).toBe('表示名は 1〜80 文字にしてください')
    expect(validatePicklistApiName('')).toBe('API 名は 1〜80 文字にしてください')
    expect(validatePicklistApiName('a'.repeat(81))).toBe('API 名は 1〜80 文字にしてください')
  })
})

describe('validateProbability', () => {
  it('0〜100 の整数だけ通る', () => {
    expect(validateProbability(0)).toBeNull()
    expect(validateProbability(100)).toBeNull()
    expect(validateProbability(-1)).toBe('確度は 0〜100 の整数にしてください')
    expect(validateProbability(101)).toBe('確度は 0〜100 の整数にしてください')
    expect(validateProbability(50.5)).toBe('確度は 0〜100 の整数にしてください')
    expect(validateProbability(Number.NaN)).toBe('確度は 0〜100 の整数にしてください')
  })
})

describe('picklistErrorMessage', () => {
  it('22023 / 23505 は picklist: の接頭辞を外して出す', () => {
    expect(picklistErrorMessage({ code: '22023', message: 'picklist: 既定は外せません。別のフェーズを既定にしてください' }, 'x')).toBe(
      '既定は外せません。別のフェーズを既定にしてください'
    )
    expect(picklistErrorMessage({ code: '23505', message: 'picklist: 「提案」は既にあります' }, 'x')).toBe('「提案」は既にあります')
  })

  it('接頭辞の無い 22023 は fallback、接頭辞の無い 23505 は重複の文', () => {
    expect(picklistErrorMessage({ code: '22023', message: 'crm_opportunities: stage 提案 is not active' }, '保存できませんでした')).toBe(
      '保存できませんでした'
    )
    expect(picklistErrorMessage({ code: '23505', message: 'duplicate key' }, 'x')).toBe('同じ API 名が既にあります')
  })

  it('40001（並びが変わっている）は picklist: の接頭辞を外して出す。接頭辞が無ければ読み込み直しの案内', () => {
    expect(
      picklistErrorMessage({ code: '40001', message: 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' }, 'x')
    ).toBe('ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください')
    expect(picklistErrorMessage({ code: '40001', message: 'could not serialize' }, 'x')).toBe(
      'ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください'
    )
  })

  it('42501 は権限、55P03（ロック待ちの時間切れ）は再試行の案内', () => {
    expect(picklistErrorMessage({ code: '42501', message: 'forbidden' }, 'x')).toBe('この操作の権限がありません')
    expect(picklistErrorMessage({ code: '55P03', message: 'lock timeout' }, 'x')).toBe('ほかの操作と重なりました。少し待ってからもう一度お試しください')
  })

  it('それ以外・オブジェクトでないものは fallback', () => {
    expect(picklistErrorMessage({ code: 'XX000', message: 'boom' }, '保存できませんでした')).toBe('保存できませんでした')
    expect(picklistErrorMessage(null, 'f')).toBe('f')
    expect(picklistErrorMessage('str', 'f')).toBe('f')
  })
})

describe('moveId', () => {
  it('1 つ上へ・下へ動かした id の並びを返す', () => {
    expect(moveId(['a', 'b', 'c'], 'b', 'up')).toEqual(['b', 'a', 'c'])
    expect(moveId(['a', 'b', 'c'], 'b', 'down')).toEqual(['a', 'c', 'b'])
  })

  it('端・知らない id は null（何もしない）', () => {
    expect(moveId(['a', 'b'], 'a', 'up')).toBeNull()
    expect(moveId(['a', 'b'], 'b', 'down')).toBeNull()
    expect(moveId(['a', 'b'], 'z', 'up')).toBeNull()
  })

  it('元の配列を書き換えない', () => {
    const ids = ['a', 'b']
    moveId(ids, 'b', 'up')
    expect(ids).toEqual(['a', 'b'])
  })
})

describe('swapWithPartner', () => {
  it('押した時点の隣（partner）が今も隣り合っていれば、その 2 行を入れ替える', () => {
    expect(swapWithPartner(['a', 'b', 'c'], 'b', 'a', 'up')).toEqual(['b', 'a', 'c'])
    expect(swapWithPartner(['a', 'b', 'c'], 'b', 'c', 'down')).toEqual(['a', 'c', 'b'])
  })

  it('別の人が並べ替えて partner が離れた・向きが逆になったときは null（別の行と入れ替えない）', () => {
    // 画面は A,B,C,D で「B を下へ」（相手は C）。DB は A,C,B,D になっていた
    expect(swapWithPartner(['a', 'c', 'b', 'd'], 'b', 'c', 'down')).toBeNull()
    expect(swapWithPartner(['a', 'b', 'x', 'c'], 'b', 'c', 'down')).toBeNull()
  })

  it('端・知らない id は null', () => {
    expect(swapWithPartner(['a', 'b'], 'a', 'b', 'up')).toBeNull()
    expect(swapWithPartner(['a', 'b'], 'z', 'a', 'up')).toBeNull()
  })

  it('元の配列を書き換えない', () => {
    const ids = ['a', 'b']
    swapWithPartner(ids, 'b', 'a', 'up')
    expect(ids).toEqual(['a', 'b'])
  })
})

describe('sortPicklistRows', () => {
  it('sort_order 順に並べ、元の配列は変えない', () => {
    const rows = [
      { sort_order: 2, api_name: 'b' },
      { sort_order: 1, api_name: 'z' },
      { sort_order: 3, api_name: 'a' },
    ]
    expect(sortPicklistRows(rows).map((r) => r.api_name)).toEqual(['z', 'b', 'a'])
    expect(rows[0].api_name).toBe('b')
  })

  it('同じ順位の行は、受け取った順を保つ（DB の order by sort_order, api_name の並びを画面で入れ替えない）', () => {
    // 'B' < 'a'（DB の照合順序によっては逆になる）。受け取った順のままであること
    const rows = [
      { sort_order: 1, api_name: 'B' },
      { sort_order: 1, api_name: 'a' },
      { sort_order: 1, api_name: 'C' },
      { sort_order: 0, api_name: 'z' },
    ]
    expect(sortPicklistRows(rows).map((r) => r.api_name)).toEqual(['z', 'B', 'a', 'C'])
    const reversed = [...rows].reverse()
    expect(sortPicklistRows(reversed).map((r) => r.api_name)).toEqual(['z', 'C', 'a', 'B'])
  })
})
