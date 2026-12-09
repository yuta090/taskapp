import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { groupCompanies } from '@/lib/crm/crossAccounts'

// 行高が変わる（詳細を開く）ときの位置を、本物の仮想化（@tanstack/react-virtual）で確かめる。
// jsdom には高さが無いので、offsetHeight（仮想化が行を測る値）と ResizeObserver をここで差し替える

const mocks = vi.hoisted(() => ({
  cross: vi.fn(),
  details: vi.fn(),
}))

vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))
vi.mock('@/lib/hooks/useCrmCrossAccounts', () => ({
  useCrmCrossAccounts: (...a: unknown[]) => mocks.cross(...a),
  useCrmCompanyDetails: (...a: unknown[]) => mocks.details(...a),
}))

import { CrossAccountsClient } from '@/app/(internal)/[orgId]/crm/accounts/CrossAccountsClient'

const ROW_CLOSED = 44
const ROW_OPEN = 200

/** 行（li）の高さ。開いている行（aria-expanded=true のボタンを含む）は高い */
function rowHeight(li: HTMLElement) {
  return li.querySelector('button[aria-expanded="true"]') ? ROW_OPEN : ROW_CLOSED
}

type RoEntry = { target: Element; borderBoxSize: Array<{ inlineSize: number; blockSize: number }> }
let roCallbacks: Array<(entries: RoEntry[]) => void> = []
let roTargets = new Set<Element>()

class FakeResizeObserver {
  constructor(cb: (entries: RoEntry[]) => void) {
    roCallbacks.push(cb)
  }
  observe(target: Element) {
    roTargets.add(target)
  }
  unobserve(target: Element) {
    roTargets.delete(target)
  }
  disconnect() {}
}

/** 描いている行の高さを、いまの表示から測り直して仮想化に伝える（ブラウザの ResizeObserver の代わり） */
async function notifyResize() {
  await act(async () => {
    const entries = Array.from(roTargets)
      .filter((el) => el.isConnected && el.tagName === 'LI')
      .map((el) => ({ target: el, borderBoxSize: [{ inlineSize: 800, blockSize: rowHeight(el as HTMLElement) }] }))
    roCallbacks.forEach((cb) => cb(entries))
  })
}

const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
const originalRo = (window as unknown as { ResizeObserver?: unknown }).ResizeObserver

beforeEach(() => {
  vi.clearAllMocks()
  roCallbacks = []
  roTargets = new Set()
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.tagName === 'LI' ? rowHeight(this) : 600
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 })
  ;(window as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver

  const companies = groupCompanies([
    {
      spaceId: 's1',
      spaceName: '営業A',
      accounts: [
        { id: 'a1', name: 'アルファ商事', corporate_number: '1111111111111', archived_at: null },
        { id: 'a2', name: 'ベータ工業', corporate_number: '2222222222222', archived_at: null },
        { id: 'a3', name: 'ガンマ物産', corporate_number: '3333333333333', archived_at: null },
      ],
    },
  ])
  mocks.cross.mockReturnValue({ status: 'ready', companies, hasError: false, isLoadingMore: false, truncated: false, spaceCount: 1, mineStatus: 'confirmed', retry: vi.fn() })
  mocks.details.mockReturnValue(
    new Map([
      [
        's1',
        {
          opportunities: [],
          openActivities: [],
          opportunitiesTruncated: false,
          openActivitiesTruncated: false,
          isPending: false,
          opportunitiesPending: false,
          todosPending: false,
          isError: false,
        },
      ],
    ])
  )
})

afterEach(() => {
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth)
  else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
  ;(window as unknown as { ResizeObserver?: unknown }).ResizeObserver = originalRo
})

const topOf = (li: HTMLElement) => Number(/translateY\((-?\d+(?:\.\d+)?)px\)/.exec(li.style.transform)?.[1])

describe('CrossAccountsClient — 行の高さが変わったときの位置（本物の仮想化）', () => {
  it('詳細を開いて行高が 44→200px になると、後続の行の位置が下がり、前の行と重ならない', async () => {
    render(<CrossAccountsClient orgId="org1" />)
    let rows = screen.getAllByTestId('crm-cross-company')
    expect(rows).toHaveLength(3)
    await notifyResize()
    rows = screen.getAllByTestId('crm-cross-company')
    expect(rows.map(topOf)).toEqual([0, ROW_CLOSED, ROW_CLOSED * 2])

    fireEvent.click(within(rows[0]).getByRole('button', { name: /アルファ商事|ベータ工業|ガンマ物産/ }))
    await notifyResize()

    rows = screen.getAllByTestId('crm-cross-company')
    const tops = rows.map(topOf)
    // 開いた行の次は、開いた行の高さぶん下がる。その次も同じだけ下がる
    expect(tops[1]).toBe(tops[0] + ROW_OPEN)
    expect(tops[2]).toBe(tops[1] + ROW_CLOSED)
    // どの行も、前の行の下端より上には来ない（重ならない）
    for (let i = 1; i < tops.length; i++) {
      expect(tops[i]).toBeGreaterThanOrEqual(tops[i - 1] + (i - 1 === 0 ? ROW_OPEN : ROW_CLOSED))
    }
  })
})
