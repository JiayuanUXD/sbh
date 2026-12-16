import { BUILDING_GRADE_SCHEMA_VERSION } from '@/domain/supply/building-grade'
import { unstable_cache } from 'next/cache'
import { getPayload } from 'payload'

import config from '@/payload.config'
import { buildSearchVocabulary, groupAliasRows, type AliasRow } from '@/domain/search/vocabulary-build'
import {
  resolveVocabularyTerm,
  type SearchVocabulary,
  type VocabularyEntry,
} from '@/domain/search/vocabulary'
import { escapeLikePattern, normalizeSearchQuery, type NormalizedQuery } from '@/domain/search/normalize'
import { dropSubsumedTerms, expandSearchTerms } from '@/domain/search/expand'
import { mergeAdjacentTerms } from '@/domain/search/merge-terms'
import { segmentSearchTerms } from '@/domain/search/segment'
import { suggestTypoCorrections } from '@/domain/search/typo'
import { isTooShortQuery } from '@/domain/search/short-query'
import { resolveSiteSearchQuery } from '@/domain/search/resolve-query'
import type { SearchIntent } from '@/domain/search/intent'
import { relaxQuery } from '@/domain/search/relax'
import { buildListingPageQuery } from '@/domain/public-catalog/listing-query-sql'
import {
  buildSearchVocabularyQuery,
  type SearchVocabularyRow,
} from '@/domain/public-catalog/search-vocabulary-sql'
import { getAreaLandingIndex, getAreaLandingPage } from '@/domain/public-catalog/area-landing-facade'
import { rotationBucket } from '@/domain/public-catalog/rotation'

import {
  ARTICLES_CATEGORY_TAG as PUBLIC_ARTICLES_CATEGORY_TAG,
  BUILDINGS_CATEGORY_TAG,
  LISTINGS_CATEGORY_TAG,
  buildBuildingCanonicalParams,
  collectListingScanPages,
  assembleListingSearchResult,
  buildCanonicalSearchParams,
  buildListingScanCacheKey,
  buildPagination,
  buildingsCityTag,
  createSearchContext,
  facetsTag,
  hydrateListingCards,
  getArticleBySlug,
  getBuildingBySlug,
  getBuildingDetail,
  getDetailRecommendations,
  getHomepage,
  getListingBySlug,
  getListingDistrictOptions,
  getListingPageSelection,
  getSearchFacets,
  getPageBySlug,
  getPlatformHomepageStats,
  getRelatedBuildings,
  getRelatedListings,
  homeTag,
  listPublishedArticles,
  listPublishedPages,
  listingsCityTag,
  omitListingSearchDimensions,
  scanListingsPage,
  searchBuildingsFiltered,
  searchBuildingsPage,
  searchListingsSitemapPage,
  toScanInput,
  type BuildingSearchInput,
  type HomepageStats,
  type ListingCardViewModel,
  type ListingScanRow,
  type ListingSearchDimension,
  type ListingSearchInput,
  type SearchFacets,
} from '@/domain/public-catalog'

const PAGES_CATEGORY_TAG = 'public:pages'
export const ARTICLES_CATEGORY_TAG = PUBLIC_ARTICLES_CATEGORY_TAG

/** 前台频道：租赁或出售。两者共用查询与组件，只是作用域不同。 */
export type SearchChannel = 'lease' | 'sale'

function canonicalCitySlug(citySlug: string): string {
  return createSearchContext(citySlug).city
}

/**
 * 同一时刻、同一缓存键的重查询合并成一个 promise（in-flight coalescing）。
 *
 * ## 为什么 `unstable_cache` 自己不做这件事（读源码确认，不是推测）
 *
 * `node_modules/next/dist/server/web/spec-extension/unstable-cache.js`：
 * `workStore.pendingRevalidates` 只守住「命中但已过期→后台重算」与「未命中→写回」
 * 两条路径；**未命中本身是无条件执行回调的**。于是 N 个并发的同 key miss 会各跑
 * 一次回调。列表路由是 `force-dynamic`，`q` 又是自由文本（缓存键空间无上界），
 * 冷未命中是常态而非罕见：编排层一次 fan-out 三份 facet，冷路径上就是三次
 * `adapter.findEffectiveListings`（不分页、`depth: 2`、水合商户关系——OPT-031
 * 认定的 sitemap 70 秒超时源头）打向共享 TencentDB。
 *
 * ## 为什么是这个形状，而不是 React `cache()`
 *
 * React `cache()` 也能做请求级去重，但它依赖渲染期的 async dispatcher：在本仓库
 * 的 vitest（node 环境、非 `react-server` 条件）里 `cache()` 恒为「无缓存」直通，
 * **去重行为无法被测试量到**，只能靠推理声称——而「靠推理声称缓存会命中」正是本次
 * 被推翻的那句注释。这里改用与运行时无关的纯 JS 合并表，冷路径查询次数可以在
 * `tests/opt036-facet-query-dedupe.test.ts` 里被数出来。
 *
 * ## 边界（都是刻意的）
 *
 *   - **结算即摘除**：不保留已完成的结果。留着等于在 `unstable_cache` 之外再造一层
 *     不受 `revalidate` / tag 管辖、永不失效的进程内缓存，后台改了数据前台刷不出来。
 *     因此这不是缓存，只是「别让同一个问题同时问 N 遍」。
 *   - **跨请求共享**：键是「城市 + 频道 + canonical」，结果与用户无关，两个并发请求
 *     共用同一次查询与 `unstable_cache` 给它们同一条缓存条目是同一件事，顺带挡住了
 *     缓存击穿（同一秒涌入的同 URL 请求只打一次库）。
 *   - **失败一起失败**：合并期间的错误对共享者一视同仁，与它们各自去查、各自撞上
 *     同一个故障没有区别；失败同样摘除，不会把一次抖动固化成常驻错误。
 */
const inFlightQueries = new Map<string, Promise<unknown>>()

function coalesceInFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inFlightQueries.get(key) as Promise<T> | undefined
  if (existing) return existing
  const pending = run()
  inFlightQueries.set(key, pending)
  const forget = () => {
    if (inFlightQueries.get(key) === pending) inFlightQueries.delete(key)
  }
  pending.then(forget, forget)
  return pending
}

/** Private factory memoization; callers only receive typed public wrappers. */
function memoizeByCity<T>(create: (citySlug: string) => T): (citySlug: string) => T {
  const cache = new Map<string, T>()
  return (citySlug) => {
    const existing = cache.get(citySlug)
    if (existing !== undefined) return existing
    const created = create(citySlug)
    cache.set(citySlug, created)
    return created
  }
}

/**
 * 供给条目的 tag 只声明它真正依赖的东西：类目 + 本城。
 *
 * 不挂 `SITEMAP_TAG`（OPT-111）：所有失效集合都会发送它，挂上就等于「任何一城的
 * 任何一次供给 / 资讯 / 内容页失效都清掉全部城市」。站点地图的聚合条目在
 * `sitemap-shards.ts` 里自己挂；Next 16 嵌套 `unstable_cache` 不向外层传 tag，
 * 所以只能由那两条聚合条目各自挂、由失效集合照发。守护：`tests/public-cache-tag-scope.test.ts`。
 */
function listingCacheTags(citySlug: string): string[] {
  return [
    LISTINGS_CATEGORY_TAG,
    listingsCityTag(citySlug),
    homeTag(citySlug),
  ]
}

function buildingCacheTags(citySlug: string): string[] {
  return [
    BUILDINGS_CATEGORY_TAG,
    buildingsCityTag(citySlug),
    homeTag(citySlug),
  ]
}

function mixedSupplyCacheTags(citySlug: string): string[] {
  return [...listingCacheTags(citySlug), ...buildingCacheTags(citySlug)]
}

const getCachedHomepageByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    // 首页主区块为租赁语境（精选房源、热门商圈、按类型浏览都按租金展示），
    // 「为什么选择我们」下方额外挂载独立的在售楼盘 / 在售房源两轨（在 getHomepage 内按 sale 口径单独查询）。
    //
    // `bucket` 参与缓存 key（unstable_cache 会把实参算进 key）：桶内洗牌的结果
    // 必须在同一天里稳定，否则 300s revalidate 一重算就换一批，变成 5 分钟一换。
    async (bucket: number) => {
      const start = Date.now()
      if (process.env.NODE_ENV === 'production') console.info('[public-catalog:home-cache]', JSON.stringify({ city: citySlug, bucket, phase: 'start' }))
      try {
        return await getHomepage(createSearchContext(citySlug, undefined, 'lease'), { bucket })
      } finally {
        if (process.env.NODE_ENV === 'production') console.info('[public-catalog:home-cache]', JSON.stringify({ city: citySlug, bucket, phase: 'end', elapsedMs: Date.now() - start }))
      }
    },
    ['homepage', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    {
      tags: [
        ...mixedSupplyCacheTags(citySlug),
        ARTICLES_CATEGORY_TAG,
        facetsTag(citySlug),
      ],
      revalidate: 300,
    },
  ),
)

export function getCachedHomepage(citySlug: string) {
  const city = canonicalCitySlug(citySlug)
  // 24h 桶号作为实参进 key：同一天命中同一条缓存；跨天自动换 key，顺序随之轮换。
  return getCachedHomepageByCity(city)(rotationBucket())
}

// 根页 `/`（平台入口）跨城汇总 stats：城市清单不固定（新城上线即变），不能像
// 其余 getCached* 那样用 memoizeByCity 按单城预建缓存条目，改为按「排序后的城市
// 清单」拼 key 直接缓存整份汇总结果——city 顺序不该影响缓存命中，故先排序再入 key。
const platformStatsCache = new Map<string, () => Promise<HomepageStats>>()

export function getCachedPlatformStats(citySlugs: readonly string[]): Promise<HomepageStats> {
  const key = [...new Set(citySlugs.map(canonicalCitySlug))].sort().join(',')
  let entry = platformStatsCache.get(key)
  if (!entry) {
    entry = unstable_cache(
      async () => getPlatformHomepageStats(key ? key.split(',') : []),
      ['platform-stats', key],
      {
        tags: key ? key.split(',').flatMap((slug) => mixedSupplyCacheTags(slug)) : [],
        revalidate: 300,
      },
    )
    platformStatsCache.set(key, entry)
  }
  return entry()
}

const getCachedListingBySlugByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (slug: string) => getListingBySlug(slug, createSearchContext(citySlug)),
    ['listing-by-slug', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: listingCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedListingBySlug(citySlug: string, slug: string) {
  const city = canonicalCitySlug(citySlug)
  return coalesceInFlight(
    ['listing-by-slug', city, slug].join(' '),
    () => getCachedListingBySlugByCity(city)(slug),
  )
}

const getCachedRelatedListingsByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (listingSlug: string, limit: number = 6) =>
      getRelatedListings(listingSlug, createSearchContext(citySlug), { limit }),
    ['related-listings', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: mixedSupplyCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedRelatedListings(
  citySlug: string,
  listingSlug: string,
  limit: number = 6,
) {
  const city = canonicalCitySlug(citySlug)
  return getCachedRelatedListingsByCity(city)(listingSlug, limit)
}

const getCachedDetailRecommendationsByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (listingSlug: string, limit: number = 6) =>
      // OPT-068：候选来自**已缓存**的整城扫描（与列表页同一条），不再为每个商圈 /
      // 行政区各打一次不分页 depth 2 查询——详情页冷开 2.8–4.1 秒的主因就在那里。
      getDetailRecommendations(listingSlug, createSearchContext(citySlug), {
        limit,
        scan: (input) => getCachedListingScan(citySlug, input, 'all'),
      }),
    ['detail-recommendations', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: mixedSupplyCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedDetailRecommendations(
  citySlug: string,
  listingSlug: string,
  limit: number = 6,
) {
  const city = canonicalCitySlug(citySlug)
  return getCachedDetailRecommendationsByCity(city)(listingSlug, limit)
}

const getCachedRelatedBuildingsByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (buildingSlug: string, limit: number = 6) =>
      getRelatedBuildings(buildingSlug, createSearchContext(citySlug), { limit }),
    ['related-buildings', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: mixedSupplyCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedRelatedBuildings(
  citySlug: string,
  buildingSlug: string,
  limit: number = 6,
) {
  const city = canonicalCitySlug(citySlug)
  return getCachedRelatedBuildingsByCity(city)(buildingSlug, limit)
}

// 未筛选版 getCachedSearchBuildings（曾包 domain searchBuildings）已在
// OPT-036 Task 13 删除：楼盘列表页自 Task 12 起全部走 getCachedSearchBuildingsFiltered，
// 保留这条无生产调用方的路径只会让「照着抄一个楼盘列表」的人重新绕回未筛选查询。

const getCachedSearchBuildingsFilteredByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    // canonicalQuery 只用于让不同筛选条件落进不同缓存条目（unstable_cache 按参数
    // 序列化派生 key），函数体内不直接使用——真正的筛选逻辑吃 input 本身。
    async (canonicalQuery: string, input: BuildingSearchInput) => {
      void canonicalQuery
      return searchBuildingsFiltered(input, createSearchContext(citySlug))
    },
    ['search-buildings-filtered', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    {
      tags: [...buildingCacheTags(citySlug), facetsTag(citySlug)],
      revalidate: 300,
    },
  ),
)

/**
 * 楼盘列表页筛选/排序/分页查询（OPT-036 Task 2）。
 *
 * 楼盘页整页只发这一次查询（没有 facet fan-out——候选清单与逐维度命中数由
 * `searchBuildingsFiltered` 在同一趟里算出来），因此**不存在房源页那种同一次渲染
 * 内的放大**。这里仍然过一层 `coalesceInFlight`，挡的是另一件事：同一秒涌入的同
 * URL 并发请求在冷缓存下各跑一次 `searchBuildings`（同样是不分页、`depth: 2` 的
 * 那条查询）。合并键与缓存键同构。
 */
export function getCachedSearchBuildingsFiltered(
  citySlug: string,
  input: BuildingSearchInput,
) {
  const city = canonicalCitySlug(citySlug)
  const canonicalQuery = buildBuildingCanonicalParams(input).toString()
  return coalesceInFlight(
    ['search-buildings-filtered', city, canonicalQuery].join(' '),
    () => getCachedSearchBuildingsFilteredByCity(city)(canonicalQuery, input),
  )
}

export type SiteSearchBuildings = Readonly<{
  result: Awaited<ReturnType<typeof getCachedSearchBuildingsFiltered>>
  query: NormalizedQuery
  resolved: readonly VocabularyEntry[]
}>

/**
 * 查询词项里的「实体词」：分词切出的实体名，加上拼音 / 别名解析出的实体名（出现在 `resolved`
 * 候选名称里的那些词项）。按出现顺序、去重。
 */
function entityTermsOf(
  segmentedEntityTerms: readonly string[],
  listingTerms: readonly string[],
  resolved: readonly VocabularyEntry[],
): readonly string[] {
  const resolvedNames = new Set(resolved.map((entry) => entry.name))
  const fromExpansion = listingTerms.filter((term) => resolvedNames.has(term))
  return Array.from(new Set([...segmentedEntityTerms, ...fromExpansion]))
}

/** 合并词表条目并按 kind:id 去重，保持先到先得的顺序。 */
function mergeVocabularyEntries(
  ...groups: readonly (readonly VocabularyEntry[])[]
): readonly VocabularyEntry[] {
  const seen = new Set<string>()
  const merged: VocabularyEntry[] = []
  for (const group of groups) {
    for (const entry of group) {
      const key = `${entry.kind}:${String(entry.id)}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(entry)
    }
  }
  return merged
}

/** 站内搜索的楼盘分页：复用楼盘列表的同一套公开谓词与分面，不另写 where。 */
export async function getCachedSiteSearchBuildings(
  citySlug: string,
  rawQuery: string,
  page = 1,
  useIntent = true,
): Promise<SiteSearchBuildings | null> {
  const city = canonicalCitySlug(citySlug)
  // 楼盘没有面积 / 类型这类房源维度：只按去掉意图片段后的文字检索。
  const { normalized } = resolveSiteSearchQuery(rawQuery, useIntent)
  if (normalized.normalized.length === 0 || isTooShortQuery(normalized)) return null
  const vocabulary = await getCachedSearchVocabulary(city)
  // 先用词表把长句里的实体切出来（「陆家嘴整层办公室」→ 陆家嘴 + 整层），再做拼音 / 别名扩展。
  // 先把被空格拆开的名字合回去（「shanghai 中心」→「上海中心」），再分词 / 扩展。
  const merged = mergeAdjacentTerms(normalized.terms.map((term) => term.value), vocabulary)
  const segmented = segmentSearchTerms(merged.terms, vocabulary)
  const expanded = expandSearchTerms(segmented.terms, vocabulary)
  // 楼盘 SQL 只接受一个 substring：优先用实体名（分词切出的、或拼音 / 别名解析出的），其次是
  // 扩展后的第一个词，没有扩展时退回原词。多词的 AND/OR 是房源搜索的语义，不硬塞进楼盘；
  // 整条长句也不能直接拿去匹配楼盘名；「上海 zhongxin」这类实体不在第一位的，也要用实体而不是「上海」。
  const entityTerms = entityTermsOf(
    [...merged.entityTerms, ...segmented.entityTerms],
    expanded.listingTerms,
    expanded.resolved,
  )
  const buildingTerm = entityTerms[0] ?? expanded.listingTerms[0] ?? normalized.normalized
  const input: BuildingSearchInput = {
    q: buildingTerm,
    sort: 'stock-desc',
    page: Math.max(1, page),
    pageSize: 24,
  }
  const result = await getCachedSearchBuildingsFiltered(city, input)
  return {
    result,
    query: normalized,
    resolved: mergeVocabularyEntries(
      resolveVocabularyTerm(vocabulary, normalized.normalized),
      merged.entries,
      segmented.entries,
    ),
  }
}

type SitemapBuildingPageLoader = () => ReturnType<typeof searchBuildingsPage>

const getCachedSitemapBuildingsPageByCity = memoizeByCity((citySlug) => {
  const pages = new Map<string, SitemapBuildingPageLoader>()
  return (page: number, limit: number) => {
    const cacheKey = `${page}:${limit}`
    const existing = pages.get(cacheKey)
    if (existing) return existing()
    const load = unstable_cache(
      async () => searchBuildingsPage(
        createSearchContext(citySlug),
        { page, limit },
      ),
      ['sitemap-buildings-page', citySlug, `page:${page}`, `limit:${limit}`, BUILDING_GRADE_SCHEMA_VERSION],
      {
        tags: [
          ...buildingCacheTags(citySlug),
          `${buildingsCityTag(citySlug)}:page:${page}:limit:${limit}`,
        ],
        revalidate: 300,
      },
    )
    pages.set(cacheKey, load)
    return load()
  }
})

export function getCachedSitemapBuildingsPage(
  citySlug: string,
  page: number,
  limit: number,
) {
  const city = canonicalCitySlug(citySlug)
  const normalizedPage = Math.max(1, Math.floor(page))
  const normalizedLimit = Math.min(500, Math.max(1, Math.floor(limit)))
  return getCachedSitemapBuildingsPageByCity(city)(normalizedPage, normalizedLimit)
}

type SitemapListingPageLoader = () => ReturnType<typeof searchListingsSitemapPage>

const getCachedSitemapListingsPageByCity = memoizeByCity((citySlug) => {
  const pages = new Map<string, SitemapListingPageLoader>()
  return (page: number, limit: number) => {
    const cacheKey = `${page}:${limit}`
    const existing = pages.get(cacheKey)
    if (existing) return existing()
    const load = unstable_cache(
      async () => searchListingsSitemapPage(
        createSearchContext(citySlug),
        { page, limit },
      ),
      ['sitemap-listings-page', citySlug, `page:${page}`, `limit:${limit}`],
      {
        tags: [
          ...listingCacheTags(citySlug),
          `${listingsCityTag(citySlug)}:sitemap:page:${page}:limit:${limit}`,
        ],
        revalidate: 300,
      },
    )
    pages.set(cacheKey, load)
    return load()
  }
})

export function getCachedSitemapListingsPage(
  citySlug: string,
  page: number,
  limit: number,
) {
  const city = canonicalCitySlug(citySlug)
  const normalizedPage = Math.max(1, Math.floor(page))
  const normalizedLimit = Math.min(500, Math.max(1, Math.floor(limit)))
  return getCachedSitemapListingsPageByCity(city)(normalizedPage, normalizedLimit)
}

const getCachedBuildingDetailByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (slug: string) => getBuildingDetail(slug, createSearchContext(citySlug)),
    ['building-detail', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    {
      tags: [...mixedSupplyCacheTags(citySlug), facetsTag(citySlug)],
      revalidate: 300,
    },
  ),
)

export function getCachedBuildingDetail(citySlug: string, slug: string) {
  const city = canonicalCitySlug(citySlug)
  return coalesceInFlight(
    ['building-detail', city, slug].join(' '),
    () => getCachedBuildingDetailByCity(city)(slug),
  )
}

const getCachedBuildingBySlugByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (slug: string) => getBuildingBySlug(slug, createSearchContext(citySlug)),
    ['building-by-slug', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: buildingCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedBuildingBySlug(citySlug: string, slug: string) {
  const city = canonicalCitySlug(citySlug)
  return getCachedBuildingBySlugByCity(city)(slug)
}

/**
 * 扫描频道：列表页按租 / 售分频道；详情推荐与首页统计不分频道（`'all'`）。
 * 进缓存键与合并键，不同频道不得互相顶替结果。
 */
export type ScanChannel = SearchChannel | 'all'

/**
 * 房源扫描缓存（OPT-068）。
 *
 * 缓存的是紧凑的 `ListingScanRow[]`（不是整页卡片）：键只含会进 where 的维度
 * （面积 / 商圈 / 地铁 / 关键词 / 可用日期），区域 / 类型 / 价格单位 / 价格区间 /
 * 页码 / 排序的任意组合都命中**同一条**。列表页与三份 facet 因此共享一次扫描；
 * 各页只缓存 select/populate 收窄后的行，外层合并结果不写入单条缓存。
 *
 * 第一页保存真实扫描 asOf，后续页以该时点作参数，整份快照使用同一有效供给口径。
 */
const getCachedListingScanPageByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    // scanKey 只为进缓存键；channel 作为函数参数而非 keyParts，同样会被序列化进键。
    async (
      scanKey: string,
      scanInput: ListingSearchInput,
      channel: ScanChannel,
      page: number,
      asOf: string,
      knownTotalPages?: number,
    ) => {
      void scanKey
      const ctx = createSearchContext(
        citySlug,
        asOf ? new Date(asOf) : undefined,
        channel === 'all' ? undefined : channel,
      )
      const result = knownTotalPages == null
        ? await scanListingsPage(scanInput, ctx, page)
        : await scanListingsPage(scanInput, ctx, page, undefined, knownTotalPages)
      return { asOf: ctx.asOf, ...result }
    },
    // 版本隔离旧的纯数组条目，避免热缓存被误读为快照。
    ['listing-scan-page', citySlug, 'snapshot-v4'],
    {
      tags: [...listingCacheTags(citySlug), facetsTag(citySlug)],
      revalidate: 300,
    },
  ),
)

export function getCachedListingScanSnapshot(
  citySlug: string,
  input: ListingSearchInput,
  channel: ScanChannel = 'lease',
): Promise<Readonly<{ asOf: string; rows: readonly ListingScanRow[] }>> {
  const city = canonicalCitySlug(citySlug)
  const scanInput = toScanInput(input)
  const scanKey = buildListingScanCacheKey(input)
  // 合并键与缓存键同构（城市 + 频道 + 扫描键），理由见 coalesceInFlight 注释。
  return coalesceInFlight(
    ['listing-scan', city, channel, scanKey].join(' '),
    async () => {
      const load = getCachedListingScanPageByCity(city)
      const first = await load(scanKey, scanInput, channel, 1, '')
      const rows = await collectListingScanPages(async (page, totalPages) => {
        const result = await load(scanKey, scanInput, channel, page, first.asOf, totalPages)
        if (result.asOf !== first.asOf) throw new Error('房源扫描快照时点不一致')
        return result
      }, first)
      return { asOf: first.asOf, rows }
    },
  )
}

/** 既有 Web 消费者仍只取行；与 Mini 的快照共享缓存及同一个 in-flight promise。 */
export async function getCachedListingScan(
  citySlug: string,
  input: ListingSearchInput,
  channel: ScanChannel = 'lease',
): Promise<readonly ListingScanRow[]> {
  return (await getCachedListingScanSnapshot(citySlug, input, channel)).rows
}

/**
 * 本页卡片缓存：键是本页 id 列表。同一批 id 出现在不同筛选组合的同一页时复用；
 * 24 张卡片 ≈ 30KB，远在 2MB 之内。回捞不分频道（id 已经是频道内选出来的）。
 */
const getCachedListingCardsByIdsByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (idsKey: string, ids: readonly number[]) => {
      void idsKey
      return hydrateListingCards(ids, createSearchContext(citySlug))
    },
    ['listing-cards', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    { tags: listingCacheTags(citySlug), revalidate: 300 },
  ),
)

export function getCachedListingCardsByIds(
  citySlug: string,
  ids: readonly number[],
): Promise<readonly ListingCardViewModel[]> {
  if (ids.length === 0) return Promise.resolve([])
  const city = canonicalCitySlug(citySlug)
  const idsKey = ids.join(',')
  return coalesceInFlight(
    ['listing-cards', city, idsKey].join(' '),
    () => getCachedListingCardsByIdsByCity(city)(idsKey, ids),
  )
}

/**
 * 房源列表查询：数据库选页（缓存）→ 本页卡片（缓存）。
 *
 * @param businessType 频道；缺省 lease 保持既有调用不变。出售频道传 sale——
 *   两者共用同一套查询与组件，只是作用域不同。
 */
export async function getCachedSearchListings(
  citySlug: string,
  canonicalQuery: string,
  input: ListingSearchInput,
  businessType: SearchChannel = 'lease',
) {
  void canonicalQuery
  const city = canonicalCitySlug(citySlug)
  const query = `${buildCanonicalSearchParams(input).toString()}|pageSize=${input.pageSize}`
  const page = await coalesceInFlight(`listing-selection ${city} ${businessType} ${query}`,
    () => getCachedListingSelectionByCity(city)(input, businessType))
  const cards = await getCachedListingCardsByIds(citySlug, page.ids)
  return assembleListingSearchResult(page, cards, input)
}

export type SiteSearchListings = Readonly<{
  result: Awaited<ReturnType<typeof getCachedSearchListings>>
  query: NormalizedQuery
  terms: readonly string[]
  relaxed: boolean
  /** 放宽时被忽略的词，用于「已忽略『整层』」标注；未放宽为空数组。 */
  relaxedTerms: readonly string[]
  resolved: readonly VocabularyEntry[]
  /**
   * 错字纠错候选（编辑距离，见 typo.ts）。只在房源搜索完全零结果时才算，且只进「你是不是想找」，
   * 不进 `resolved`——后者会触发「该楼盘暂无在租房源」的实体卡，错字不该被当成就是那栋楼。
   */
  corrections: readonly VocabularyEntry[]
  /** 从查询里识别出的类目 / 面积意图（已转成房源筛选）；没有意图时 labels 为空。 */
  intent: SearchIntent
}>

/**
 * 站内搜索的房源分页：归一化 → 词表扩展 → AND 查询 → 失败降级 OR。
 *
 * 与 `/listings` 共用 `buildListingPageQuery` 的有效供给谓词与价格归一，
 * 只多传一个 `ranking`；不复制 where。词项必须先用 `escapeLikePattern`
 * 转义，否则 `%` / `_` 会被当通配符。
 */
const getCachedSiteSearchListingPageByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (input: ListingSearchInput, terms: readonly string[], mode: 'and' | 'or') => {
      const payload = await getPayload({ config })
      const query = buildListingPageQuery(
        input,
        createSearchContext(citySlug, undefined, 'lease'),
        { terms, mode },
      )
      const result = await payload.db.pool.query<{ ids: number[]; total: number; filtered: boolean }>(
        query.text,
        query.values,
      )
      const row = result.rows[0]
      if (!row || !Number.isSafeInteger(Number(row.total)) || Number(row.total) < 0 || !Array.isArray(row.ids)) {
        throw new Error('站内搜索分页查询返回无效计数')
      }
      return {
        ids: row.ids,
        pagination: buildPagination(Number(row.total), input.page, input.pageSize),
        filteredByRentUnit: row.filtered,
      }
    },
    ['site-search-listing-page', citySlug, 'v1'],
    { tags: listingCacheTags(citySlug), revalidate: 300 },
  ),
)

export async function getCachedSiteSearchListings(
  citySlug: string,
  rawQuery: string,
  page = 1,
  useIntent = true,
): Promise<SiteSearchListings | null> {
  const city = canonicalCitySlug(citySlug)
  // 先抽类目 / 面积意图（转成筛选），剩余文字再走关键词流程；只有意图没有文字也是合法查询。
  const { intent, normalized, hasFilters } = resolveSiteSearchQuery(rawQuery, useIntent)
  if (!hasFilters && (normalized.terms.length === 0 || isTooShortQuery(normalized))) return null

  const vocabulary = await getCachedSearchVocabulary(city)
  // 先把被空格拆开的名字合回去（「shanghai 中心」→「上海中心」），再分词 / 扩展。
  const merged = mergeAdjacentTerms(normalized.terms.map((term) => term.value), vocabulary)
  const segmented = segmentSearchTerms(merged.terms, vocabulary)
  const expanded = expandSearchTerms(segmented.terms, vocabulary)
  // 被实体名包含的限定词是多余的（「上海 zhongxin」→「上海中心」，「上海」可去），
  // 否则实体没有在租房源时 AND 失败，放宽又先丢掉实体词，退化成泛泛的「上海」。
  const searchTerms = dropSubsumedTerms(
    expanded.listingTerms,
    entityTermsOf([...merged.entityTerms, ...segmented.entityTerms], expanded.listingTerms, expanded.resolved),
  )
  const terms = searchTerms.map(escapeLikePattern)
  const input: ListingSearchInput = {
    sort: 'recommended',
    page: Math.max(1, page),
    pageSize: 24,
    ...(intent.listingType ? { listingType: intent.listingType } : {}),
    ...(intent.areaMin !== undefined ? { areaMin: intent.areaMin } : {}),
    ...(intent.areaMax !== undefined ? { areaMax: intent.areaMax } : {}),
  }
  const load = getCachedSiteSearchListingPageByCity(city)

  let selection = await load(input, terms, 'and')
  let relaxed = false
  let relaxedTerms: readonly string[] = []
  if (selection.pagination.totalDocs === 0) {
    // 按 relaxQuery 的候选顺序试：先「去掉最后一个词」，再「全部改 OR」。
    // 第一个有结果的候选胜出，其 dropped 即页面上标注的已忽略词。
    for (const candidate of relaxQuery(searchTerms)) {
      const attempt = await load(
        input,
        candidate.terms.map(escapeLikePattern),
        candidate.mode === 'or' ? 'or' : 'and',
      )
      if (attempt.pagination.totalDocs > 0) {
        selection = attempt
        relaxed = true
        relaxedTerms = candidate.dropped
        break
      }
    }
  }

  const cards = await getCachedListingCardsByIds(city, selection.ids)
  return {
    result: assembleListingSearchResult(selection, cards, input),
    query: normalized,
    terms: searchTerms,
    relaxed,
    relaxedTerms,
    resolved: mergeVocabularyEntries(expanded.resolved, merged.entries, segmented.entries),
    corrections:
      selection.pagination.totalDocs === 0 ? suggestTypoCorrections(segmented.terms, vocabulary) : [],
    intent,
  }
}

const getCachedListingSelectionByCity = memoizeByCity((citySlug) => unstable_cache(
  async (input: ListingSearchInput, businessType: SearchChannel) => getListingPageSelection(
    input, createSearchContext(citySlug, undefined, businessType)),
  ['listing-selection', citySlug, 'sql-v1'],
  { tags: listingCacheTags(citySlug), revalidate: 300 },
))

const getCachedListingFacetsByCity = memoizeByCity((citySlug) => unstable_cache(
  async (input: ListingSearchInput, businessType: SearchChannel) => getSearchFacets(
    input, createSearchContext(citySlug, undefined, businessType)),
  ['listing-facets', citySlug, 'sql-v1'],
  { tags: [...listingCacheTags(citySlug), facetsTag(citySlug)], revalidate: 300 },
))

const getCachedListingDistrictOptionsByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async () => getListingDistrictOptions(createSearchContext(citySlug)),
    ['listing-district-options', citySlug],
    {
      tags: [...mixedSupplyCacheTags(citySlug), facetsTag(citySlug)],
      revalidate: 300,
    },
  ),
)

export function getCachedListingDistrictOptions(citySlug: string) {
  const city = canonicalCitySlug(citySlug)
  return getCachedListingDistrictOptionsByCity(city)()
}

/**
 * 站内搜索的 L2 词表：按城市缓存，拼音在构建时算一次。
 *
 * 词表只依赖公开实体名，与具体 `q` 无关；同城所有搜索共用一条缓存。
 */
const getCachedSearchVocabularyByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async () => {
      const payload = await getPayload({ config })
      const query = buildSearchVocabularyQuery(citySlug)
      const result = await payload.db.pool.query<SearchVocabularyRow>(query.text, query.values)
      if (result.rows.length >= 100000) throw new Error('搜索词表超过安全上限')
      // 运营维护的别名（search-aliases 集合）。读失败（表缺失、连接抖动）时退回只用代码别名，
      // 搜索本身不能因为别名读不到而挂；上限 5000 行，正常远低于此。
      const aliasRows = await payload.db.pool
        .query<AliasRow>('SELECT canonical_name, alias FROM search_aliases ORDER BY id LIMIT 5000')
        .then((aliases) => aliases.rows)
        .catch((error: unknown) => {
          payload.logger.warn({ err: error }, 'search_aliases_load_failed')
          return [] as AliasRow[]
        })
      return buildSearchVocabulary(result.rows, citySlug, groupAliasRows(aliasRows))
    },
    ['search-vocabulary', citySlug, 'v3'],
    {
      tags: [listingsCityTag(citySlug), buildingsCityTag(citySlug), facetsTag(citySlug)],
      revalidate: 300,
    },
  ),
)

export function getCachedSearchVocabulary(citySlug: string): Promise<SearchVocabulary> {
  const city = canonicalCitySlug(citySlug)
  return coalesceInFlight(['search-vocabulary', city].join(' '), () =>
    getCachedSearchVocabularyByCity(city)(),
  )
}

export type SearchFallback = Readonly<{
  districts: readonly Readonly<{ id: number; slug: string; name: string; count: number }>[]
  buildings: Awaited<ReturnType<typeof getCachedSearchBuildingsFiltered>>['docs']
  listings: Awaited<ReturnType<typeof getCachedSearchListings>>['docs']
}>

/**
 * 零结果页的策展内容：热门区域 / 热门楼盘 / 推荐房源。
 *
 * 与 `q` 无关，按城市缓存；三类各自命中已有缓存，不额外发明一套聚合。
 * 楼盘按在租套数、区域按房源数、房源按推荐排序取前几个，页面上最多三块。
 */
const getCachedSearchFallbackByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (): Promise<SearchFallback> => {
      const emptyListings: ListingSearchInput = { sort: 'recommended', page: 1, pageSize: 24 }
      const [facets, buildings, listings] = await Promise.all([
        getCachedSearchFacets(citySlug, '', emptyListings),
        getCachedSearchBuildingsFiltered(citySlug, { sort: 'stock-desc', page: 1, pageSize: 24 }),
        getCachedSearchListings(citySlug, '', emptyListings),
      ])
      return {
        districts: [...facets.districts].sort((a, b) => b.count - a.count).slice(0, 6),
        buildings: buildings.docs.slice(0, 4),
        listings: listings.docs.slice(0, 4),
      }
    },
    ['search-fallback', citySlug, 'v1'],
    {
      tags: [facetsTag(citySlug), ...listingCacheTags(citySlug)],
      revalidate: 300,
    },
  ),
)

export function getCachedSearchFallback(citySlug: string): Promise<SearchFallback> {
  const city = canonicalCitySlug(citySlug)
  return getCachedSearchFallbackByCity(city)()
}

/**
 * facet：数据库独立聚合；城市、频道与筛选条件共同进键，剥离维度后合并冷查询。
 */
export async function getCachedSearchFacets(
  citySlug: string,
  canonicalQuery: string,
  input: ListingSearchInput,
  businessType: SearchChannel = 'lease',
): Promise<SearchFacets> {
  void canonicalQuery
  const city = canonicalCitySlug(citySlug)
  const facetInput = { ...input, page: 1, sort: 'recommended' as const }
  const query = buildCanonicalSearchParams(facetInput).toString()
  return coalesceInFlight(`listing-facets ${city} ${businessType} ${query}`,
    () => getCachedListingFacetsByCity(city)(facetInput, businessType))
}

/**
 * 剥掉指定维度后的 facet 统计（OPT-036 Task 11）。
 *
 * 剥离语义与「为什么必须剥」见 `omitListingSearchDimensions` 的注释——一句话：
 * `getSearchFacets` 的 facetInput 保留了 `priceUnit`，选中某个计价单位后其余
 * 单位计数恒为 0，「另有 N 套按 X 报价」提示条会静默消失。列表页的单位计数、
 * 筛选行候选计数、空态②的逐条退路命中数都必须走这一条。
 *
 * 缓存策略：**先剥离、再用剥离后的 input 拼 canonical 当缓存键**，直接复用
 * `getCachedSearchFacets` 那一条缓存工厂。这样剥不同维度只要落到同一份 input
 * 就命中同一条缓存——最常见的情形（用户只选了单位、没选区域时，剥 `priceUnit`
 * 与剥 `district` 得到的是同一份输入）因此只查一次库，而不是每个维度各查一次。
 * `page`/`sort` 一并归一，避免同一份筛选条件因为页码不同而分裂成多条缓存。
 */
export function getCachedSearchFacetsIgnoring(
  citySlug: string,
  input: ListingSearchInput,
  dimensions: readonly ListingSearchDimension[],
  businessType: SearchChannel = 'lease',
) {
  const stripped = omitListingSearchDimensions(input, dimensions)
  const facetInput: ListingSearchInput = { ...stripped, page: 1, sort: 'recommended' }
  const canonicalQuery = buildCanonicalSearchParams(facetInput).toString()
  return getCachedSearchFacets(citySlug, canonicalQuery, facetInput, businessType)
}

// Articles and pages intentionally remain global in Plan 2.
// 同样不挂 SITEMAP_TAG（OPT-111，理由见 listingCacheTags）：资讯 / 内容页失效靠各自类目 tag。
export const getCachedPageBySlug = unstable_cache(
  async (slug: string) => getPageBySlug(slug),
  ['page-by-slug'],
  { tags: [PAGES_CATEGORY_TAG] },
)

export const getCachedPublishedPages = unstable_cache(
  async (limit: number = 500) => listPublishedPages({ limit }),
  ['published-pages'],
  { tags: [PAGES_CATEGORY_TAG] },
)

export const getCachedPublishedArticles = unstable_cache(
  async (page: number = 1, pageSize: number = 12) =>
    listPublishedArticles({ page, pageSize }),
  ['published-articles'],
  {
    tags: [ARTICLES_CATEGORY_TAG],
    revalidate: 300,
  },
)

export const getCachedArticleBySlug = unstable_cache(
  async (slug: string) => getArticleBySlug(slug),
  ['article-by-slug'],
  {
    tags: [ARTICLES_CATEGORY_TAG],
    revalidate: 300,
  },
)

/**
 * 站内搜索的资讯分页：标题/摘要 contains，只查已发布。
 * 资讯是全站内容，不按城市分键，避免同一条查询为每个城市各存一份。
 */
const getCachedSiteSearchArticlesPage = unstable_cache(
  async (q: string, page: number) => listPublishedArticles({ q, page, pageSize: 10 }),
  ['site-search-articles', 'v1'],
  {
    tags: [ARTICLES_CATEGORY_TAG],
    revalidate: 300,
  },
)

export async function getCachedSiteSearchArticles(
  rawQuery: string,
  page = 1,
  useIntent = true,
): Promise<Awaited<ReturnType<typeof listPublishedArticles>> | null> {
  const { normalized } = resolveSiteSearchQuery(rawQuery, useIntent)
  if (normalized.normalized.length === 0 || isTooShortQuery(normalized)) return null
  return getCachedSiteSearchArticlesPage(normalized.normalized, Math.max(1, page))
}

// ---------------------------------------------------------------------------
// 区域 / 商圈落地页（OPT-119）
// ---------------------------------------------------------------------------

const getCachedAreaLandingIndexByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    // 租赁口径；价格统计只含 元/㎡/天（见 area-landing.ts）。出售不进落地页。
    async () => getAreaLandingIndex(createSearchContext(citySlug, undefined, 'lease')),
    ['area-landing-index', citySlug],
    { tags: mixedSupplyCacheTags(citySlug), revalidate: 300 },
  ),
)

/** 整城行政区 / 商圈统计（可见地点 × 有效供给）。sitemap、落地页、筛选页 canonical 共用同一条缓存。 */
export function getCachedAreaLandingIndex(citySlug: string) {
  const city = canonicalCitySlug(citySlug)
  return coalesceInFlight(`area-landing-index ${city}`, () => getCachedAreaLandingIndexByCity(city)())
}

const getCachedAreaLandingByCity = memoizeByCity((citySlug) =>
  unstable_cache(
    async (slug: string) => getAreaLandingPage(slug, createSearchContext(citySlug, undefined, 'lease')),
    ['area-landing', citySlug, BUILDING_GRADE_SCHEMA_VERSION],
    // 页面还带相关资讯，所以除了供给 tag 之外要挂资讯类目 tag。
    { tags: [...mixedSupplyCacheTags(citySlug), ARTICLES_CATEGORY_TAG], revalidate: 300 },
  ),
)

export function getCachedAreaLanding(citySlug: string, slug: string) {
  const city = canonicalCitySlug(citySlug)
  return coalesceInFlight(`area-landing ${city} ${slug}`, () => getCachedAreaLandingByCity(city)(slug))
}
