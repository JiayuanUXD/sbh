import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseArticleFile } from '../scripts/lib/article-content'
import { runArticleChecks } from '../scripts/lib/news-check'
import {
  checkDailyEditorialRules,
  checkDistrictAttribution,
  checkSegmentMembers,
  parseNewsFacts,
} from '../scripts/lib/news-facts'

function makeArticle(overrides: Readonly<Record<string, string>> = {}, body?: string) {
  const meta: Record<string, string> = {
    slug: 'sample-daily',
    title: '打浦桥 1,444 条在租，同板块两栋楼单价差 75.7%',
    category: 'guide',
    excerpt: '打浦桥在租 1,444 条，中位数 4.42 元，前两栋楼占 52.4%，单价差 75.7%。按面积段拆分后仍低于黄浦整体，适合预算敏感团队对比。',
    seoTitle: '上海打浦桥写字楼租金：1,444 条拆解',
    seoDescription: '上海打浦桥写字楼在租 1,444 条挂牌拆解：中位数 4.42 元，对比黄浦区整体与前两栋供给大户，附面积段与月租估算。',
    coverAlt: '采光明亮的上海写字楼办公空间',
    ...overrides,
  }
  const fm = Object.entries(meta)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
  const para = '打浦桥板块在租挂牌主要集中在几栋核心大楼，选址前先拆开面积段与单栋报价，比直接看板块均值更不容易踩坑。'
  const defaultBody = `## 板块供给结构\n\n${Array.from({ length: 28 }, () => para).join('\n\n')}\n\n可结合 [黄浦区](/shanghai/area/huangpu) 与 [陆家嘴篇](/news/lujiazui) 对比。\n\n> 数据截至 2026 年 12 月 15 日 10:00，均为挂牌价而非成交价，仅供参考。\n`
  return parseArticleFile(`---\n${fm}\n---\n${body ?? defaultBody}`, 'sample-daily.md')
}

describe('parseNewsFacts', () => {
  it('支持标准 facts 对象与旧版 node_district / seg_members 扁平字段', () => {
    expect(
      parseNewsFacts(
        {
          facts: {
            nodeDistricts: { 浦江镇: '闵行区', 世博滨江: '浦东新区' },
            segments: { 黄浦六板块: ['打浦桥', '老西门'] },
          },
        },
        'numbers.json',
      ),
    ).toEqual({
      nodeDistricts: { 浦江镇: '闵行区', 世博滨江: '浦东新区' },
      segments: { 黄浦六板块: ['打浦桥', '老西门'] },
    })

    expect(
      parseNewsFacts(
        {
          node_district: '浦江镇=闵行区（按房源归属）; 世博滨江=浦东新区',
          seg_members: '中段=人民广场,南京西路,静安寺',
        },
        'numbers.json',
      ),
    ).toEqual({
      nodeDistricts: { 浦江镇: '闵行区', 世博滨江: '浦东新区' },
      segments: { 中段: ['人民广场', '南京西路', '静安寺'] },
    })
  })

  it('facts 结构非法时抛错', () => {
    expect(() => parseNewsFacts({ facts: [] }, 'n.json')).toThrow('facts 必须是 JSON 对象')
    expect(() => parseNewsFacts({ facts: { nodeDistricts: { 浦江镇: '' } } }, 'n.json')).toThrow('非空字符串')
    expect(() => parseNewsFacts({ facts: { segments: { 中段: '人民广场' } } }, 'n.json')).toThrow('字符串数组')
  })
})

describe('checkDistrictAttribution：行政区归属逐句核对', () => {
  const map = {
    浦江镇: '闵行区',
    世博滨江: '浦东新区',
    中港汇黄浦: '黄浦区',
    徐汇区: '徐汇区',
  }

  it('正确归属、节点自身含区名、以及区与区并列比较不误报', () => {
    const problems = checkDistrictAttribution(
      [
        { source: '正文', text: '浦江镇属于闵行区，世博滨江按房源归属算浦东新区。中港汇黄浦在黄浦区挂牌最多。徐汇区和嘉定区单价差明显。' },
      ],
      map,
    )
    expect(problems).toEqual([])
  })

  it('归属写错（浦江镇写成浦东、中港汇黄浦写成静安）直接拦下', () => {
    const problems = checkDistrictAttribution(
      [{ source: '正文第 2 块', text: '浦江镇在浦东边缘，中港汇黄浦位于静安区核心。' }],
      map,
    )
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('浦江镇')
    expect(problems[0]).toContain('闵行区')
    expect(problems[1]).toContain('中港汇黄浦')
    expect(problems[1]).toContain('黄浦区')
  })
})

describe('checkSegmentMembers：区段成员完整性', () => {
  it('全部出现时通过，漏掉任一节点报错', () => {
    const segments = { 黄浦六板块: ['打浦桥', '老西门', '外滩'] }
    expect(checkSegmentMembers([{ source: '正文', text: '黄浦六板块包括打浦桥、老西门和外滩。' }], segments)).toEqual([])
    const problems = checkSegmentMembers([{ source: '正文', text: '这里只写了打浦桥和外滩。' }], segments)
    expect(problems).toEqual(['区段「黄浦六板块」缺少成员：老西门'])
  })
})

describe('checkDailyEditorialRules：日更编辑与站内链接红线', () => {
  it('合规文章零问题', () => {
    expect(checkDailyEditorialRules(makeArticle(), { citySlug: 'shanghai' })).toEqual([])
  })

  it('正文超字数、seoTitle 缺城市名、禁用词/单破折号、违规链接、声明不全都会拦下', () => {
    const longPara = '这里是一段很长的测试文案用来把正文总字数顶过上限，方便验证日更文章的篇幅上限校验是否生效。'
    const body = `## 对比\n\n这栋楼是全网最划算的首选—值得看。详情见 [列表](/shanghai/listings?district=huangpu) 和 [首页](/shanghai)。\n\n${Array.from({ length: 45 }, () => longPara).join('\n\n')}\n\n> 数据来自平台，仅供参考。\n`
    const a = makeArticle({ seoTitle: '打浦桥写字楼租金拆解' }, body)
    const problems = checkDailyEditorialRules(a, { citySlug: 'shanghai' }).join('\n')
    expect(problems).toContain('超过日更上限 1800 字')
    expect(problems).toContain('seoTitle 缺少城市关键词「上海」')
    expect(problems).toContain('全网')
    expect(problems).toContain('最划算')
    expect(problems).toContain('首选')
    expect(problems).toContain('—')
    expect(problems).toContain('listings?district=')
    expect(problems).toContain('不在允许前缀内')
    expect(problems).toContain('数据截至、挂牌价')
  })

  it('客观统计词「最低」「最高」「最近」不被误杀', () => {
    const para = '板块挂牌价最低 3.10 元，最高 7.80 元，最近一月新上房源多在百平以上。'
    const body = `## 价格区间\n\n${Array.from({ length: 38 }, () => para).join('\n\n')}\n\n> 数据截至 2026 年 12 月 15 日 10:00，均为挂牌价，仅供参考。\n`
    expect(checkDailyEditorialRules(makeArticle({}, body), { citySlug: 'shanghai' })).toEqual([])
  })
})

describe('runArticleChecks：串联日更事实与编辑校验', () => {
  it('requireFacts 缺 facts.nodeDistricts 或行政区归属写错时均报错', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'))
    const numbersMissingFacts = path.join(tmp, 'no-facts.json')
    fs.writeFileSync(
      numbersMissingFacts,
      JSON.stringify({
        asOf: '2026-12-15T10:00:00.000Z',
        numbers: [
          { key: 'c', value: 1444, basis: '条数' },
          { key: 'm', value: 4.42, basis: '中位' },
          { key: 's', value: 52.4, basis: '占比' },
          { key: 'd', value: 75.7, basis: '差幅' },
        ],
      }),
    )
    const reportMissing = await runArticleChecks({
      article: makeArticle(),
      contentDir: tmp,
      numbersFile: numbersMissingFacts,
      maxAgeHours: 36,
      strict: false,
      requireFacts: true,
      now: new Date('2026-12-15T11:00:00.000Z'),
      remote: null,
    })
    expect(reportMissing.problems.join('\n')).toContain('缺少 facts.nodeDistricts')

    const numbersBadDistrict = path.join(tmp, 'bad-district.json')
    fs.writeFileSync(
      numbersBadDistrict,
      JSON.stringify({
        asOf: '2026-12-15T10:00:00.000Z',
        numbers: [
          { key: 'c', value: 1444, basis: '条数' },
          { key: 'm', value: 4.42, basis: '中位' },
          { key: 's', value: 52.4, basis: '占比' },
          { key: 'd', value: 75.7, basis: '差幅' },
        ],
        facts: {
          nodeDistricts: { 浦江镇: '闵行区' },
        },
      }),
    )
    const para = '打浦桥板块在租挂牌主要集中在几栋核心大楼，选址前先拆开面积段与单栋报价，比直接看板块均值更不容易踩坑。'
    const badBody = `## 对比\n\n浦江镇在浦东边缘，样本另算。\n\n${Array.from({ length: 28 }, () => para).join('\n\n')}\n\n> 数据截至 2026 年 12 月 15 日 10:00，挂牌价仅供参考。\n`
    const reportBad = await runArticleChecks({
      article: makeArticle({}, badBody),
      contentDir: tmp,
      numbersFile: numbersBadDistrict,
      maxAgeHours: 36,
      strict: false,
      requireFacts: true,
      now: new Date('2026-12-15T11:00:00.000Z'),
      remote: null,
    })
    expect(reportBad.problems.join('\n')).toContain('行政区归属冲突')
  })
})
