import { describe, expect, it } from 'vitest'
import { decodeCsvBytes, parseCsv } from '@/lib/crm/csv'

describe('parseCsv', () => {
  it('カンマ区切りを行と列に分ける', () => {
    expect(parseCsv('a,b,c\n1,2,3\n')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ])
  })

  it('CRLF も LF も同じに読む', () => {
    expect(parseCsv('a,b\r\n1,2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseCsv('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })

  it('引用符で囲んだセルの中のカンマ・改行・"" を、そのまま 1 つのセルにする', () => {
    expect(parseCsv('名前,メモ\n"山田, 太郎","1 行目\n2 行目"\n"彼は""はい""と言った",x')).toEqual([
      ['名前', 'メモ'],
      ['山田, 太郎', '1 行目\n2 行目'],
      ['彼は"はい"と言った', 'x'],
    ])
  })

  it('空のセルを空文字で返す', () => {
    expect(parseCsv('a,,c\n,,')).toEqual([
      ['a', '', 'c'],
      ['', '', ''],
    ])
  })

  it('末尾の空行は行にしない（途中の空行は残す）', () => {
    expect(parseCsv('a\n1\n\n\n')).toEqual([['a'], ['1']])
    expect(parseCsv('a\n\n1\n')).toEqual([['a'], [''], ['1']])
  })

  it('空の入力は 0 行', () => {
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('\n')).toEqual([])
  })

  it('先頭の BOM は外す', () => {
    expect(parseCsv('﻿Id,Name\n1,a')).toEqual([
      ['Id', 'Name'],
      ['1', 'a'],
    ])
  })

  it('閉じていない引用符は、最後までを 1 つのセルとして読む', () => {
    expect(parseCsv('a,"b\nc')).toEqual([['a', 'b\nc']])
  })

  it('閉じ引用符のあとの引用符なしの文字も、セルの中身として残す', () => {
    expect(parseCsv('"a"b,c')).toEqual([['ab', 'c']])
  })

  it('末尾が引用符で閉じたセルのあとに改行がなくても読める', () => {
    expect(parseCsv('a,"b"')).toEqual([['a', 'b']])
  })

  it('maxRows を渡すと、その行数で読むのをやめる（大きいファイルで画面を止めない）', () => {
    const input = ['h', '1', '2', '3', '4'].join('\n')
    expect(parseCsv(input, { maxRows: 3 })).toEqual([['h'], ['1'], ['2']])
    expect(parseCsv(input, { maxRows: 10 })).toEqual([['h'], ['1'], ['2'], ['3'], ['4']])
  })

  it('maxRows で止めるとき、引用符の中の改行では止めない', () => {
    expect(parseCsv('h\n"a\nb"\nc', { maxRows: 2 })).toEqual([['h'], ['a\nb']])
  })
})

describe('decodeCsvBytes', () => {
  it('UTF-8 を読む', () => {
    const bytes = new TextEncoder().encode('取引先,Name\n')
    expect(decodeCsvBytes(bytes)).toEqual({ text: '取引先,Name\n', encoding: 'utf-8' })
  })

  it('BOM 付き UTF-8 は BOM を外して読む', () => {
    const body = new TextEncoder().encode('取引先')
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...body])
    expect(decodeCsvBytes(bytes)).toEqual({ text: '取引先', encoding: 'utf-8' })
  })

  it('UTF-8 として読めなければ Shift_JIS で読む（「取引先」を直書きのバイト列で）', () => {
    const bytes = new Uint8Array([0x8e, 0xe6, 0x88, 0xf8, 0x90, 0xe6])
    expect(decodeCsvBytes(bytes)).toEqual({ text: '取引先', encoding: 'shift_jis' })
  })

  it('Shift_JIS の CSV（見出し + 改行 + 値）を行に分けられる', () => {
    // 「取引先名」「株式会社」+ ASCII の区切り
    const bytes = new Uint8Array([0x8e, 0xe6, 0x88, 0xf8, 0x90, 0xe6, 0x96, 0xbc, 0x0d, 0x0a, 0x8a, 0x94, 0x8e, 0xae, 0x89, 0xef, 0x8e, 0xd0, 0x0d, 0x0a])
    const { text, encoding } = decodeCsvBytes(bytes)
    expect(encoding).toBe('shift_jis')
    expect(parseCsv(text)).toEqual([['取引先名'], ['株式会社']])
  })

  it('空のファイルは空の文字列', () => {
    expect(decodeCsvBytes(new Uint8Array([]))).toEqual({ text: '', encoding: 'utf-8' })
  })
})
