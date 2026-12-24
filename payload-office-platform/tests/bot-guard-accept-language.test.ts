import { describe, expect, it } from 'vitest'

import { declaresOnlyNonChinese } from '../src/lib/bot-guard/accept-language'

describe('declaresOnlyNonChinese', () => {
  it.each([
    ['en-US,en;q=0.9'],
    ['en'],
    ['ja-JP,ja;q=0.9,en;q=0.8'],
    ['*'],
    // 只认语言主标签，不被子串骗过
    ['en-zh'],
    ['zhx'],
  ])('声明了语言且不含中文：%s → true', (header) => {
    expect(declaresOnlyNonChinese(header)).toBe(true)
  })

  it.each([
    ['zh-CN,zh;q=0.9'],
    ['zh'],
    ['zh-Hans-CN'],
    ['ZH-tw'],
    // 英文界面、但把中文列为备选的真实用户
    ['en-US,en;q=0.9,zh-CN;q=0.8'],
    ['en-US, zh;q=0.5'],
    ['yue-HK'],
    ['cmn-Hans-CN'],
  ])('含中文：%s → false', (header) => {
    expect(declaresOnlyNonChinese(header)).toBe(false)
  })

  it.each([[null], [''], ['  '], [' , ']])('没有声明语言（%j）→ false，交给限速与并发上限处理', (header) => {
    expect(declaresOnlyNonChinese(header)).toBe(false)
  })
})
