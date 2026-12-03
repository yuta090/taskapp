import { describe, expect, it } from 'vitest'
import {
  canManageCrm,
  isCrmEnabledForOrg,
  levelOf,
  nextLevelOnToggleRead,
  nextLevelOnToggleWrite,
  losesOwnWrite,
  isCrmCandidateOrgRole,
} from '@/lib/crm/access'

// 営業機能（CRM）の段階公開。許可リストの組織だけに設定の節と入口を出す。

const ORG = '11111111-1111-1111-1111-111111111111'
const OTHER = '22222222-2222-2222-2222-222222222222'

describe('許可リスト（isCrmEnabledForOrg）', () => {
  it('何も設定していなければ、どの組織でも使わない', () => {
    expect(isCrmEnabledForOrg(ORG, '')).toBe(false)
    expect(isCrmEnabledForOrg(ORG, '   ')).toBe(false)
  })

  it('並べた組織だけ使える', () => {
    expect(isCrmEnabledForOrg(ORG, ORG)).toBe(true)
    expect(isCrmEnabledForOrg(OTHER, ORG)).toBe(false)
  })

  it('カンマ区切りで複数並べられる。前後の空白と大文字小文字は無視する', () => {
    const raw = ` ${ORG.toUpperCase()} , ${OTHER} `
    expect(isCrmEnabledForOrg(ORG, raw)).toBe(true)
    expect(isCrmEnabledForOrg(OTHER, raw)).toBe(true)
  })

  it('組織IDが無いときは使わない', () => {
    expect(isCrmEnabledForOrg(null, ORG)).toBe(false)
    expect(isCrmEnabledForOrg(undefined, '*')).toBe(false)
    expect(isCrmEnabledForOrg('', '*')).toBe(false)
  })

  it('`*` を入れると全組織で使える', () => {
    expect(isCrmEnabledForOrg(ORG, '*')).toBe(true)
    expect(isCrmEnabledForOrg(OTHER, '*')).toBe(true)
  })
})

describe('チェックを付けられる人（canManageCrm）', () => {
  it('組織の owner / admin は付けられる（space の役割が無くても）', () => {
    expect(canManageCrm('owner', null)).toBe(true)
    expect(canManageCrm('admin', null)).toBe(true)
    expect(canManageCrm('owner', 'viewer')).toBe(true)
  })

  it('組織の member は、space の admin のときだけ付けられる', () => {
    expect(canManageCrm('member', 'admin')).toBe(true)
    expect(canManageCrm('member', 'editor')).toBe(false)
    expect(canManageCrm('member', 'viewer')).toBe(false)
    expect(canManageCrm('member', null)).toBe(false)
  })

  it('組織の client は、space の役割が admin でも付けられない', () => {
    expect(canManageCrm('client', 'admin')).toBe(false)
  })

  it('組織の役割が分からないとき・無いときは付けられない', () => {
    expect(canManageCrm(null, 'admin')).toBe(false)
    expect(canManageCrm(undefined, 'admin')).toBe(false)
  })
})

describe('チェックの付け外し', () => {
  it('行が無ければ none・行があれば can_write で read / write', () => {
    expect(levelOf(undefined)).toBe('none')
    expect(levelOf(null)).toBe('none')
    expect(levelOf({ can_write: false })).toBe('read')
    expect(levelOf({ can_write: true })).toBe('write')
  })

  it('「見る」を押す: なし→見る、見る→なし、編集→なし（行を消す）', () => {
    expect(nextLevelOnToggleRead('none')).toBe('read')
    expect(nextLevelOnToggleRead('read')).toBe('none')
    expect(nextLevelOnToggleRead('write')).toBe('none')
  })

  it('「編集」を押す: 付けると見るも付く。外すと見るだけに戻る', () => {
    expect(nextLevelOnToggleWrite('none')).toBe('write')
    expect(nextLevelOnToggleWrite('read')).toBe('write')
    expect(nextLevelOnToggleWrite('write')).toBe('read')
  })

  it('自分の編集が無くなる変更だけを見分ける', () => {
    expect(losesOwnWrite('write', 'read')).toBe(true)
    expect(losesOwnWrite('write', 'none')).toBe(true)
    expect(losesOwnWrite('read', 'none')).toBe(false)
    expect(losesOwnWrite('none', 'write')).toBe(false)
    expect(losesOwnWrite('write', 'write')).toBe(false)
  })
})

describe('一覧に出せる人（isCrmCandidateOrgRole）', () => {
  it('組織の owner / admin / member だけ。client は出さない', () => {
    expect(isCrmCandidateOrgRole('owner')).toBe(true)
    expect(isCrmCandidateOrgRole('admin')).toBe(true)
    expect(isCrmCandidateOrgRole('member')).toBe(true)
    expect(isCrmCandidateOrgRole('client')).toBe(false)
    expect(isCrmCandidateOrgRole(null)).toBe(false)
  })
})
