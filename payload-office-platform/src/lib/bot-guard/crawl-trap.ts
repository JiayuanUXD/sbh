/**
 * 爬虫陷阱参数与非搜索引擎高频商业 / AI 爬虫的单一事实源。
 *
 * 同时供以下三处消费，避免名单漂移：
 *   1. `src/app/robots.ts`（告知合规爬虫不要抓筛选组合页，并整站禁抓商业/AI 爬虫）
 *   2. `src/lib/bot-guard/user-agent.ts`（对无视 robots.txt 的商业/AI 爬虫在 proxy 层直接 403）
 *   3. `src/lib/bot-guard/path-class.ts`（把带筛选组合参数的页面划入更严格的 `page-filter` 限速桶）
 *
 * 绝不列入正规搜索引擎（Googlebot / Baiduspider / Bingbot / Sogou / 360Spider 等）。
 */

export const COMMERCIAL_BOT_USER_AGENTS = [
  'ShapBot',
  'Amazonbot',
  'SemrushBot',
  'PerplexityBot',
  'GPTBot',
  'meta-webindexer',
  'meta-externalagent',
  'crawl-frontier-feed',
  'AhrefsBot',
  'Bytespider',
  'ClaudeBot',
  'CCBot',
  'DotBot',
  'MJ12bot',
  'BLEXBot',
  'DataForSeoBot',
  'PetalBot',
  'Barkrowler',
] as const

/**
 * 会制造组合爆炸的筛选 / 排序 / 视图 / 搜索查询参数。
 *
 * 注意：
 *   - 不包含 `page`（常规分页由 canonical + MAX_PUBLIC_PAGE 治理）；
 *   - 不包含 `_rsc`（Next.js 正常前端路由导航也会带 `?_rsc=`，只在 robots.ts 里单独屏蔽，
 *     不把正常 SPA 导航误划入 `page-filter`）。
 */
export const CRAWL_TRAP_QUERY_PARAMS = [
  'availableBefore',
  'areaMin',
  'areaMax',
  'priceMin',
  'priceMax',
  'priceUnit',
  'sort',
  'view',
  'leasableAreaMin',
  'leasableAreaMax',
  'completedAfter',
  'onlyWithStock',
  'group',
  'decorationStatus',
  'district',
  'businessArea',
  'metro',
  'metroLine',
  'grade',
  'type',
  'q',
] as const

const CRAWL_TRAP_PARAM_SET: ReadonlySet<string> = new Set(CRAWL_TRAP_QUERY_PARAMS)

/** 判断 URL 查询串（可带前导 `?`）是否包含任一组合筛选参数。 */
export function hasCrawlTrapQuery(search: string | null | undefined): boolean {
  if (!search) return false
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (raw === '') return false
  const params = new URLSearchParams(raw)
  for (const key of params.keys()) {
    if (CRAWL_TRAP_PARAM_SET.has(key)) return true
  }
  return false
}
