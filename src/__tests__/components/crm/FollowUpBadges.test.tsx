import React from 'react'
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { FollowUpBadges } from '@/components/crm/FollowUpBadges'

/** 商談の抜け漏れの注意表示。文言は Portal と同じ。色だけに頼らず文言を必ず併記する */

describe('FollowUpBadges', () => {
  it('抜け漏れが無ければ何も出さない', () => {
    const { container } = render(<FollowUpBadges issues={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('Portal と同じ文言を、渡した順に出す', () => {
    render(<FollowUpBadges issues={['overdue_task', 'no_next_task', 'close_date_passed']} />)
    const list = screen.getByRole('list', { name: '対応の注意点' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '期限切れのToDoあり',
      '次のToDoが未設定',
      '完了予定日を過ぎています',
    ])
  })
})
