import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
import CityHomeView from '@/components/frontend/city/CityHomeView'
// OPT-053：CityHomeView 现在从路由层接收站点设置。本文件验的是编排顺序与
// 数字口径，拿兜底值即可——顺带保证兜底值本身能渲染出完整九个 section。
import { SITE_SETTINGS_FALLBACK } from '@/lib/frontend/site-settings'
import type {
  ArticleCardViewModel,
  BuildingSummaryViewModel,
  DistrictCardViewModel,
  DistrictViewModel,
  HomepageTypeSummary,
  ListingCardViewModel,
  MediaViewModel,
  NearbyListingViewModel,
} from '@/domain/public-catalog/contracts'

function buildCity(avgResponseHours: number | null) {
  return {
    id: 1, slug: 'shanghai', name: '上海', serviceStatus: 'live' as const,
    profile: {
      citySlug: 'shanghai', cityName: '上海', serviceStatus: 'live' as const,
      seoTitle: '', seoDescription: '', cityId: 1, switcherVisible: true, sortOrder: 1, avgResponseHours,
      hero: { eyebrow: 'Custom eyebrow', heading: 'Custom heading', body: 'Custom summary', media: null, video: null, videoEnabled: true },
      intro: { heading: '', body: '' }, contact: { heading: '', body: '' }, featuredRegions: [],
      typeCardOverrides: [],
      featuredDistrictCount: 5 as const,
    },
  }
}

const districts: readonly DistrictViewModel[] = [{ id: 1, slug: 'jingan', name: '静安' }]

const districtCards: readonly DistrictCardViewModel[] = [
  { id: 1, slug: 'jingan', name: '静安', coverImage: null, buildings: ['环球港'] },
  { id: 2, slug: 'huangpu', name: '黄浦', coverImage: null, buildings: [] },
]

const building: BuildingSummaryViewModel = {
  citySlug: 'shanghai', cityName: '上海', id: 11, slug: 'global-harbor', name: '环球港',
  address: '上海市普陀区中山北路 3300 号',
} as unknown as BuildingSummaryViewModel

const saleBuilding: BuildingSummaryViewModel = {
  citySlug: 'shanghai', cityName: '上海', id: 12, slug: 'baohua-plaza', name: '宝华大厦',
  address: '上海市静安区延安中路 1228 号', leasableArea: 1250, listingCount: 3,
} as unknown as BuildingSummaryViewModel

const listing: ListingCardViewModel = {
  citySlug: 'shanghai', cityName: '上海', id: 21, slug: 'listing-21', title: '精装办公室',
  price: null, area: 200, floor: null, seats: null, businessType: 'lease', decorationStatus: null, listingType: 'traditional-office',
  availableFrom: null, isFeatured: false, building, coverImage: null, highlights: [], stableSortKey: 'listing-21',
} as unknown as ListingCardViewModel

const saleListing: ListingCardViewModel = {
  citySlug: 'shanghai', cityName: '上海', id: 23, slug: 'sale-listing-23', title: '整层稀缺在售办公',
  price: { amount: 26000, currency: 'CNY', businessType: 'sale', period: 'one-time', basis: 'sqm', displayUnit: 'rmb-sqm-total', text: '26,000 元/㎡' },
  area: 500, floor: null, seats: null, businessType: 'sale', decorationStatus: null, listingType: 'full-floor',
  availableFrom: null, isFeatured: false, building: saleBuilding, coverImage: null, highlights: [], stableSortKey: 'sale-listing-23',
} as unknown as ListingCardViewModel

const nearbyListing: NearbyListingViewModel = { ...listing, id: 22, slug: 'listing-22', distanceKm: 1.2 } as unknown as NearbyListingViewModel

const article: ArticleCardViewModel = {
  id: 31, slug: 'news-31', title: '首页改版上线', category: null, excerpt: null, coverImage: null,
  publishedAt: '2026-08-01T00:00:00.000Z', updatedAt: null, stableSortKey: 'article-31',
}

function buildHomepage(
  stats = { listings: 120, buildings: 45, businessAreas: 12 },
  // OPT-060 回归：默认 {} 与既有用例保持不变，新用例按需传入让某个 slot 的
  // summary.cover 非空，才能触到「配置全空回落到该类型首条房源封面」这条链。
  typeSummaries: Readonly<Record<string, HomepageTypeSummary>> = {},
) {
  return {
    featuredListings: [listing],
    districts,
    featuredBuildings: [building],
    saleBuildings: [saleBuilding],
    saleListings: [saleListing],
    districtCards,
    latestArticles: [article],
    featuredArticle: null,
    stats,
    typeSummaries,
    nearbyListings: [nearbyListing],
  }
}

const bandStats = { listings: 120, buildings: 45, businessAreas: 12 }

describe('CityHomeView 编排层（OPT-035 Task 9）', () => {
  // Hero 文案在实现层固定（见 HomeHero.tsx 顶部说明）：产品裁定「slogan 全站
  // 共用一句」，两条路由渲染同一句，且不读 city.profile.hero.heading/body。
  it('legacy 与 prefixed 的 Hero 文案共用同一句，不读 city.profile.hero', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage()
    const legacy = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'legacy', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    const prefixed = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    for (const html of [legacy, prefixed]) {
      expect(html).toContain('汇聚高端商务空间，赋能企业卓越成长')
      expect(html).toContain('覆盖核心商务区、总部型整层、精装办公与高规格写字楼资源，帮企业更快完成选址决策')
      expect(html).not.toContain('Custom heading')
      expect(html).not.toContain('Custom summary')
    }
  })

  it('legacy 路由不带城市前缀，prefixed 路由带 /shanghai 前缀', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage()
    const legacy = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'legacy', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    const prefixed = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    expect(legacy).toContain('href="/listings"')
    expect(legacy).not.toContain('href="/shanghai/listings"')
    expect(prefixed).toContain('href="/shanghai/listings"')
  })

  it('按设计顺序编排十一个 section：Hero → 类型 → 商圈 → 楼盘 → 数据带 → 精选房源 → 选择我们 → 在售楼盘 → 在售房源 → 核心商圈 → 资讯', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage()
    const html = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    // 数据带用「收录楼盘」而不是「在租房源」定位：Hero 副标随时可能被产品换掉，
    // 一旦其中出现「在租房源」字样，indexOf 就会被拉到页面最前面（历史上的设计稿
    // 文案「7 座城市 · 在租房源实时同步 · …」正是如此）。
    const labels = ['按类型浏览', '热门商圈', '热门楼盘', '收录楼盘', '精选房源', '为什么选择我们', '在售楼盘', '在售房源', '核心商圈房源', '资讯']
    const markers = labels.map((marker) => {
      const index = html.indexOf(marker)
      expect(index, marker).toBeGreaterThan(-1)
      return index
    })
    for (let i = 1; i < markers.length; i += 1) {
      expect(markers[i], `${labels[i]} 应晚于前一个 section`).toBeGreaterThan(markers[i - 1])
    }
  })

  it('在售楼盘与在售房源链接、标签与价格随路由前缀与出售口径正确渲染，空态时整段不渲染', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage()
    const prefixed = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'prefixed', bandStats, siteSettings: SITE_SETTINGS_FALLBACK }))
    const legacy = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'legacy', bandStats, siteSettings: SITE_SETTINGS_FALLBACK }))

    expect(prefixed).toContain('href="/shanghai/buildings?business=sale"')
    expect(prefixed).toContain('href="/shanghai/sale"')
    expect(prefixed).toContain('在售 1,250 ㎡')
    expect(prefixed).toContain('26,000')
    expect(prefixed).toContain('元/㎡')
    // 所有首页模块右侧入口文案统一为「查看更多」
    const sectionLinks = [...prefixed.matchAll(/class="hm-section-link"[^>]*>([^<]+)<\/a>/g)].map((m) => m[1].trim())
    expect(sectionLinks).toHaveLength(7)
    expect(sectionLinks.every((label) => label === '查看更多')).toBe(true)

    expect(legacy).toContain('href="/buildings?business=sale"')
    expect(legacy).toContain('href="/sale"')

    const emptySale = renderToStaticMarkup(createElement(CityHomeView, {
      city,
      homepage: { ...homepage, saleBuildings: [], saleListings: [] },
      routeMode: 'prefixed',
      bandStats,
      siteSettings: SITE_SETTINGS_FALLBACK,
    }))
    expect(emptySale).not.toContain('id="hm-sale-buildings-title"')
    expect(emptySale).not.toContain('id="hm-sale-listings-title"')
    expect(emptySale).toContain('为什么选择我们')
    expect(emptySale).toContain('核心商圈房源')
  })

  /**
   * 回归（最终评审 F2）：三处 section 链接的数字必须与链接落点同口径。
   *
   * 「全部 N 个商圈」/「全部 N 个楼盘」/「查看 N 套在租」分别指向 `/listings`
   * `/buildings`（legacy 下按 defaultCity 收敛，prefixed 下按路径城市收敛），
   * 全是**城市域**路由；一旦第二座城市置为 live，根页把跨城汇总喂进来，
   * 数字就会大于点进去能看到的量。因此它们只准取 homepage.stats（单城口径），
   * 数据带（无链接的平台规模陈述）才允许用 bandStats。
   */
  it('三处 section 链接数字取单城 homepage.stats，数据带才取 bandStats', () => {
    const city = buildCity(2.5)
    // 单城 45 楼盘 / 12 商圈 / 120 房源；平台汇总（两城）翻倍
    const homepage = buildHomepage({ listings: 120, buildings: 45, businessAreas: 12 })
    const html = renderToStaticMarkup(createElement(CityHomeView, {
      city,
      homepage,
      routeMode: 'legacy',
      bandStats: { listings: 999, buildings: 888, businessAreas: 777 },
      siteSettings: SITE_SETTINGS_FALLBACK,
    }))
    expect(html).not.toContain('查看全部房源')
    expect(html).not.toContain('更多资讯')
    expect(html).not.toContain('更多楼盘')
    expect(html).not.toContain('更多房源')
    // 跨城汇总数字绝不出现在任何 section 链接上
    for (const platformOnly of ['777', '888', '999']) {
      expect(html).not.toContain(`>${platformOnly}</span> 个`)
      expect(html).not.toContain(`>${platformOnly}</span> 套`)
    }
    // 数据带仍然是平台口径
    expect(html).toContain('999')
    expect(html).toContain('收录楼盘')
  })

  it('bandStats 全零时（无 live 城市）section 链接统一展示查看更多，不出现字面 0', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage({ listings: 120, buildings: 45, businessAreas: 12 })
    const html = renderToStaticMarkup(createElement(CityHomeView, {
      city,
      homepage,
      routeMode: 'legacy',
      bandStats: { listings: 0, buildings: 0, businessAreas: 0 },
      siteSettings: SITE_SETTINGS_FALLBACK,
    }))
    expect(html).toContain('查看更多')
    expect(html).not.toContain('>0</span>')
  })

  it('avgResponseHours 存在时数据带展示「平均响应」，为 null 时不展示', () => {
    const homepage = buildHomepage()
    const withResponse = renderToStaticMarkup(createElement(CityHomeView, { city: buildCity(3.5), homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    const withoutResponse = renderToStaticMarkup(createElement(CityHomeView, { city: buildCity(null), homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    expect(withResponse).toContain('平均响应')
    expect(withoutResponse).not.toContain('平均响应')
  })

  it('核心商圈房源以城市名起算，资讯展示传入的文章标题', () => {
    const city = buildCity(2.5)
    const homepage = buildHomepage()
    const html = renderToStaticMarkup(createElement(CityHomeView, { city, homepage, routeMode: 'prefixed', bandStats , siteSettings: SITE_SETTINGS_FALLBACK }))
    expect(html).toContain('以上海市中心起算')
    expect(html).toContain('首页改版上线')
  })

  /**
   * 回归（OPT-060 Task 4 复核 Important）：类型卡封面的四级优先级里，
   * 「城市覆盖」「全局默认」两级已被 `type-card-covers.test.ts` 锁住，但组件内
   * 「都为空才回落到该类型首条房源封面」这最后一级此前完全没有测试覆盖——
   * 变异测试证实把 HomeTypeCards.tsx 的 `?? summary?.cover` 删掉，全量用例零红。
   * 下面两条把回落链与优先级方向都锁进契约。
   */
  it('类型卡封面全空（SITE_SETTINGS_FALLBACK）时回落到该类型首条房源的封面', () => {
    const city = buildCity(2.5)
    const summaryCover: MediaViewModel = { src: '/media/summary-cover.jpg', alt: '联合办公封面' }
    const homepage = buildHomepage(undefined, {
      coworking: { count: 8, cover: summaryCover },
    })
    const html = renderToStaticMarkup(createElement(CityHomeView, {
      city, homepage, routeMode: 'prefixed', bandStats, siteSettings: SITE_SETTINGS_FALLBACK,
    }))
    expect(html).toContain('src="/media/summary-cover.jpg"')
  })

  it('类型卡配置了封面时，优先于同类型首条房源的封面', () => {
    const city = buildCity(2.5)
    const summaryCover: MediaViewModel = { src: '/media/summary-cover.jpg', alt: '联合办公封面' }
    const configuredCover: MediaViewModel = { src: '/media/configured-cover.jpg', alt: '运营配置封面' }
    const siteSettings = {
      ...SITE_SETTINGS_FALLBACK,
      typeCards: SITE_SETTINGS_FALLBACK.typeCards.map((card) =>
        card.slot === 'coworking' ? { ...card, coverImage: configuredCover } : card,
      ),
    }
    const homepage = buildHomepage(undefined, {
      coworking: { count: 8, cover: summaryCover },
    })
    const html = renderToStaticMarkup(createElement(CityHomeView, {
      city, homepage, routeMode: 'prefixed', bandStats, siteSettings,
    }))
    expect(html).toContain('src="/media/configured-cover.jpg"')
    expect(html).not.toContain('src="/media/summary-cover.jpg"')
  })

  it('精选区域能把候选池里第 6 名的商圈拉进 bento 的 5 张里（OPT-060）', () => {
    // 8 张候选，模拟 facade 放宽后的池子。第 6 张（rank-6）是我们要拉上来的。
    const pool: readonly DistrictCardViewModel[] = Array.from({ length: 8 }, (_, i) => ({
      id: 100 + i,
      slug: `rank-${i + 1}`,
      name: `商圈${i + 1}`,
      coverImage: null,
      buildings: [`楼盘${i + 1}`],
    }))

    const city = buildCity(null)
    // 精选区域按 slug 匹配（orderByFeaturedRegions 的口径）
    const cityWithFeatured = {
      ...city,
      profile: { ...city.profile, featuredRegions: [{ slug: 'rank-6' }] },
    }

    const html = renderToStaticMarkup(
      createElement(CityHomeView, {
        city: cityWithFeatured,
        homepage: { ...buildHomepage(), districtCards: pool },
        routeMode: 'prefixed',
        bandStats: { listings: 120, buildings: 45, businessAreas: 12 },
        siteSettings: SITE_SETTINGS_FALLBACK,
      } as never),
    )

    // 第 6 名被拉进来了
    expect(html).toContain('商圈6')
    // 仍然只渲染 5 张——池子变大不等于卡片变多
    const rendered = [...html.matchAll(/hm-bento-card__name">([^<]+)</g)].map((m) => m[1])
    expect(rendered).toHaveLength(5)
    expect(rendered[0]).toBe('商圈6')
    // 被挤出去的是原本的第 5 名，不是随便某一张
    expect(html).not.toContain('商圈5')
  })

  /**
   * 回归（最终审查 A）：`resolveTypeCardCovers` 这个纯函数本身测得很扎实
   * （见 type-card-covers.test.ts），但「组件真的把 `city.profile.typeCardOverrides`
   * 接上了」这件事从未被测过——本文件的 `buildCity()` 夹具里 `typeCardOverrides`
   * 恒为 `[]`，四级优先级里的第一级（城市覆盖）从没走过组件渲染路径。
   * 变异测试证实：把 CityHomeView.tsx 里
   * `resolveTypeCardCovers(siteSettings.typeCards, city.profile.typeCardOverrides)`
   * 改成 `siteSettings.typeCards`（彻底切断城市覆盖），全量用例零红。
   */
  it('城市覆盖优先于全局默认封面（验证真的接线，而非只验纯函数）', () => {
    const globalCover: MediaViewModel = { src: '/media/global-default.jpg', alt: '全局默认封面' }
    const cityCover: MediaViewModel = { src: '/media/city-override.jpg', alt: '本城覆盖封面' }
    const baseCity = buildCity(2.5)
    const city = {
      ...baseCity,
      profile: {
        ...baseCity.profile,
        typeCardOverrides: [{ slot: 'coworking', coverImage: cityCover }],
      },
    }
    const siteSettings = {
      ...SITE_SETTINGS_FALLBACK,
      typeCards: SITE_SETTINGS_FALLBACK.typeCards.map((card) =>
        card.slot === 'coworking' ? { ...card, coverImage: globalCover } : card,
      ),
    }
    const homepage = buildHomepage()
    const html = renderToStaticMarkup(createElement(CityHomeView, {
      city, homepage, routeMode: 'prefixed', bandStats, siteSettings,
    }))
    expect(html).toContain('src="/media/city-override.jpg"')
    expect(html).not.toContain('src="/media/global-default.jpg"')
  })

  it('OPT-073：配置 3 张时只渲染三张商圈卡', () => {
    const pool: readonly DistrictCardViewModel[] = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1,
      slug: `rank-${i + 1}`,
      name: `商圈${i + 1}`,
      coverImage: null,
      buildings: [`楼盘${i + 1}`],
    }))

    const city = buildCity(null)
    const cityWithThree = {
      ...city,
      profile: { ...city.profile, featuredDistrictCount: 3 },
    }

    const html = renderToStaticMarkup(
      createElement(CityHomeView, {
        city: cityWithThree,
        homepage: { ...buildHomepage(), districtCards: pool },
        routeMode: 'prefixed',
        bandStats: { listings: 120, buildings: 45, businessAreas: 12 },
        siteSettings: SITE_SETTINGS_FALLBACK,
      } as never),
    )

    const rendered = [...html.matchAll(/hm-bento-card__name">([^<]+)</g)].map((m) => m[1])
    expect(rendered).toEqual(['商圈1', '商圈2', '商圈3'])
  })

  it('OPT-073：配置 3 张时，精选区域仍先重排再截取（第 6 名能进前三）', () => {
    const pool: readonly DistrictCardViewModel[] = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1,
      slug: `rank-${i + 1}`,
      name: `商圈${i + 1}`,
      coverImage: null,
      buildings: [`楼盘${i + 1}`],
    }))

    const city = buildCity(null)
    const cityWithFeatured = {
      ...city,
      profile: {
        ...city.profile,
        featuredDistrictCount: 3,
        featuredRegions: [{ slug: 'rank-6' }],
      },
    }

    const html = renderToStaticMarkup(
      createElement(CityHomeView, {
        city: cityWithFeatured,
        homepage: { ...buildHomepage(), districtCards: pool },
        routeMode: 'prefixed',
        bandStats: { listings: 120, buildings: 45, businessAreas: 12 },
        siteSettings: SITE_SETTINGS_FALLBACK,
      } as never),
    )

    const rendered = [...html.matchAll(/hm-bento-card__name">([^<]+)</g)].map((m) => m[1])
    // 先排后截：被运营置顶的第 6 名进了前三，而不是「先截前三再排」的 1/2/3
    expect(rendered).toEqual(['商圈6', '商圈1', '商圈2'])
  })
})
