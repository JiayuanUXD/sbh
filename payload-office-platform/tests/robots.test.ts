import { describe, expect, it } from 'vitest'

import robots from '@/app/robots'
import {
  COMMERCIAL_BOT_USER_AGENTS,
  CRAWL_TRAP_QUERY_PARAMS,
} from '@/lib/bot-guard/crawl-trap'

describe('robots.ts 爬虫陷阱与商业爬虫收口', () => {
  it('返回数组规则：全站默认放行规范页并屏蔽筛选参数，商业/AI 爬虫整站禁抓', () => {
    const out = robots()
    expect(out.sitemap).toMatch(/\/sitemap\.xml$/)
    expect(Array.isArray(out.rules)).toBe(true)

    const rules = Array.isArray(out.rules) ? out.rules : [out.rules]
    const wildcard = rules.find((r) => r.userAgent === '*')
    expect(wildcard).toBeDefined()
    expect(wildcard?.allow).toBe('/')

    const disallowed = Array.isArray(wildcard?.disallow)
      ? wildcard.disallow
      : wildcard?.disallow
        ? [wildcard.disallow]
        : []
    expect(disallowed).toContain('/api/')
    expect(disallowed).toContain('/dev-story')
    expect(disallowed).toContain('/admin')
    expect(disallowed).toContain('/*?*_rsc=')

    // 所有筛选组合参数都由单一事实源同步进 robots.txt
    for (const key of CRAWL_TRAP_QUERY_PARAMS) {
      expect(disallowed).toContain(`/*?*${key}=`)
    }
    // 常规分页不禁止（由 sitemap + canonical 治理）
    expect(disallowed).not.toContain('/*?*page=')

    const botRule = rules.find((r) => Array.isArray(r.userAgent))
    expect(botRule).toBeDefined()
    expect(botRule?.disallow).toBe('/')
    expect(botRule?.userAgent).toEqual([...COMMERCIAL_BOT_USER_AGENTS])

    // 绝不屏蔽正规搜索引擎
    const blockedAgents = (Array.isArray(botRule?.userAgent) ? botRule.userAgent : []).map((u) =>
      u.toLowerCase(),
    )
    for (const se of ['googlebot', 'baiduspider', 'bingbot', 'sogou', '360spider']) {
      expect(blockedAgents).not.toContain(se)
    }
  })
})
