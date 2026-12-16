import React from 'react'
import HomeHero from '@/components/frontend/home/HomeHero'
import HomeTypeCards from '@/components/frontend/home/HomeTypeCards'
import HomeDistrictBento from '@/components/frontend/home/HomeDistrictBento'
import HomeBuildingsRail from '@/components/frontend/home/HomeBuildingsRail'
import HomeStatsBand from '@/components/frontend/home/HomeStatsBand'
import HomeListingsRail from '@/components/frontend/home/HomeListingsRail'
import HomeValueProps from '@/components/frontend/home/HomeValueProps'
import HomeNearbyRail from '@/components/frontend/home/HomeNearbyRail'
import HomeNewsList from '@/components/frontend/home/HomeNewsList'
import type { CityContext } from '@/domain/city-site-profile/resolver'
import type { HomepageStats } from '@/domain/public-catalog/contracts'
import type { getCachedHomepage } from '@/lib/frontend/cached-queries'
import type { SiteSettingsView } from '@/lib/frontend/site-settings'
import { orderByFeaturedRegions } from '@/lib/frontend/featured-regions'
import { resolveTypeCardCovers } from '@/lib/frontend/type-card-covers'
import { serializeJsonLd } from '@/lib/frontend/detail-metadata'
import { buildSiteJsonLd } from '@/lib/frontend/site-jsonld'
import { siteConfig } from '@/lib/frontend/site-config'

type Homepage = Awaited<ReturnType<typeof getCachedHomepage>>

/**
 * OPT-035 首页编排层（Apple 中性极简）：
 * Hero → 类型 → 商圈 → 楼盘 → 数据带 → 精选房源 → 选择我们 → 在售楼盘 → 在售房源 → 核心商圈 → 资讯
 * 各 section 自带空态整段不渲染逻辑，这里只做编排与数据分发。
 *
 * **两套 stats 口径，故意分开（不要合并回一个 prop）：**
 *   - 三处 section 链接文案（「全部 N 个商圈」「全部 N 个楼盘」「查看 N 套在租」）
 *     一律用 `homepage.stats`，即**单城口径**。因为这三个链接的落点
 *     （`/listings` `/buildings` 或 `/{city}/...`）都是城市域路由：legacy 模式下
 *     列表页按 `siteConfig.defaultCity` 收敛，prefixed 模式下按路径城市收敛。
 *     数字与落点必须同口径，否则「查看 N 套」点进去只有其中一部分。
 *   - 数据带 `bandStats` 可以是**跨城汇总**：它是平台规模陈述，不带链接、不承诺
 *     任何落地页，根页 `/` 传平台汇总、城市页传本城 stats。这是唯一允许发散的地方。
 * 回归用例见 `tests/city-home-view.test.ts`。
 */
export default function CityHomeView({ city, homepage, routeMode, bandStats, siteSettings }: Readonly<{
  city: CityContext
  homepage: Homepage
  routeMode: 'legacy' | 'prefixed'
  /** 数据带口径：根页为跨城汇总，城市页为本城 stats。**不驱动任何 section 链接数字。** */
  bandStats: HomepageStats
  /**
   * 站点设置（OPT-053）。**由路由层调 `getCachedSiteSettings()` 取好传入。**
   *
   * 本组件刻意保持同步的纯编排层：取数放这里会把数据获取塞进展示层，
   * 也会让「九个 section 的编排顺序」这类断言被迫改成异步渲染。
   * 需要它的下游（Hero 文案、价值主张、类型卡）从这里分发。
   */
  siteSettings: SiteSettingsView
}>) {
  const citySlug = routeMode === 'prefixed' ? city.slug : undefined
  // section 链接数字统一取单城口径，与链接落点保持一致
  const linkStats = homepage.stats
  // OPT-053：热门商圈与首屏 chips 接运营配置的「精选区域」。
  // 只重排不过滤——过滤等于把没选中的商圈从首页藏起来，是悄悄减少库存曝光。
  // 精选区域为空（当前七城 profile 全空）时原样返回，不改变任何现状。
  const featured = city.profile.featuredRegions
  // OPT-060 / OPT-093：facade 返回的是候选池（该城所有有在营楼盘的商圈，不设上限），
  // 这里先按精选区域重排、再截到配置的张数。顺序不能反——先截再排就只能调这几张的
  // 内部顺序，拉不进后面的商圈，那正是修复前的缺陷；候选池不设上限也是同一个道理。
  // OPT-073：张数由运营在城市站点配置里选（3 或 5），默认 5 等于本特性上线前的写死值。
  const districtCards = orderByFeaturedRegions(homepage.districtCards, featured).slice(
    0,
    city.profile.featuredDistrictCount,
  )
  const heroDistricts = orderByFeaturedRegions(homepage.districts, featured)
  // OPT-060：类型卡封面 = 城市覆盖 → 全局默认（最后一级回落在 HomeTypeCards 里）。
  // 与精选区域一样，刻意留在 unstable_cache 之外——配置变更不打供给侧失效标签。
  const typeCards = resolveTypeCardCovers(siteSettings.typeCards, city.profile.typeCardOverrides)
  const siteJsonLd = buildSiteJsonLd(siteConfig.siteOrigin, siteSettings.siteName, siteSettings.logo?.src)
  return (
    <div className="hm-home">
      <script
        type="application/ld+json"
        // 转义 </script> 防止存储型 XSS：JSON.stringify 不会转义 <，站点名与 logo 都来自后台配置。
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(siteJsonLd) }}
      />
      <HomeHero
        city={city}
        districts={heroDistricts}
        routeMode={routeMode}
        heading={siteSettings.heroHeading}
        slogan={siteSettings.slogan}
      />
      <HomeTypeCards typeSummaries={homepage.typeSummaries} citySlug={citySlug} cards={typeCards} />
      <HomeDistrictBento cards={districtCards} totalAreas={linkStats.businessAreas} citySlug={citySlug} />
      <HomeBuildingsRail buildings={homepage.featuredBuildings} citySlug={citySlug} totalCount={linkStats.buildings} />
      <HomeStatsBand stats={bandStats} avgResponseHours={city.profile.avgResponseHours} />
      <HomeListingsRail listings={homepage.featuredListings} citySlug={citySlug} totalCount={linkStats.listings} />
      <HomeValueProps items={siteSettings.valueProps} />
      <HomeBuildingsRail buildings={homepage.saleBuildings ?? []} citySlug={citySlug} business="sale" />
      <HomeListingsRail listings={homepage.saleListings ?? []} citySlug={citySlug} business="sale" />
      <HomeNearbyRail listings={homepage.nearbyListings} cityName={city.name} citySlug={citySlug} />
      <HomeNewsList articles={homepage.latestArticles} featuredArticle={homepage.featuredArticle} citySlug={citySlug} />
    </div>
  )
}
