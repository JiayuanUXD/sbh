import { describe, expect, it } from 'vitest'

import { FLOOR_INQUIRY_TEXT, toPublicFloor } from '@/domain/public-catalog/public-floor'

const label = (floor: unknown, total: unknown = 30) => toPublicFloor(floor, total).label

/** OPT-130：精确楼层不出公开 DTO，只给低 / 中 / 高层。 */
describe('toPublicFloor', () => {
  it('按总楼层三等分，边界归低档', () => {
    expect([1, 10, 11, 20, 21, 30].map((n) => label(String(n)))).toEqual([
      '低层', '低层', '中层', '中层', '高层', '高层',
    ])
    expect(label('6', 6)).toBe('高层')
  })

  it.each(['18', '18F', '18f', '18层', '18 楼', '第18层', '１８层'])('认得「%s」这种写法', (raw) => {
    expect(label(raw)).toBe('中层')
  })

  it('区间：同档写一个，跨档写两端；顺序写反也一样', () => {
    expect(label('12-15层')).toBe('中层')
    expect(label('9~12')).toBe('低层–中层')
    expect(label('5F至25F')).toBe('低层–高层')
    expect(label('12-9')).toBe('低层–中层')
  })

  it.each([
    ['高区', '高层'], ['中区', '中层'], ['低区', '低层'], ['高层', '高层'], ['高楼层', '高层'], ['中', '中层'],
    ['顶层', '高层'], ['底层', '低层'], ['独栋', '独栋'], ['整栋', '整栋'], ['整层', '整层'],
  ])('本来就不精确的「%s」→「%s」，不需要总楼层', (raw, expected) => {
    expect(label(raw, null)).toBe(expected)
  })

  it.each(['B1', 'b2层', '-1', '负2层', '负一层', '地下1层', '地下室', '地下'])('「%s」只说地下', (raw) => {
    expect(label(raw, null)).toBe('地下')
  })

  it.each([
    ['缺总楼层', '18', null], ['总高不足 6 层', '3', 5], ['楼层大于总楼层', '40', 30],
    ['区间上端超出', '20-40', 30], ['0 层', '0', 30], ['总楼层非法', '18', Number.NaN],
    ['认不出的写法', '12层/共30层', 30], ['中文数字', '十二层', 30], ['带备注', '共享办公楼层（以现场为准）', 30],
    ['混写', '高层18楼', 30], ['多个楼层', '3,5,8', 30],
  ])('%s：不给楼层，标记为需咨询', (_name, raw, total) => {
    expect(toPublicFloor(raw, total)).toEqual({ label: null, inquire: true })
  })

  it.each([null, undefined, '', '  '])('没填（%s）：不给楼层，也不引导咨询', (raw) => {
    expect(toPublicFloor(raw, 30)).toEqual({ label: null, inquire: false })
  })

  it('任何输入都不会把数字带出去', () => {
    const inputs = ['18', '18F', '9-12', 'B2', '高层18楼', '12/30', '第18层', '顶层32F', '独栋3层', 18]
    for (const raw of inputs) {
      for (const total of [30, 5, null]) expect(label(raw, total) ?? '').not.toMatch(/\d/)
    }
    expect(FLOOR_INQUIRY_TEXT).not.toMatch(/\d/)
  })
})
