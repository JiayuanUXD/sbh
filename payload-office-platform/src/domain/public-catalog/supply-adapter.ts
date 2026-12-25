/**
 * 公开目录查询供给适配器（Supply Adapter）
 *
 * 设计依据：specs/frontend-mvp/design.md §3.1、§8、§17；specs/backend-mvp M4.7
 *
 * 职责：
 *   - 定义 Facade 与"统一有效供给服务"之间的契约接口；
 *   - 提供生产实现 `createPayloadSupplyAdapter()`：查询层用 `getEffectiveSupplyWhere`
 *     粗筛 + `getPausedListingIds` 排除举报暂停，取候选后批量 `resolveEffectiveSupplies`
 *     精筛（商户 §8-§10，OPT-034 起直接读 listings.merchant，不再经关系表），
 *     保证前台、预览、楼盘聚合、Dashboard 对同一房源可见性结论一致（M4 验收门）。
 *
 * 守护不变量（FRONTEND_AGENT.md §6.1）：
 *   - 适配器是 Facade 唯一的数据入口，禁止在 Facade 内部直接拼 Payload where；
 *   - 有效供给判定统一走 `@/domain/review/effective-supply` 谓词，绝不内联旧
 *     `status=available` 口径（F1.6：过渡适配器已删除）。
 *
 * 注意：
 *   - 接口返回 `Listing` / `Building` / `Location` 原始 Payload 文档；
 *   - Facade 在拿到文档后立即通过 mapper 投影为 DTO，组件不消费原始文档；
 *   - 精筛在适配器内部完成，Facade 只负责内存排序与分页。
 *
 * MVP 计数口径：列表 / 楼内房源取候选（limit 上限 500）后精筛数长度，
 *   与前台 / 详情完全一致；超过 500 的极端场景会封顶，属后续优化点。
 */

import { unstable_cache } from "next/cache";
import type { PopulateType, Where } from "payload";
import type {
  Building,
  Listing,
  Location,
  Page,
  Article,
} from "@/payload-types";
import {
  getEffectiveSupplyWhere,
  getPausedListingIds,
} from "@/domain/review/effective-supply";
import { createEffectiveSupplyPayloadPort } from "@/domain/review/effective-supply-payload-port";
import {
  resolveEffectiveSupplies,
  toId,
} from "@/domain/review/effective-supply-snapshot";
import {
  getPublicBuildingWhere,
  isPublicBuilding,
} from "@/domain/supply/public-building";
import {
  createSearchContext,
  type SearchContext,
  type ListingSearchInput,
} from "./types";
import type { CoordinatesViewModel, PublicRouteIdentity } from "./contracts";
import { mapBuildingCity, mapCoordinates, mapMedia, resolveListingPrice } from "./mappers";
import { buildAreaLandingStatsQuery, mapAreaLandingStatsRow } from "./area-landing-sql";
import type { AreaLandingStatsRow } from "./area-landing";
import {
  matchesPriceFilter,
  rowsFromListings,
  type ListingScanRow,
} from "./listing-scan";
import type { RecommendationCandidate } from "@/domain/recommendation/detail-recommendations";
import type { BuildingsSelect, ListingsSelect } from "@/payload-types";
import { EFFECTIVE_SUPPLY_AGGREGATE_FROM, effectiveSupplySqlFrom } from "./effective-supply-sql";
import {
  buildListingPageQuery,
  buildListingFacetsQuery,
  buildRecommendationCandidatesQuery,
  type RecommendationScope,
} from "./listing-query-sql";
import { articleSearchClauses } from "@/domain/search/article-where";
import { capTotalPages, isCapped } from "./page-cap";
import { buildPagination } from "./stable-sort";
import type { ListingPageSelection, ScanFacets } from "./listing-scan";
import {
  PUBLIC_BUILDING_METADATA_SQL,
  PUBLIC_BUILDING_SLUG_ORDER_SQL,
  buildBuildingPageQuery,
  type BuildingMetadataRow,
  type BuildingPageSelection,
  type BuildingSlugOrderRow,
  type BuildingSqlResult,
} from "./building-query-sql";
import { BUILDINGS_CATEGORY_TAG, buildingsCityTag } from "./cache-tags";
import type { BuildingSearchInput } from "./building-search";

/**
 * 公开目录供给适配器契约
 *
 * 所有方法都接受 SearchContext，确保子查询在同一 asOf / 时区 / 渠道下解析。
 * 返回的文档视为"已过有效供给谓词"；任何失效场景返回空数组或 null，不抛错。
 */
export type HomepageBuildingCandidate = Readonly<{
  id: number;
  groupKey: string;
}>;
export type HomepageSaleBuildingCandidate = Readonly<{
  id: number;
  slug: string;
  groupKey: string;
  listingCount: number;
  saleArea: number;
}>;
export type HomepageListingCandidate = Readonly<{
  id: number;
  slug: string;
  isFeatured: boolean;
  groupKey: string;
}>;
export type HomepageListingAggregate = Readonly<{
  count: number;
  types: readonly Readonly<{ type: string | null; count: number; coverId: number }>[];
  nearbyCandidates: readonly Readonly<{ id: number; slug: string; coordinates: CoordinatesViewModel | null }>[];
}>;
export type HomepageBuildingOverview = Readonly<{
  count: number;
  representatives: readonly Building[];
  areas: readonly Readonly<{ slug: string; names: readonly string[] }>[];
  candidates?: readonly HomepageBuildingCandidate[];
}>;

export interface SupplyAdapter {
  findBuildingPageSelection?(input: BuildingSearchInput, ctx: SearchContext): Promise<BuildingPageSelection>;
  findEffectiveBuildingsByIds?(ids: readonly number[], ctx: SearchContext): Promise<readonly Building[]>;
  /** 首页楼盘计数、商圈代表摘要与全城轮换候选，不水合城市内所有楼盘。 */
  findHomepageBuildingOverview?(ctx: SearchContext, visibleAreaSlugs: readonly string[]): Promise<HomepageBuildingOverview>;
  /** 首页精选房源全站轮换候选：只读取 ID / slug / isFeatured / 分组键，按推荐顺序输出，不水合全城房源。 */
  findHomepageListingCandidates?(ctx: SearchContext): Promise<readonly HomepageListingCandidate[]>;
  /** 首页在售楼盘全站轮换候选：复用统一有效供给 SQL（businessType=sale），仅返回有在售供给的楼盘及聚合面积/套数。 */
  findHomepageSaleBuildingCandidates?(ctx: SearchContext): Promise<readonly HomepageSaleBuildingCandidate[]>;
  /** 首页在售房源全站轮换候选：复用统一有效供给 SQL（businessType=sale），不水合全城房源。 */
  findHomepageSaleListingCandidates?(ctx: SearchContext): Promise<readonly HomepageListingCandidate[]>;
  /** 区域落地页（OPT-119）：整城行政区 / 商圈在有效供给口径下的统计行，一次扫描。 */
  findAreaLandingStats?(ctx: SearchContext): Promise<readonly AreaLandingStatsRow[]>;
  /** 区域落地页「相关资讯」：`relatedDistricts` 命中任一地点 ID 的已发布资讯，按发布时间倒序。 */
  findArticlesByRelatedLocations?(locationIds: readonly number[], limit: number): Promise<readonly Article[]>;
  /** 数据库端筛选、稳定排序与分页；只返回当前页 ID。 */
  findListingPage?(input: ListingSearchInput, ctx: SearchContext): Promise<ListingPageSelection>;
  /** 与目录同谓词的筛选计数，不返回全量候选。 */
  findListingFacets?(input: ListingSearchInput, ctx: SearchContext): Promise<ScanFacets>;
  /** 详情页推荐候选：按商圈 / 行政区 / 同楼盘局部范围直接在库内读取紧凑候选，不扫描全城。 */
  findRecommendationCandidates?(
    scope: RecommendationScope,
    ctx: SearchContext,
  ): Promise<readonly RecommendationCandidate[]>;
  /** 首页聚合计数及附近候选，只读取 ID / 坐标，不展开完整供给集合。 */
  findHomepageListingAggregate?(
    buildingIds: readonly number[] | null, ctx: SearchContext, includeNearby: boolean,
  ): Promise<HomepageListingAggregate>;
  /** 按搜索条件返回有效房源文档（已过谓词，未排序、未分页） */
  findEffectiveListings(
    input: ListingSearchInput,
    ctx: SearchContext,
  ): Promise<readonly Listing[]>;

  /**
   * OPT-068 轻量扫描：与 `findEffectiveListings` 同一套 where / 举报排除 / 精筛，
   * 但只 `select` 行模型需要的字段、`populate` 只展开楼盘 / 区域 / 商户的判定字段，
   * 返回紧凑的 `ListingScanRow`。可选：测试 fake 不实现时，facade 用
   * `findEffectiveListings` 的结果投影成行（见 facade.ts#scanListings）。
   */
  scanEffectiveListings?(
    input: ListingSearchInput,
    ctx: SearchContext,
  ): Promise<readonly ListingScanRow[]>;

  /** 一页粗筛候选精筛后的扫描行；nextPage 按候选页推进，不能按有效行数提前结束。 */
  scanEffectiveListingsPage?(
    input: ListingSearchInput,
    ctx: SearchContext,
    page: number,
    knownTotalPages?: number,
  ): Promise<
    Readonly<{ rows: readonly ListingScanRow[]; nextPage: number | null; totalPages?: number }>
  >;

  /**
   * OPT-068 按 id 回捞本页房源（depth 2，供 mapListingCard）。仍过完整有效供给
   * 谓词：扫描之后才失效的房源在这里被静默丢掉，不会以过期数据出现在页面上。
   * 结果顺序不保证，调用方按 ids 顺序重排。
   */
  findEffectiveListingsByIds?(
    ids: readonly number[],
    ctx: SearchContext,
  ): Promise<readonly Listing[]>;

  /**
   * sitemap 专用：一页有效房源，只取 slug / updatedAt / businessType。
   *
   * 与 findEffectiveListings 的区别和 aggregateEffectiveSupplyByBuildings 一样——
   * 后者「只求一个数」，这里「只求一组 URL」，都不需要把展示模型拼出来。
   *
   * 成本差异是数量级的：findEffectiveListings 走 depth 2，把每套房源的楼盘、城市、
   * 行政区、商圈、地铁、媒体、经纪人全部水合，再映射成完整卡片；sitemap 一个字段
   * 都用不上。真实后果：/sitemap.xml 线上 70 秒无响应，而超时又导致 unstable_cache
   * 写不进去、下次仍然是冷的，形成死循环（见 specs/work-items/OPT-031）。
   *
   * 精筛口径不打折：仍然走同一个 fineFilter，供给商户 / 资质 / 举报暂停
   * 与前台完全一致——sitemap 输出的 URL 必须逐条可达，否则是另一种 SEO 伤害。
   */
  findEffectiveListingsSitemapPage(
    ctx: SearchContext,
    options: Readonly<{ page: number; limit: number }>,
  ): Promise<EffectiveListingSitemapPage>;

  /** 按 slug 返回单个有效房源；不存在或失效返回 null */
  findEffectiveListingBySlug(
    slug: string,
    ctx: SearchContext,
  ): Promise<Listing | null>;

  /** Cityless legacy-route exception; returns no display or inventory data. */
  findListingRouteIdentity(slug: string): Promise<PublicRouteIdentity | null>;

  /** 按 slug 返回有效楼盘；停用、不存在返回 null */
  findEffectiveBuildingBySlug(
    slug: string,
    ctx: SearchContext,
  ): Promise<Building | null>;

  /** Cityless legacy-route exception; returns no display or inventory data. */
  findBuildingRouteIdentity(slug: string): Promise<PublicRouteIdentity | null>;

  /** 楼盘内有效房源（用于楼内列表、聚合和相关推荐） */
  findEffectiveListingsByBuilding(
    buildingId: number | string,
    ctx: SearchContext,
    excludeListingId?: number | string,
  ): Promise<readonly Listing[]>;

  /**
   * 批量聚合多个楼盘的在租面积与在租套数（楼盘卡片「在租 xxx ㎡」「N 套在租」用）。
   *
   * 曾用名 sumEffectiveLeasableAreaByBuildings——只求一个数时这个名字是准的，
   * 加了套数以后继续叫它就是误导，改名同时改了返回形状。
   *
   * 返回 Map<楼盘 id, { area: 面积合计, count: 有效房源计数 }>；两者出自同一条
   * SQL 的同一个 GROUP BY，谓词、asOf、businessType 完全一致，不会出现「面积有数
   * 但套数没有」这种口径分叉。无有效房源的楼盘不出现在 Map 中，调用方据此判定
   * 「暂无在租」——不会有某栋楼出现在 Map 里却是 count: 0 的情况。
   *
   * 与 findEffectiveListingsByBuilding 的区别：本方法只求两个数，不需要把房源
   * 文档取出来。两者是两条独立维护的原始 SQL 字符串——不是「SQL 聚合 vs 逐条
   * isListingEffectivelySupplied 精筛」这种双路径互证，findEffectiveListingsByBuilding
   * 内部同样是手写 SQL（见该方法实现处），从不调用 isListingEffectivelySupplied。
   * scripts/verify-leasable-area-parity.ts 比对两条 SQL 的结果是否一致（面积与
   * 套数都比对），能防住「改一条谓词忘了改另一条」的字符串漂移，但不能替代
   * 「与 isListingEffectivelySupplied 真正同口径」的证明——那需要另一层测试。
   */
  aggregateEffectiveSupplyByBuildings(
    buildingIds: readonly (number | string)[],
    ctx: SearchContext,
  ): Promise<ReadonlyMap<string, Readonly<{ area: number; count: number }>>>;

  /** 当前楼盘周边的有效公开楼盘（排除自身，稳定收束）。 */
  findEffectiveBuildingsNear(
    buildingId: number | string,
    ctx: SearchContext,
    limit: number,
  ): Promise<readonly Building[]>;

  /** 返回所有有效公开楼盘（用于楼盘列表页，按 updatedAt 倒序） */
  findEffectiveBuildings(
    ctx: SearchContext,
    limit?: number,
  ): Promise<readonly Building[]>;

  /** 平台首页计数专用：完整枚举公开楼盘，只读取标识及公开资格字段。 */
  findEffectiveBuildingIdentities?(ctx: SearchContext): Promise<readonly Building[]>;

  /** 返回一页有效公开楼盘（用于 sitemap 等有界全量枚举）。 */
  findEffectiveBuildingsPage(
    ctx: SearchContext,
    options: Readonly<{ page: number; limit: number }>,
  ): Promise<EffectiveBuildingPage>;

  /** 首页精选有效房源（按 isFeatured + updatedAt desc） */
  findFeaturedListings(
    ctx: SearchContext,
    limit?: number,
  ): Promise<readonly Listing[]>;

  /** 当前城市的有效行政区列表（用于 facet 和筛选器） */
  findEffectiveDistricts(ctx: SearchContext): Promise<readonly Location[]>;

  /**
   * 当前城市的前台可见商圈（用于首页「热门商圈」）。
   *
   * 商圈是 Locations 的第三层（城市 > 行政区 > 商圈），与行政区是包含关系而非
   * 同一层——首页此前误用行政区，导致「热门商圈」列出的是黄浦、徐汇这类行政区。
   * 库中商圈达 205 个且多数暂无楼盘，故一律要求 frontendVisible=true，由运营
   * 按需放出。
   */
  findEffectiveBusinessAreas(ctx: SearchContext): Promise<readonly Location[]>;

  /**
   * 城市中心坐标（locations 表 type=city 行的 centerLatitude/Longitude）。
   * 未配置或不成对时返回 null——首页「核心商圈房源」整段不渲染。
   * 可选方法：既有测试假适配器无需实现。
   */
  findCityCenter?(
    ctx: SearchContext,
  ): Promise<Readonly<{ latitude: number; longitude: number }> | null>;

  /** 按 listing slug 复核有效性（用于询盘目标校验）；不抛错，失效返回 null */
  assertEffectiveListingBySlug(
    slug: string,
    ctx: SearchContext,
  ): Promise<Listing | null>;

  /**
   * 按 slug 返回全站已发布公开页面；草稿、删除或不存在返回 null
   *
   * F6.1：只读取 status=published 的页面，草稿/删除/不存在返回 null。
   * 用于内容页路由 /pages/[slug] 与首页 slug='home' 渲染。
   */
  findPublishedPageBySlug(slug: string): Promise<Page | null>;

  /**
   * 返回全站所有已发布公开页面（用于 sitemap）
   *
   * F6.4：仅返回 status=published 且未逻辑删除的页面，按 updatedAt 倒序。
   * limit 用于规模拆分；MVP 单文件 sitemap，默认 1000。
   */
  findPublishedPages(limit?: number): Promise<readonly Page[]>;

  /**
   * 首页精选楼盘（用于「精选楼盘」分区）
   *
   * 仅返回有封面的公开楼盘（公开判定走 `getPublicBuildingWhere`）。
   * 排序：recommendedOrder 升序在前（PG ASC 默认 NULLS LAST，未设置的排后），
   * updatedAt 倒序兜底，保证既有运营手填权重、又有近更新自然顺序。
   * depth=2 以便 coverImage / district 在 mapper 一次填充到位。
   */
  findFeaturedBuildings(
    ctx: SearchContext,
    limit?: number,
  ): Promise<readonly Building[]>;

  /**
   * 全站首页资讯（用于「资讯中心」分区）
   *
   * 仅返回 status=published 且未逻辑删除的资讯，按 publishedAt 倒序。
   * depth=2 以便 coverImage 填充为 Media。草稿、未来发布、删除均不返回。
   */
  findLatestArticles(limit?: number): Promise<readonly Article[]>;

  /**
   * 首页主推资讯（用于「资讯中心」左侧大图）
   *
   * 仅返回 status=published、isHomeFeatured=true 且未逻辑删除的资讯。
   * depth=2 以便 coverImage 填充为 Media。若无主推返回 null。
   */
  findHomeFeaturedArticle?(): Promise<Article | null>;

  /**
   * 全站资讯列表（用于 /news 列表页，分页）
   *
   * 仅返回 status=published 且未逻辑删除的资讯，按 publishedAt 倒序。
   * page 从 1 起，pageSize 控制每页条数；depth=2 填充 coverImage。
   */
  findPublishedArticles(
    options: Readonly<{ page?: number; pageSize?: number; q?: string }>,
  ): Promise<{ docs: readonly Article[]; totalDocs: number }>;

  /**
   * 按 slug 返回全站已发布资讯（用于 /news/[slug] 详情页）
   *
   * 仅 status=published 且未逻辑删除；depth=3 以便关联楼盘/区域填充。
   * 草稿、删除、不存在返回 null。
   */
  findPublishedArticleBySlug(slug: string): Promise<Article | null>;
}

/**
 * sitemap 专用的房源条目：只有生成 URL 与 lastmod 所需的三个字段。
 *
 * 刻意不是 Listing：sitemap 不需要展示模型，把完整 Listing 传出去会诱使调用方
 * 顺手多读字段，下一次「只加一个字段」就把成本又加回来了。
 */
export type EffectiveListingSitemapEntry = Readonly<{
  slug: string;
  updatedAt: string | null;
  businessType: string | null;
}>;

export type EffectiveListingSitemapPage = Readonly<{
  docs: readonly EffectiveListingSitemapEntry[];
  totalPages?: number;
  page: number;
  hasNextPage: boolean;
  nextPage: number | null;
}>;

export type EffectiveBuildingPage = Readonly<{
  docs: readonly Building[];
  totalPages?: number;
  page: number;
  hasNextPage: boolean;
  nextPage: number | null;
}>;

/**
 * 适配器调用上下文：包含 search 输入与 SearchContext
 *
 * Facade 内部使用，将 input + ctx 一并传给 adapter。
 */
export type AdapterCallContext = {
  input: ListingSearchInput;
  ctx: SearchContext;
};

/**
 * 适配器工厂类型
 *
 * Facade 接受工厂函数（懒构造）或实例；默认使用 `createPayloadSupplyAdapter()`。
 */
export type SupplyAdapterFactory = () => SupplyAdapter;

/**
 * 默认适配器实例（懒单例）
 *
 * 生产路径使用 PayloadSupplyAdapter（消费统一有效供给服务输出）。
 * 测试与页面可通过 setDefaultSupplyAdapterFactory 注入替换实现。
 */
let defaultAdapter: SupplyAdapter | null = null;
let defaultFactory: SupplyAdapterFactory | null = null;

export function setDefaultSupplyAdapterFactory(
  factory: SupplyAdapterFactory | null,
): void {
  defaultFactory = factory;
  defaultAdapter = null;
}

export function getDefaultSupplyAdapter(): SupplyAdapter {
  if (!defaultAdapter) {
    defaultAdapter = defaultFactory
      ? defaultFactory()
      : createPayloadSupplyAdapter();
  }
  return defaultAdapter;
}

/**
 * 测试 / 预览用：重置默认适配器缓存
 *
 * 生产路径不应调用。
 */
export function __resetDefaultSupplyAdapterForTest(): void {
  defaultAdapter = null;
}

// ---------------------------------------------------------------------------
// 生产实现：统一有效供给谓词 + 逐条精筛
// ---------------------------------------------------------------------------

const QUERY_PAGE_SIZE = 200;
export const PUBLIC_CATALOG_CANDIDATE_LIMIT = 1_000;

/**
 * 每页 1000 个候选，精筛后独立缓存紧凑行，避免全城数据超过缓存单条 2MB 上限。
 */
export const LISTING_SCAN_PAGE_SIZE = 1_000;

/**
 * 扫描只取行模型（`listing-scan.ts#rowFromListing`）、精筛（`buildEffectiveSnapshot`
 * 读 building.city / merchant.*）与价格归一（`resolveListingPrice` 读 price / rent /
 * rentUnit / businessType）会碰的字段。线上实测：depth 2 全字段每 200 条 1.5 秒
 * 8.2MB，收窄后 0.27 秒 1.4MB——这份清单就是收益本身，加字段前先量。
 */
export const LISTING_SCAN_SELECT = {
  slug: true,
  title: true,
  listingType: true,
  buildingForm: true,
  businessType: true,
  area: true,
  price: true,
  rent: true,
  rentUnit: true,
  isFeatured: true,
  updatedAt: true,
  building: true,
  merchant: true,
} satisfies ListingsSelect<true>;

/**
 * 关联文档同样只展开判定字段：楼盘 → 城市 / 区域 / 商圈 / 坐标（facet、推荐候选、
 * 首页附近房源），区域 → `isLocation` 守卫要的四个字段，商户 → 精筛 §9–§10 要的
 * 启停 / 资质 / 到期 / 服务城市。
 */
export const LISTING_SCAN_POPULATE = {
  buildings: {
    slug: true,
    name: true,
    city: true,
    district: true,
    businessDistrict: true,
    latitude: true,
    longitude: true,
  },
  locations: { name: true, slug: true, type: true, status: true },
  merchants: {
    status: true,
    qualificationStatus: true,
    qualificationExpiresAt: true,
    serviceCities: true,
  },
} satisfies PopulateType;
const RELATED_BUILDING_CANDIDATE_LIMIT = 500;

/** 目录与 sitemap 只消费楼盘摘要；画廊、媒体列表与编辑内容留给详情查询。 */
const BUILDING_SUMMARY_SELECT = {
  slug: true,
  name: true,
  address: true,
  grade: true,
  summary: true,
  status: true,
  operationalStatus: true,
  deletedAt: true,
  updatedAt: true,
  recommendedOrder: true,
  city: true,
  district: true,
  businessDistrict: true,
  nearestMetro: true,
  coverImage: true,
  latitude: true,
  longitude: true,
  completionDate: true,
  developerAndScale: { typicalFloorArea: true },
  buildingServices: { airConditioning: true, network: true, parkingFee: true },
} satisfies BuildingsSelect<true>;

const BUILDING_SUMMARY_POPULATE = {
  locations: { name: true, slug: true, type: true, status: true },
  media: {
    alt: true,
    url: true,
    filename: true,
    mimeType: true,
    prefix: true,
    width: true,
    height: true,
    blurDataUrl: true,
    sizes: true,
    focalX: true,
    focalY: true,
  },
} satisfies PopulateType;

/** 房源卡片与楼内房源列表只消费卡片字段；避免回捞整套画廊、楼盘画廊与富文本详情。 */
const LISTING_CARD_SELECT = {
  slug: true,
  title: true,
  listingType: true,
  businessType: true,
  area: true,
  floor: true,
  seats: true,
  decorationStatus: true,
  availableFrom: true,
  isFeatured: true,
  updatedAt: true,
  price: true,
  rent: true,
  rentUnit: true,
  coverImage: true,
  highlights: true,
  building: true,
  merchant: true,
} satisfies ListingsSelect<true>;

const LISTING_CARD_POPULATE = {
  // totalFloors 只用来把精确楼层换算成高 / 中 / 低层（public-floor.ts），不进 DTO
  buildings: { ...BUILDING_SUMMARY_SELECT, totalFloors: true },
  ...BUILDING_SUMMARY_POPULATE,
  merchants: LISTING_SCAN_POPULATE.merchants,
} satisfies PopulateType;

const ROUTE_CITY_POPULATE = {
  locations: { name: true, slug: true, type: true, status: true },
} satisfies PopulateType;

const LISTING_ROUTE_IDENTITY_POPULATE = {
  buildings: { city: true },
  ...ROUTE_CITY_POPULATE,
} satisfies PopulateType;

type ListingRouteProjection = Readonly<{
  slug: string;
  building: Record<string, unknown>;
}>;

type BuildingRouteProjection = Readonly<{
  slug: string;
  city: Record<string, unknown>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 价格精筛：`priceUnit` 是单位断言，`priceMin`/`priceMax` 是它之上的数值断言。
 *
 * 两件事写在一个函数里，因为它们共用同一个判据来源——`resolveListingPrice` 归一
 * 出的 `PriceViewModel`——且共享同一个硬前提：**缺 `priceUnit` 时整段不生效**。
 *
 * 「缺单位时区间不生效」是刻意的裁定，不是偷懒：元/月、元/㎡/天、元/工位/月三个
 * 量纲不可通约，拿 `amount` 直接比大小得到的既不是「便宜的房源」也不是「贵的房源」，
 * 只是一个随单位分布漂移的随机子集。与其给出一个看起来正常、实则无意义的结果集，
 * 不如让这个条件明确地什么都不做——解析层（`parseListingSearchInput`）已经保证缺
 * 单位的区间连 input 都进不来，这里是失效点上的第二道守卫，供绕过 URL 直接构造
 * `ListingSearchInput` 的调用方（facet 剥离、测试、未来的内部编排）兜底。
 *
 * 与楼盘详情供给区的 `building-supply.ts#matchesInput` 是同一条不变量、同一套判据：
 *   - 单位不等于 `priceUnit` 的房源不入选，即使金额落在区间内；
 *   - 无价格的房源（「面议」）**选单位时仍然入选、给区间时不入选**。两者不矛盾：
 *     区间是数值断言，面议既不满足也无法比较；而单位断言对一条没有报价的房源
 *     无从证伪，剔掉它等于让它从列表和「另有 N 套按 X 报价」计数里同时消失
 *     （facet 只统计非空价格），即本页最该避免的「悄悄藏起库存」。
 *
 * 判 `displayUnit` 而不是判 `rentUnit` 列：`resolveListingPrice` 已经把结构化
 * `price.*` 与过渡期旧列 `rent`/`rentUnit` 归一成同一个 `PriceViewModel`，
 * 两种表示在这里没有分叉。判旧列则会两头出错——现行房源的 `rent_unit` 停在
 * `defaultValue: 'rmb-sqm-day'` 上（`Listings.ts` 里该字段 `condition: () => false`，
 * 表单上根本不出现），既会错杀真按元/月报价的房源，也会错放旧列碰巧对上的房源。
 */
function filterByPrice(
  listings: readonly Listing[],
  input: ListingSearchInput,
): Listing[] {
  // OPT-068：判定本体在 listing-scan.ts#matchesPriceFilter（扫描行也用它），
  // 这里只负责把原始文档的价格归一后交给同一条裁定。
  if (!input.priceUnit) return [...listings];
  return listings.filter((listing) =>
    matchesPriceFilter(resolveListingPrice(listing), input),
  );
}

function readListingRouteProjection(
  value: unknown,
): ListingRouteProjection | null {
  if (
    !isRecord(value) ||
    typeof value.slug !== "string" ||
    !isRecord(value.building)
  ) {
    return null;
  }
  return { slug: value.slug, building: value.building };
}

function readBuildingRouteProjection(
  value: unknown,
): BuildingRouteProjection | null {
  if (
    !isRecord(value) ||
    typeof value.slug !== "string" ||
    !isRecord(value.city)
  ) {
    return null;
  }
  return { slug: value.slug, city: value.city };
}

function proximitySquared(a: Building, b: Building): number | null {
  if (
    typeof a.latitude !== "number" ||
    typeof a.longitude !== "number" ||
    typeof b.latitude !== "number" ||
    typeof b.longitude !== "number"
  )
    return null;
  const latitude = a.latitude - b.latitude;
  const longitude = a.longitude - b.longitude;
  return latitude * latitude + longitude * longitude;
}

/** Rank the complete locality-bounded candidate set before applying a limit. */
export function rankRelatedBuildingsByProximity(
  current: Building,
  candidates: readonly Building[],
  limit: number,
): Building[] {
  return candidates
    .filter((building) => String(building.id) !== String(current.id))
    .sort((a, b) => {
      const pa = proximitySquared(current, a);
      const pb = proximitySquared(current, b);
      if (pa != null && pb != null && pa !== pb) return pa - pb;
      if (pa != null && pb == null) return -1;
      if (pa == null && pb != null) return 1;
      return a.id - b.id;
    })
    .slice(0, limit);
}

/**
 * 生产供给适配器：查询层 `getEffectiveSupplyWhere` 粗筛 + 举报暂停排除 +
 * 批量 `resolveEffectiveSupplies` 精筛，与发布 endpoint、C 端口径完全一致。
 */
export function createPayloadSupplyAdapter(): SupplyAdapter {
  // 懒加载 payload，避免在模块顶层触发配置初始化
  let payloadCache: Awaited<
    ReturnType<(typeof import("payload"))["getPayload"]>
  > | null = null;

  async function getPayload() {
    if (!payloadCache) {
      const { getPayload } = await import("payload");
      const config = (await import("@/payload.config")).default;
      payloadCache = await getPayload({ config });
    }
    return payloadCache;
  }

  /** 单一 Payload 查询端口边界，供统一有效供给服务复用。 */
  async function getPayloadQueryPort() {
    return createEffectiveSupplyPayloadPort(await getPayload());
  }

  async function hydrateScanRelations(docs: readonly Record<string, unknown>[]) {
    const payload = await getPayload();
    const ids = (field: "building" | "merchant") => [...new Set(docs
      .map(doc => doc[field])
      .filter((id): id is number | string => typeof id === "number" || typeof id === "string"))];
    const buildingIds = ids("building");
    const merchantIds = ids("merchant");
    // 批量读取唯一关系，避免 Payload 为每条房源重复展开同一楼盘和商户。
    const [buildings, merchants] = await Promise.all([
      buildingIds.length ? payload.find({ collection: "buildings",
        where: { id: { in: buildingIds } }, depth: 1,
        select: LISTING_SCAN_POPULATE.buildings,
        populate: { locations: LISTING_SCAN_POPULATE.locations },
        limit: buildingIds.length, pagination: false }) : { docs: [] },
      merchantIds.length ? payload.find({ collection: "merchants",
        where: { id: { in: merchantIds } }, depth: 0,
        select: LISTING_SCAN_POPULATE.merchants,
        limit: merchantIds.length, pagination: false }) : { docs: [] },
    ]);
    const byBuilding = new Map(buildings.docs.map(doc => [String(doc.id), doc]));
    const byMerchant = new Map(merchants.docs.map(doc => [String(doc.id), doc]));
    return docs.map(doc => ({ ...doc,
      building: typeof doc.building === "object" ? doc.building : byBuilding.get(String(doc.building)) ?? null,
      merchant: typeof doc.merchant === "object" ? doc.merchant : byMerchant.get(String(doc.merchant)) ?? null,
    }));
  }

  async function scanEffectiveListingsPage(
    input: ListingSearchInput,
    ctx: SearchContext,
    page: number,
    knownTotalPages?: number,
  ): Promise<
    Readonly<{ rows: readonly ListingScanRow[]; nextPage: number | null; totalPages?: number }>
  > {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new Error("无效的房源扫描页码");
    if (knownTotalPages != null && (!Number.isSafeInteger(knownTotalPages) || knownTotalPages < page))
      throw new Error("无效的房源扫描总页数");
    const where = await buildListingWhere(input, ctx);
    if (!where) return { rows: [], nextPage: null };
    const payload = await getPayload();
    const result = await payload.find({
      collection: "listings",
      where,
      depth: 0,
      select: LISTING_SCAN_SELECT,
      sort: "id",
      limit: LISTING_SCAN_PAGE_SIZE,
      page,
      ...(knownTotalPages != null ? { pagination: false } : {}),
    });
    if (knownTotalPages != null) {
      if (result.docs.length === 0 || (page < knownTotalPages && result.docs.length !== LISTING_SCAN_PAGE_SIZE)) {
        throw new Error("房源扫描分页缺少粗筛候选");
      }
      if (page === knownTotalPages) {
        // 无计数查询仍使用固定页偏移；额外检查末尾边界，拒绝扫描期间新增的下一页。
        const boundary = await payload.find({ collection: "listings", where,
          depth: 0, select: {}, sort: "id", limit: 1,
          page: knownTotalPages * LISTING_SCAN_PAGE_SIZE + 1, pagination: false });
        if (boundary.docs.length > 0) throw new Error("房源扫描总页数发生变化");
      }
    }
    const nextPage = knownTotalPages != null
      ? (page < knownTotalPages ? page + 1 : null)
      : (result.hasNextPage ? (result.nextPage ?? null) : null);
    if (
      knownTotalPages == null && result.hasNextPage &&
      (nextPage == null ||
        !Number.isSafeInteger(nextPage) ||
        nextPage !== page + 1)
    ) {
      throw new Error("房源扫描分页未按顺序推进");
    }
    const kept = await fineFilter(
      await hydrateScanRelations(result.docs as unknown as Record<string, unknown>[]),
      new Date(ctx.asOf),
    );
    return { rows: rowsFromListings(filterByPrice(kept, input)), nextPage, totalPages: knownTotalPages ?? result.totalPages };
  }

  async function findAllListings(
    where: Where,
    depth: number,
    sort = "id",
  ): Promise<Listing[]> {
    const payload = await getPayload();
    async function readPage(page: number, docs: Listing[]): Promise<Listing[]> {
      const result = await payload.find({
        collection: "listings",
        where,
        depth,
        sort,
        limit: QUERY_PAGE_SIZE,
        page,
      });
      docs.push(...(result.docs as Listing[]));
      if (docs.length >= PUBLIC_CATALOG_CANDIDATE_LIMIT) {
        return docs.slice(0, PUBLIC_CATALOG_CANDIDATE_LIMIT);
      }
      if (!result.hasNextPage || result.nextPage == null) return docs;
      return readPage(result.nextPage, docs);
    }
    return readPage(1, []);
  }

  function relationId(value: unknown): number | string | null {
    if (typeof value === "number" || typeof value === "string") return value;
    if (value && typeof value === "object" && "id" in value) {
      const id = (value as { id?: unknown }).id;
      if (typeof id === "number" || typeof id === "string") return id;
    }
    return null;
  }

  function relationSlug(value: unknown): string | null {
    if (value && typeof value === "object" && "slug" in value) {
      const slug = (value as { slug?: unknown }).slug;
      if (typeof slug === "string") return slug;
    }
    return null;
  }

  function normalizeNearbyBuildingLimit(limit: number): number {
    if (!Number.isFinite(limit)) return 0;
    return Math.max(0, Math.floor(limit));
  }

  async function findPublicBuildingsPage(
    ctx: SearchContext,
    options: Readonly<{ page: number; limit: number }>,
    stablePagination: boolean,
    identitiesOnly = false,
  ): Promise<EffectiveBuildingPage> {
    const payload = await getPayload();
    const page = Math.max(1, Math.floor(options.page));
    const limit = Math.min(500, Math.max(1, Math.floor(options.limit)));
    const result = await payload.find({
      collection: "buildings",
      where: {
        ...getPublicBuildingWhere(),
        "city.slug": { equals: ctx.city },
      } as unknown as Where,
      depth: identitiesOnly ? 1 : 2,
      limit,
      page,
      sort: stablePagination ? ["-updatedAt", "id"] : "-updatedAt",
      select: identitiesOnly ? {
        slug: true, name: true, status: true, operationalStatus: true,
        deletedAt: true, city: true, district: true,
      } : BUILDING_SUMMARY_SELECT,
      populate: identitiesOnly ? ROUTE_CITY_POPULATE : BUILDING_SUMMARY_POPULATE,
    });
    return {
      docs: (result.docs as Building[]).filter((building) =>
        isPublicBuilding(building),
      ),
      totalPages: result.totalPages,
      page,
      hasNextPage: result.hasNextPage,
      nextPage: result.nextPage ?? null,
    };
  }

  async function resolveBuildingIdsByDistrict(
    districtSlugs: readonly string[],
    ctx: SearchContext,
  ): Promise<number[] | undefined> {
    if (districtSlugs.length === 0) return undefined;
    return collectBuildingIds(
      {
        "city.slug": { equals: ctx.city },
        "district.slug": { in: [...districtSlugs] },
      },
      "区域",
    );
  }

  async function findAllPublicBuildings(ctx: SearchContext, identitiesOnly = false): Promise<readonly Building[]> {
    const docs: Building[] = [];
    const seen = new Set<number>();
    const append = (entries: readonly Building[]) => {
      for (const entry of entries) {
        if (seen.has(entry.id)) throw new Error("公开楼盘目录出现跨页重复");
        seen.add(entry.id);
        docs.push(entry);
      }
    };
    const pageSize = identitiesOnly ? 500 : 200;
    let expectedPages: number | undefined;
    let page = 1;
    while (true) {
      const result = await findPublicBuildingsPage(ctx, { page, limit: pageSize }, true, identitiesOnly);
      if (page === 1 && typeof result.totalPages === "number") expectedPages = result.totalPages;
      if (expectedPages !== undefined && (result.totalPages !== expectedPages
        || result.hasNextPage !== (page < expectedPages))) throw new Error("公开楼盘目录分页未连续推进");
      append(result.docs);
      if (!result.hasNextPage) return docs;
      // 触顶或缺页时显式失败，不能把部分结果当作完整目录。
      if (page * pageSize >= 250_000) throw new Error("公开楼盘目录超过安全枚举上限");
      if (result.nextPage !== page + 1) throw new Error("公开楼盘目录分页未连续推进");
      page = result.nextPage;
    }
  }

  /** 仅枚举 ID；Payload 的 include select 自动保留 id，空选择不加载展示字段。 */
  async function collectBuildingIds(
    where: Where,
    label: string,
  ): Promise<number[]> {
    const payload = await getPayload();
    const ids: number[] = [];
    const pageSize = PUBLIC_CATALOG_CANDIDATE_LIMIT;
    const maximumCandidates = 250_000;
    async function readPage(page: number): Promise<number[]> {
      const result = await payload.find({
        collection: "buildings",
        where,
        depth: 0,
        select: {},
        limit: pageSize,
        page,
        sort: "id",
      });
      ids.push(
        ...result.docs.flatMap((doc) => {
          const id = toId(doc.id);
          return typeof id === "number" ? [id] : [];
        }),
      );
      if (!result.hasNextPage) return ids;
      if (page * pageSize >= maximumCandidates) {
        throw new Error(`${label}楼盘超过安全枚举上限`);
      }
      if (
        result.nextPage == null ||
        !Number.isSafeInteger(result.nextPage) ||
        result.nextPage !== page + 1
      ) {
        throw new Error(`${label}楼盘分页未按顺序推进`);
      }
      return readPage(result.nextPage);
    }
    return readPage(1);
  }

  /**
   * 关键词关联命中只在当前城市的前台可见楼盘中执行，分页收集 ID，
   * 不展开媒体/供给，避免一次搜索水合整份楼盘目录。
   */
  async function resolveBuildingIdsByKeyword(
    keyword: string,
    ctx: SearchContext,
  ): Promise<number[]> {
    return collectBuildingIds(
      {
        ...getPublicBuildingWhere(),
        "city.slug": { equals: ctx.city },
        or: [
          { name: { contains: keyword } },
          { "district.name": { contains: keyword } },
          { "businessDistrict.name": { contains: keyword } },
          { "nearestMetro.name": { contains: keyword } },
        ],
      },
      "关键词",
    );
  }

  /**
   * 有效供给 where 片段（查询层粗筛）+ 举报暂停排除。
   * 与 method-specific 约束合并后作为 payload.find 的 where。
   */
  async function baseEffectiveWhereWithoutCity(
    asOf: Date,
    businessType?: SearchContext["businessType"],
  ): Promise<Where> {
    const payload = await getPayloadQueryPort();
    const where: Where = {
      ...getEffectiveSupplyWhere(
        asOf,
        businessType ? { businessType } : undefined,
      ),
    };
    // §5 举报暂停：查 listing-reports 拿到被暂停的 listing IDs，not_in 排除
    const pausedIds = await getPausedListingIds(payload);
    if (pausedIds.length > 0) {
      where.id = { not_in: pausedIds };
    }
    return where;
  }

  // ctx.businessType 在此生效：所有绑定城市的公开查询（列表、精选、推荐、在租面积
  // 聚合）都经过这里。不经过它的只有 findListingRouteIdentity —— 详情页直链必须能
  // 访问任何有效房源，租售都要，故那里刻意不过滤。
  async function baseEffectiveWhere(ctx: SearchContext): Promise<Where> {
    return {
      ...(await baseEffectiveWhereWithoutCity(
        new Date(ctx.asOf),
        ctx.businessType,
      )),
      "building.city.slug": { equals: ctx.city },
    };
  }

  /**
   * 批量解析候选的有效供给，保留 eligible 文档。文档需 depth≥1 已展开
   * building / merchant——OPT-034 起商户直接读 listing.merchant，精筛是纯
   * 内存计算，不再查 listing-merchant-relations，也就不再有那层 N+1。
   */
  async function fineFilter(
    docs: readonly Record<string, unknown>[],
    asOf: Date,
  ): Promise<Listing[]> {
    const payload = await getPayloadQueryPort();
    const supplies = await resolveEffectiveSupplies(payload, docs, asOf);
    const kept: Listing[] = [];
    for (const doc of docs) {
      const listingId = toId(doc.id);
      const supply =
        listingId === null ? null : (supplies.get(String(listingId)) ?? null);
      if (supply?.eligible) kept.push(doc as unknown as Listing);
    }
    return kept;
  }

  async function findEffectiveListingBySlugInCity(
    slug: string,
    ctx: SearchContext,
  ): Promise<Listing | null> {
    const payload = await getPayload();
    const asOf = new Date(ctx.asOf);
    const where = await baseEffectiveWhere(ctx);
    where.slug = { equals: slug };
    const result = await payload.find({
      collection: "listings",
      where,
      limit: 1,
      depth: 3,
      pagination: false,
    });
    const kept = await fineFilter(
      result.docs as unknown as Record<string, unknown>[],
      asOf,
    );
    return kept[0] ?? null;
  }

  /**
   * 列表 / 扫描共用的粗筛 where（OPT-068 起单一来源）。
   *
   * 返回 null 表示「区域筛选解析不到任何楼盘」——结果集必然为空，调用方直接短路，
   * 不再打房源表。
   */
  async function buildListingWhere(
    input: ListingSearchInput,
    ctx: SearchContext,
  ): Promise<Where | null> {
    // 解析 district → building IDs
    let buildingIds: number[] | undefined;
    if (input.district && input.district.length > 0) {
      const resolved = await resolveBuildingIdsByDistrict(input.district, ctx);
      if (!resolved || resolved.length === 0) return null;
      buildingIds = resolved;
    }

    const where = await baseEffectiveWhere(ctx);

    if (input.listingType && input.listingType.length > 0) {
      where.listingType = { in: [...input.listingType] };
    }
    if (input.buildingForm && input.buildingForm.length > 0) {
      where.buildingForm = { in: [...input.buildingForm] };
    }
    if (input.businessArea && input.businessArea.length > 0) {
      where["building.businessDistrict.slug"] = { in: [...input.businessArea] };
    }
    if (input.metro && input.metro.length > 0) {
      where["building.nearestMetro.slug"] = { in: [...input.metro] };
    }
    if (input.areaMin != null || input.areaMax != null) {
      const areaWhere: Record<string, number> = {};
      if (input.areaMin != null) areaWhere.greater_than_equal = input.areaMin;
      if (input.areaMax != null) areaWhere.less_than_equal = input.areaMax;
      where.area = areaWhere;
    }
    // 价格的三个条件（`priceUnit` / `priceMin` / `priceMax`）**整组不下推**到
    // where，全部交给 `filterByPrice` 在内存里做。三条理由各自独立成立：
    //
    //   1. where 无法表达「同一计价单位内比大小」。缺 `priceUnit` 时，
    //      `where.rent = { greater_than_equal: 3 }` 会把 3 元/㎡/天、3 元/月、
    //      3 元/工位/月 放进同一次比较——三个不可通约的量纲，比出来的结果没有
    //      任何含义，却是一个**看不见的生效条件**（URL 上 `?priceMax=6` 就够了）。
    //      单位闸门现在由解析层与 `filterByPrice` 一起守，与楼盘详情供给区
    //      的 `matchesInput` 同一裁定。
    //   2. `rent` / `rentUnit` 是错的列。两者都是过渡期保留的旧字段（见
    //      `Listings.ts` 里那段注释：`rentUnit` 甚至 `condition: () => false`，
    //      表单上不出现），现行房源的金额与单位写在结构化 `price.*` 组里。
    //      对 `rent` 做区间会把这些房源整批判为不匹配；`rentUnit` 更糟——它带
    //      `defaultValue: 'rmb-sqm-day'`，于是一条结构化定价 25000 元/月、旧列
    //      停在默认值的房源，会被 `where.rentUnit = { equals: 'rmb-month' }`
    //      直接排除。不是「筛窄了」，是「筛掉的正是该留的」。
    //   3. `rentUnit` 只覆盖 3 个取值，`PriceDisplayUnit` 有 12 个。按旧列下推
    //      等于只对 3/12 生效、其余 9 个静默放行——用户选了「元/总价」却拿到
    //      全部单位的房源，页面上也没有任何地方说没筛。半生效比不生效更坏：
    //      它看起来正常。
    //
    // 代价是候选集不再被价格预先收窄，多出来的行由 `PUBLIC_CATALOG_CANDIDATE_LIMIT`
    // 兜底。这与有效供给精筛、举报暂停排除本来就在内存里做是同一量级的取舍。
    // 真要把候选集收回来，唯一正确的下推目标是结构化列
    // （`price.period` + `price.unit`，注意 basis 'total' 对应 DB 的 'suite'），
    // 且必须与旧列 or 合并才不漏掉尚未回填结构化价格的存量房源——那是一次
    // 独立的性能改动，不是本次修复的一部分。
    if (input.availableBefore) {
      // availableFrom 为空或早于等于 availableBefore
      where.or = [
        { availableFrom: { exists: false } },
        { availableFrom: { less_than_equal: input.availableBefore } },
      ];
    }
    if (input.q) {
      const keywordBuildingIds = await resolveBuildingIdsByKeyword(
        input.q,
        ctx,
      );
      const keywordWhere: Where = {
        or: [
          { title: { contains: input.q } },
          ...(keywordBuildingIds.length > 0
            ? [{ building: { in: keywordBuildingIds } }]
            : []),
        ],
      };
      const existingAnd = Array.isArray(where.and) ? where.and : [];
      where.and = [...existingAnd, keywordWhere];
    }
    if (buildingIds) {
      where.building = { in: buildingIds };
    }

    // Read every coarse candidate in stable ID order. The Facade performs the
    // requested global sort and pagination only after the fine filter.
    return where;
  }

  const inFlightCityQueries = new Map<string, Promise<unknown>>();
  const cachedSlugOrderByCity = new Map<string, () => Promise<number[]>>();

  function coalesceCityQuery<T>(key: string, run: () => Promise<T>): Promise<T> {
    const existing = inFlightCityQueries.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const pending = run();
    inFlightCityQueries.set(key, pending);
    const forget = () => {
      if (inFlightCityQueries.get(key) === pending) inFlightCityQueries.delete(key);
    };
    pending.then(forget, forget);
    return pending;
  }

  function isMissingNextCacheError(error: unknown): boolean {
    return error instanceof Error && error.message.includes("incrementalCache missing");
  }

  async function loadBuildingSlugOrder(city: string): Promise<number[]> {
    const payload = await getPayload();
    const result = await payload.db.pool.query<BuildingSlugOrderRow>(
      PUBLIC_BUILDING_SLUG_ORDER_SQL,
      [city],
    );
    if (result.rows.length > 250_000) throw new Error("公开楼盘目录超过安全枚举上限");
    for (const row of result.rows) {
      if (!Number.isSafeInteger(row.id) || typeof row.slug !== "string") {
        throw new Error("无效的公开楼盘摘要");
      }
    }
    return [...result.rows]
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(row => row.id);
  }

  /**
   * 按城市读取 `slug.localeCompare` 次序的楼盘 ID 数组。
   *
   * 楼盘列表的筛选/排序/页码千变万化，爬虫带随机参数可轻松穿透外层分页缓存；
   * 但全城 `slug` 次序只依赖 `city`，走 `unstable_cache`（挂本城楼盘失效 tag，300s）
   * + `coalesceCityQuery` 并发合并后，冷筛选不再并发拉全城，杜绝公网 PG `ClientWrite` 占满连接池。
   * 在非 Next 请求上下文（单测 / 脚本，无 incrementalCache）自动回退直连并保留并发合并。
   */
  async function readBuildingSlugOrder(ctx: SearchContext): Promise<number[]> {
    const city = ctx.city;
    return coalesceCityQuery(`slug-order:${city}`, async () => {
      let cachedFn = cachedSlugOrderByCity.get(city);
      if (!cachedFn) {
        cachedFn = unstable_cache(
          async () => loadBuildingSlugOrder(city),
          ["public-building-slug-order", city],
          {
            tags: [BUILDINGS_CATEGORY_TAG, buildingsCityTag(city)],
            revalidate: 300,
          },
        );
        cachedSlugOrderByCity.set(city, cachedFn);
      }
      try {
        const cached = await cachedFn();
        if (Array.isArray(cached)) return cached;
      } catch (error) {
        if (!isMissingNextCacheError(error)) throw error;
      }
      return loadBuildingSlugOrder(city);
    });
  }

  async function readBuildingMetadata(ctx: SearchContext): Promise<BuildingMetadataRow[]> {
    return coalesceCityQuery(`metadata:${ctx.city}`, async () => {
      const payload = await getPayload();
      const result = await payload.db.pool.query<BuildingMetadataRow>(PUBLIC_BUILDING_METADATA_SQL, [ctx.city]);
      if (result.rows.length > 250_000) throw new Error("公开楼盘目录超过安全枚举上限");
      return result.rows.filter(row => {
        if (!Number.isSafeInteger(row.id) || typeof row.slug !== "string" || typeof row.name !== "string") {
          throw new Error("无效的公开楼盘摘要");
        }
        return mapBuildingCity({ city: row.city })?.citySlug === ctx.city;
      });
    });
  }

  async function hydrateBuildingIds(ids: readonly number[], ctx: SearchContext): Promise<Building[]> {
    const payload = await getPayload();
    const documents: Building[] = [];
    const readChunk = async (chunk: readonly number[]) => {
      const page = await payload.find({ collection: "buildings",
        where: { ...getPublicBuildingWhere(), "city.slug": { equals: ctx.city }, id: { in: chunk } } as unknown as Where,
        depth: 2, limit: chunk.length, pagination: false,
        select: BUILDING_SUMMARY_SELECT, populate: BUILDING_SUMMARY_POPULATE,
      });
      return (page.docs as Building[]).filter(building =>
        isPublicBuilding(building) && mapBuildingCity(building)?.citySlug === ctx.city);
    };
    for (let start = 0; start < ids.length; start += 200) {
      documents.push(...await readChunk(ids.slice(start, start + 200)));
    }
    return documents;
  }

  async function queryHomepageListingCandidates(ctx: SearchContext): Promise<HomepageListingCandidate[]> {
    const payload = await getPayload();
    const pool = (payload.db as unknown as { pool: {
      query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
    } }).pool;
    const values = [
      new Date(ctx.asOf).toISOString(),
      null,
      ctx.city,
      ctx.businessType ?? null,
      ["traditional-office", "serviced-office", "coworking", "full-floor"],
    ];
    const result = await pool.query(
      `SELECT l.id, l.slug,
        COALESCE(l.is_featured, false) AS is_featured,
        COALESCE(ba.slug, dist.slug, b.slug, 'listing:' || l.id::text) AS group_key
        ${effectiveSupplySqlFrom("LEFT JOIN locations ba ON ba.id = b.business_district_id")}
        AND l.listing_type::text = ANY($5::text[])
        ORDER BY COALESCE(l.is_featured, false) DESC,
          date_trunc('milliseconds', l.updated_at) DESC NULLS LAST,
          l.id ASC`,
      values,
    );
    return result.rows.map((row) => {
      if (
        !Number.isSafeInteger(row.id) ||
        typeof row.slug !== "string" ||
        typeof row.is_featured !== "boolean" ||
        typeof row.group_key !== "string"
      ) {
        throw new Error("无效的首页房源轮换候选");
      }
      return {
        id: Number(row.id),
        slug: row.slug,
        isFeatured: row.is_featured,
        groupKey: row.group_key,
      };
    });
  }

  return {
    async findBuildingPageSelection(input, ctx) {
      const ordered = await readBuildingSlugOrder(ctx);
      const query = buildBuildingPageQuery(input, ctx, ordered);
      const payload = await getPayload();
      const result = await payload.db.pool.query<{ result: BuildingSqlResult }>(query.text, query.values);
      const row = result.rows[0]?.result;
      if (!row || ![row.totalDocs, row.withStockTotal, row.withoutStockTotal, row.unfilteredTotalDocs]
        .every(value => Number.isSafeInteger(value) && value >= 0) || !Array.isArray(row.supply)) {
        throw new Error("无效的楼盘目录分页结果");
      }
      const realTotalPages = Math.max(1, Math.ceil(row.totalDocs / input.pageSize));
      return { ...row, page: Math.max(1, input.page), totalPages: capTotalPages(realTotalPages), capped: isCapped(realTotalPages) };
    },
    findEffectiveBuildingsByIds: hydrateBuildingIds,
    async findHomepageBuildingOverview(ctx, visibleAreaSlugs) {
      const rows = await readBuildingMetadata(ctx);
      const count = rows.length;
      const visible = new Set(visibleAreaSlugs);
      const areas = new Map<string, { slug: string; names: string[]; candidates: number[]; index: number }>();
      // PUBLIC_BUILDING_METADATA_SQL 已按 updated_at DESC, id ASC 稳定排序；
      // 稳定 sort 叠加 recommended_order 升序后与 sortForDistrictCards 口径一致（OPT-093）。
      const sortedRows = [...rows].sort(
        (a, b) => (a.recommended_order ?? 0) - (b.recommended_order ?? 0),
      );
      for (const row of sortedRows) {
        if (!row.area_slug || !visible.has(row.area_slug)) continue;
        const entry = areas.get(row.area_slug) ?? { slug: row.area_slug, names: [], candidates: [], index: 0 };
        if (entry.names.length < 4) entry.names.push(row.name);
        if (row.cover_id !== null) entry.candidates.push(row.id);
        areas.set(row.area_slug, entry);
      }
      const representatives: Building[] = [];
      let pending = [...areas.values()].filter(area => area.candidates.length > 0);
      // 封面资格交给实际媒体 mapper；无效媒体按旧顺序继续寻找下一楼盘。
      while (pending.length > 0) {
        const docs = await hydrateBuildingIds(pending.map(area => area.candidates[area.index]), ctx);
        const byId = new Map(docs.map(doc => [doc.id, doc]));
        pending = pending.filter(area => {
          const doc = byId.get(area.candidates[area.index]);
          if (doc && mapMedia(doc.coverImage, doc.name)) {
            representatives.push(doc);
            return false;
          }
          area.index++;
          return area.index < area.candidates.length;
        });
      }
      const candidates = sortedRows.map(row => ({
        id: row.id,
        groupKey: row.area_slug ?? row.district_slug ?? row.slug,
      }));
      return { count, representatives, areas: [...areas.values()].map(({ slug, names }) => ({ slug, names })), candidates };
    },
    async findHomepageListingCandidates(ctx) {
      return queryHomepageListingCandidates(ctx);
    },
    async findHomepageSaleBuildingCandidates(ctx) {
      const payload = await getPayload();
      const pool = (payload.db as unknown as { pool: {
        query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
      } }).pool;
      const saleCtx: SearchContext = { ...ctx, businessType: "sale" };
      const values = [
        new Date(saleCtx.asOf).toISOString(),
        null,
        saleCtx.city,
        saleCtx.businessType ?? "sale",
      ];
      const result = await pool.query(
        `SELECT b.id, b.slug,
          COALESCE(ba.slug, dist.slug, b.slug) AS group_key,
          COUNT(l.id)::int AS listing_count,
          COALESCE(SUM(CASE WHEN l.area > 0 THEN l.area ELSE 0 END), 0)::float8 AS sale_area
          ${effectiveSupplySqlFrom("LEFT JOIN locations ba ON ba.id = b.business_district_id")}
          GROUP BY b.id, b.slug, b.recommended_order, b.updated_at, ba.slug, dist.slug
          ORDER BY COALESCE(b.recommended_order, 0) ASC,
            date_trunc('milliseconds', b.updated_at) DESC NULLS LAST,
            b.id ASC`,
        values,
      );
      return result.rows.map((row) => {
        const listingCount = typeof row.listing_count === "string" ? Number(row.listing_count) : row.listing_count;
        const saleArea = typeof row.sale_area === "string" ? Number(row.sale_area) : row.sale_area;
        if (
          !Number.isSafeInteger(row.id) ||
          typeof row.slug !== "string" ||
          typeof row.group_key !== "string" ||
          typeof listingCount !== "number" ||
          !Number.isSafeInteger(listingCount) ||
          listingCount <= 0 ||
          typeof saleArea !== "number" ||
          !Number.isFinite(saleArea) ||
          saleArea < 0
        ) {
          throw new Error("无效的首页在售楼盘轮换候选");
        }
        return {
          id: Number(row.id),
          slug: row.slug,
          groupKey: row.group_key,
          listingCount,
          saleArea,
        };
      });
    },
    async findHomepageSaleListingCandidates(ctx) {
      return queryHomepageListingCandidates({ ...ctx, businessType: "sale" });
    },
    async findAreaLandingStats(ctx) {
      const payload = await getPayload();
      const query = buildAreaLandingStatsQuery(ctx);
      const result = await payload.db.pool.query<Record<string, unknown>>(query.text, query.values);
      return result.rows.map(mapAreaLandingStatsRow);
    },
    async findArticlesByRelatedLocations(locationIds, limit) {
      if (locationIds.length === 0) return [];
      const payload = await getPayload();
      const result = await payload.find({
        collection: "articles",
        where: {
          status: { equals: "published" },
          deletedAt: { exists: false },
          relatedDistricts: { in: [...locationIds] },
        },
        depth: 2,
        pagination: false,
        limit: Math.min(Math.max(limit, 1), 50),
        sort: "-publishedAt",
      });
      return result.docs as readonly Article[];
    },
    async findListingPage(input, ctx) {
      const payload = await getPayload();
      const query = buildListingPageQuery(input, ctx);
      const result = await payload.db.pool.query<{ ids: number[]; total: number; filtered: boolean }>(query.text, query.values);
      const row = result.rows[0];
      if (!row || !Number.isSafeInteger(Number(row.total)) || Number(row.total) < 0 || !Array.isArray(row.ids)) {
        throw new Error("目录分页查询返回无效计数");
      }
      return { ids: row.ids, pagination: buildPagination(Number(row.total), input.page, input.pageSize), filteredByRentUnit: row.filtered };
    },
    async findListingFacets(input, ctx) {
      const payload = await getPayload();
      const query = buildListingFacetsQuery(input, ctx);
      const result = await payload.db.pool.query<{ facets: ScanFacets }>(query.text, query.values);
      const facets = result.rows[0]?.facets;
      if (!facets || !Number.isSafeInteger(facets.totalDocs) || facets.totalDocs < 0) {
        throw new Error("目录筛选查询返回无效计数");
      }
      return facets;
    },
    async findRecommendationCandidates(scope, ctx) {
      const query = buildRecommendationCandidatesQuery(scope, ctx);
      if (!query) return [];
      const payload = await getPayload();
      const result = await payload.db.pool.query<{
        id: number;
        listing_type: string | null;
        business_type: string | null;
        area: number | null;
        price_amount: number | null;
        price_unit: string | null;
        district_id: number | null;
        business_district_id: number | null;
      }>(query.text, query.values);
      return result.rows.map((row) => {
        if (!Number.isSafeInteger(row.id)) {
          throw new Error("推荐候选查询返回无效 ID");
        }
        const area = typeof row.area === "number" && Number.isFinite(row.area) ? row.area : null;
        const priceAmount =
          typeof row.price_amount === "number" && Number.isFinite(row.price_amount)
            ? row.price_amount
            : null;
        return {
          id: row.id,
          listingType: typeof row.listing_type === "string" ? row.listing_type : "",
          businessType: row.business_type === "sale" ? "sale" : "lease",
          area,
          priceAmount,
          priceUnit: typeof row.price_unit === "string" ? row.price_unit : null,
          buildingDistrictId: Number.isSafeInteger(row.district_id) ? row.district_id : null,
          buildingBusinessDistrictId: Number.isSafeInteger(row.business_district_id)
            ? row.business_district_id
            : null,
        };
      });
    },
    async findHomepageListingAggregate(buildingIds, ctx, includeNearby) {
      if (buildingIds?.length === 0) return { count: 0, types: [], nearbyCandidates: [] };
      const payload = await getPayload();
      const pool = (payload.db as unknown as { pool: {
        query: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
      } }).pool;
      const values = [new Date(ctx.asOf).toISOString(), buildingIds, ctx.city, ctx.businessType ?? null];
      const grouped = await pool.query(`SELECT l.listing_type::text AS type,
        COUNT(*)::int AS cnt, MIN(l.id)::int AS cover_id
        ${EFFECTIVE_SUPPLY_AGGREGATE_FROM} GROUP BY l.listing_type`, values);
      const types = grouped.rows.map(row => {
        if ((row.type != null && typeof row.type !== "string") ||
          !Number.isSafeInteger(row.cnt) || Number(row.cnt) < 1 ||
          !Number.isSafeInteger(row.cover_id)) throw new Error("无效的首页供给聚合结果");
        return { type: row.type == null ? null : String(row.type), count: Number(row.cnt), coverId: Number(row.cover_id) };
      });
      const nearby = includeNearby ? await pool.query(`SELECT l.id, l.slug,
        b.latitude::float8 AS latitude, b.longitude::float8 AS longitude
        ${EFFECTIVE_SUPPLY_AGGREGATE_FROM}
        AND b.latitude IS NOT NULL AND b.longitude IS NOT NULL`, values) : { rows: [] };
      const nearbyCandidates = nearby.rows.map(row => {
        if (!Number.isSafeInteger(row.id) || typeof row.slug !== "string") throw new Error("无效的首页附近候选");
        return { id: Number(row.id), slug: row.slug, coordinates: mapCoordinates(row.latitude, row.longitude) ?? null };
      });
      return { count: types.reduce((sum, type) => sum + type.count, 0), types, nearbyCandidates };
    },
    async findEffectiveListings(input, ctx) {
      const asOf = new Date(ctx.asOf);
      const where = await buildListingWhere(input, ctx);
      if (!where) return [];
      const docs = await findAllListings(where, 2);
      const kept = await fineFilter(
        docs as unknown as Record<string, unknown>[],
        asOf,
      );
      return filterByPrice(kept, input);
    },

    async scanEffectiveListings(input, ctx) {
      const rows: ListingScanRow[] = [];
      async function readPage(
        page: number,
      ): Promise<readonly ListingScanRow[]> {
        const result = await scanEffectiveListingsPage(input, ctx, page);
        rows.push(...result.rows);
        return result.nextPage === null ? rows : readPage(result.nextPage);
      }
      return readPage(1);
    },

    scanEffectiveListingsPage,

    async findEffectiveListingsByIds(ids, ctx) {
      if (ids.length === 0) return [];
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf);
      // baseEffectiveWhere 可能已经用 `id.not_in` 排除了举报暂停的房源，
      // 不能直接覆盖 `where.id`，用 and 合并两条 id 约束。
      const where: Where = {
        and: [await baseEffectiveWhere(ctx), { id: { in: [...ids] } }],
      };
      const result = await payload.find({
        collection: "listings",
        where,
        depth: 2,
        limit: ids.length,
        pagination: false,
        select: LISTING_CARD_SELECT,
        populate: LISTING_CARD_POPULATE,
        sort: "id",
      });
      return fineFilter(
        result.docs as unknown as Record<string, unknown>[],
        asOf,
      );
    },

    async findEffectiveListingsSitemapPage(ctx, options) {
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf);
      const where = await baseEffectiveWhere(ctx);
      const page = Math.max(1, Math.floor(options.page));
      const limit = Math.min(500, Math.max(1, Math.floor(options.limit)));

      const result = await payload.find({
        collection: "listings",
        where: where as Where,
        // depth 1 而不是 2：精筛只需要 building.city 的 id 与 merchant 本身，
        // toId() 同时接受 id 与对象，所以一层足够。depth 2 会把城市、行政区、
        // 商圈、地铁整棵关系树拉出来，merchant 展开一层就够精筛用了。
        depth: 1,
        // 只取三类字段：输出用的 slug/updatedAt/businessType，以及精筛要读的
        // building（只用 city id）与 merchant（OPT-034 起 buildEffectiveSnapshot
        // 直接读 listing.merchant，不再查 listing-merchant-relations 关系表——
        // 漏选这个字段会让 merchant 恒为 undefined，精筛恒判 NO_SUPPLY_MERCHANT，
        // sitemap 恒空）。少一个字段精筛口径就会变，多一个字段就是白付钱——
        // 这份清单必须和 buildEffectiveSnapshot 对齐。
        // gallery 已移出：媒体数量不再参与前台可见性判定。
        select: {
          slug: true,
          updatedAt: true,
          businessType: true,
          building: true,
          merchant: true,
        },
        populate: {
          buildings: { city: true },
          merchants: {
            status: true,
            qualificationStatus: true,
            qualificationExpiresAt: true,
            serviceCities: true,
          },
        },
        sort: "id",
        limit,
        page,
      });

      const kept = await fineFilter(
        result.docs as unknown as Record<string, unknown>[],
        asOf,
      );

      return {
        docs: kept
          .map((doc) => {
            const raw = doc as unknown as Record<string, unknown>;
            return {
              slug: typeof raw.slug === "string" ? raw.slug : "",
              updatedAt:
                typeof raw.updatedAt === "string" ? raw.updatedAt : null,
              businessType:
                typeof raw.businessType === "string" ? raw.businessType : null,
            };
          })
          .filter((entry) => entry.slug !== ""),
        totalPages: result.totalPages,
        page,
        hasNextPage: Boolean(result.hasNextPage),
        nextPage: result.nextPage ?? null,
      };
    },

    async findEffectiveListingBySlug(slug, ctx) {
      return findEffectiveListingBySlugInCity(slug, ctx);
    },

    async findListingRouteIdentity(slug) {
      const payload = await getPayload();
      const asOf = new Date();
      const where = await baseEffectiveWhereWithoutCity(asOf);
      where.slug = { equals: slug };
      const result = await payload.find({
        collection: "listings",
        where,
        limit: 1,
        depth: 2,
        pagination: false,
        select: { slug: true, building: true },
        populate: LISTING_ROUTE_IDENTITY_POPULATE,
      });
      const candidate = readListingRouteProjection(result.docs[0]);
      if (!candidate) return null;
      const candidateCity = mapBuildingCity(candidate.building);
      if (!candidateCity) return null;

      const checkWhere: Where = {
        ...where,
        "building.city.slug": { equals: candidateCity.citySlug },
        slug: { equals: candidate.slug },
      };
      const checkResult = await payload.find({
        collection: "listings",
        where: checkWhere,
        limit: 1,
        depth: 2,
        pagination: false,
        select: { slug: true, building: true, merchant: true },
        populate: {
          ...LISTING_ROUTE_IDENTITY_POPULATE,
          merchants: LISTING_SCAN_POPULATE.merchants,
        },
      });
      const kept = await fineFilter(
        checkResult.docs as unknown as Record<string, unknown>[],
        asOf,
      );
      const effective = kept[0] ?? null;
      if (!effective) return null;
      const effectiveCity = mapBuildingCity(effective.building);
      if (!effectiveCity || effectiveCity.citySlug !== candidateCity.citySlug)
        return null;
      return { slug: effective.slug, citySlug: effectiveCity.citySlug };
    },

    async findEffectiveBuildingBySlug(slug, ctx) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "buildings",
        where: {
          ...getPublicBuildingWhere(),
          "city.slug": { equals: ctx.city },
          slug: { equals: slug },
        },
        limit: 1,
        depth: 2,
        pagination: false,
      });
      return (result.docs[0] as Building | undefined) ?? null;
    },

    async findBuildingRouteIdentity(slug) {
      const payload = await getPayload();
      const where: Where = {
        ...getPublicBuildingWhere(),
        slug: { equals: slug },
      };
      const result = await payload.find({
        collection: "buildings",
        where,
        limit: 1,
        depth: 1,
        pagination: false,
        select: { slug: true, city: true },
        populate: ROUTE_CITY_POPULATE,
      });
      const building = readBuildingRouteProjection(result.docs[0]);
      if (!building) return null;
      const city = mapBuildingCity(building);
      return city ? { slug: building.slug, citySlug: city.citySlug } : null;
    },

    async findEffectiveListingsByBuilding(buildingId, ctx, excludeListingId) {
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf);
      const numericBuildingId = Number(buildingId);
      if (!Number.isSafeInteger(numericBuildingId)) return [];
      const excludedListingId =
        excludeListingId == null ? null : Number(excludeListingId);
      if (excludeListingId != null && !Number.isSafeInteger(excludedListingId))
        return [];

      // Keep the effective-supply predicate in SQL for this detail-page path.
      // Payload's nested relationship where can be very slow in local dev when
      // combined with a direct building filter; IDs first keeps rendering fast.
      const sql = `
SELECT l.id
FROM listings l
JOIN buildings  b    ON b.id = l.building_id
JOIN locations  city ON city.id = b.city_id
JOIN locations  dist ON dist.id = b.district_id
JOIN merchants  m    ON m.id = l.merchant_id
WHERE l.building_id = $2
  AND ($3::int IS NULL OR l.id <> $3::int)
  AND l.deleted_at IS NULL
  AND l.publication_status = 'published'
  AND l.review_status = 'approved'
  AND l.supply_visibility_hold = 'normal'
  AND b.status = 'published'
  AND b.operational_status = 'active'
  AND b.deleted_at IS NULL
  AND city.status = 'active'
  AND city.slug = $4
  AND dist.status = 'active'
  AND m.status = 'active'
  AND m.qualification_status = 'valid'
  AND (m.qualification_expires_at IS NULL OR m.qualification_expires_at >= $1)
  AND EXISTS (
    SELECT 1 FROM merchants_rels mr
    WHERE mr.parent_id = m.id AND mr.path = 'serviceCities' AND mr.locations_id = b.city_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_reports rep
    WHERE rep.target_listing_id = l.id AND rep.supply_paused = true
  )
ORDER BY l.id
LIMIT ${PUBLIC_CATALOG_CANDIDATE_LIMIT}
`;
      const pool = (
        payload.db as unknown as {
          pool: {
            query: (
              text: string,
              values: unknown[],
            ) => Promise<{ rows: Array<{ id: number }> }>;
          };
        }
      ).pool;
      const idResult = await pool.query(sql, [
        asOf.toISOString(),
        numericBuildingId,
        excludedListingId,
        ctx.city,
      ]);
      const ids = idResult.rows.map((row) => row.id);
      if (ids.length === 0) return [];

      const result = await payload.find({
        collection: "listings",
        where: { id: { in: ids } } as Where,
        depth: 2,
        pagination: false,
        select: LISTING_CARD_SELECT,
        populate: LISTING_CARD_POPULATE,
        sort: "id",
        limit: ids.length,
      });
      const byId = new Map(
        (result.docs as Listing[]).map((doc) => [String(doc.id), doc]),
      );
      const kept: Listing[] = [];
      for (const id of ids) {
        const doc = byId.get(String(id));
        if (doc) kept.push(doc);
      }
      return kept;
    },

    async aggregateEffectiveSupplyByBuildings(buildingIds, ctx) {
      const aggregates = new Map<string, { area: number; count: number }>();
      if (buildingIds.length === 0) return aggregates;
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf).toISOString();

      // 每个 WHERE / JOIN 子句对应一条有效供给规则，与 getEffectiveSupplyWhere +
      // isListingEffectivelySupplied 的业务口径一一对应（这条对应关系是设计
      // 意图，不是本文件自动验证的——见下方 verify 脚本的能力边界说明）：
      //   l.deleted_at / publication_status / review_status / supply_visibility_hold
      //                                            → getEffectiveSupplyWhere
      //   b.* / city.status / dist.status          → getListingPublicBuildingWhere
      //   JOIN merchants ON l.merchant_id          → §8 房源已设置供给商户（INNER JOIN 排除 NULL）
      //   m.status / qualification_*               → §9 商户启用 + 资质有效
      //   merchants_rels serviceCities = b.city_id → §10 服务城市覆盖楼盘城市
      //   listing_reports.supply_paused            → §5 举报暂停排除
      // scripts/verify-leasable-area-parity.ts 对全部楼盘做的是本方法与
      // findEffectiveListingsByBuilding（同样是纯 SQL 路径）互相校验，面积与套数
      // 都比对，能抓住「两处 SQL 只改了一处」这类漂移，但不比对、也不能证明与
      // 上面这张 TypeScript 规则表的口径一致性；改动任一处规则后仍应重跑，但结果
      // 一致不能替代对 TS 精筛层的人工核对。
      //
      // COUNT(*) 与 SUM(l.area) 同一个 GROUP BY，天然同谓词、同 asOf、同渠道——
      // 不会出现「面积聚合漏了某条件、套数聚合又漏了另一条」这种口径分叉。
      const sql = `
SELECT l.building_id AS bid, SUM(l.area)::float8 AS total, COUNT(*)::int AS cnt
${EFFECTIVE_SUPPLY_AGGREGATE_FROM}
GROUP BY l.building_id
`;
      const pool = (
        payload.db as unknown as {
          pool: {
            query: (
              text: string,
              values: unknown[],
            ) => Promise<{
              rows: Array<{ bid: number; total: number; cnt: number }>;
            }>;
          };
        }
      ).pool;
      const result = await pool.query(sql, [
        asOf,
        buildingIds.map((id) => Number(id)),
        ctx.city,
        ctx.businessType ?? null,
      ]);

      for (const row of result.rows) {
        const cnt = Math.trunc(Number(row.cnt));
        // GROUP BY 只会为至少有一条匹配行的楼盘产出一行，cnt 恒 >= 1；这里仍防御性
        // 校验，非法/非正值一律视为该楼盘无有效供给，不进 Map（调用方按缺失判「暂无在租」）。
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        const total = Number(row.total);
        // area 单独判定「非正/非法即视为 0」：面积字段的数据质量问题（缺失/0）不该
        // 连累套数——套数来自同一批真实存在的有效房源行，与面积是否可信无关。
        // numeric 逐条相加会积累出 160846.65999999997 这类尾数，收敛到 2 位小数。
        const area =
          Number.isFinite(total) && total > 0
            ? Math.round(total * 100) / 100
            : 0;
        aggregates.set(String(row.bid), { area, count: cnt });
      }
      return aggregates;
    },

    async findEffectiveBuildingsNear(buildingId, ctx, limit) {
      const normalizedLimit = normalizeNearbyBuildingLimit(limit);
      if (normalizedLimit === 0) return [];
      const payload = await getPayload();
      const current = (await payload.findByID({
        collection: "buildings",
        id: buildingId,
        depth: 1,
      })) as Building;
      if (!isPublicBuilding(current)) return [];
      if (relationSlug(current.city) !== ctx.city) return [];

      // Prefer the more precise business district; an administrative district
      // is the documented fallback when the former is absent.
      const businessDistrictId = relationId(current.businessDistrict);
      const districtId = relationId(current.district);
      const locality =
        businessDistrictId != null
          ? { businessDistrict: { equals: businessDistrictId } }
          : districtId != null
            ? { district: { equals: districtId } }
            : null;
      if (!locality) return [];

      const result = await payload.find({
        collection: "buildings",
        where: {
          ...getPublicBuildingWhere(),
          "city.slug": { equals: ctx.city },
          ...locality,
        } as unknown as Where,
        depth: 1,
        pagination: false,
        select: BUILDING_SUMMARY_SELECT,
        populate: BUILDING_SUMMARY_POPULATE,
        limit: RELATED_BUILDING_CANDIDATE_LIMIT,
        sort: "id",
      });
      return rankRelatedBuildingsByProximity(
        current,
        (result.docs as Building[]).filter((building) =>
          isPublicBuilding(building),
        ),
        normalizedLimit,
      );
    },

    async findEffectiveBuildings(ctx, limit) {
      if (limit !== undefined) {
        return (await findPublicBuildingsPage(ctx, { page: 1, limit }, false))
          .docs;
      }

      return findAllPublicBuildings(ctx);
    },

    async findEffectiveBuildingsPage(ctx, options) {
      return findPublicBuildingsPage(ctx, options, true);
    },

    async findEffectiveBuildingIdentities(ctx) {
      return findAllPublicBuildings(ctx, true);
    },

    async findFeaturedBuildings(ctx, limit = 18) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "buildings",
        where: {
          ...getPublicBuildingWhere(),
          "city.slug": { equals: ctx.city },
        } as unknown as Where,
        depth: 2, // coverImage + district 一次填充；缺封面楼盘由卡片降级占位
        pagination: false,
        select: BUILDING_SUMMARY_SELECT,
        populate: BUILDING_SUMMARY_POPULATE,
        limit: Math.min(Math.max(limit, 1), PUBLIC_CATALOG_CANDIDATE_LIMIT),
        sort: ["recommendedOrder", "-updatedAt"],
      });
      return (result.docs as Building[]).filter((building) =>
        isPublicBuilding(building),
      );
    },

    async findFeaturedListings(ctx, limit = 18) {
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf);
      const baseWhere = await baseEffectiveWhere(ctx);
      const featuredWhere: Where = {
        ...baseWhere,
        isFeatured: { equals: true },
      };
      const result = await payload.find({
        collection: "listings",
        where: featuredWhere,
        limit: Math.max(limit * 5, limit),
        depth: 2,
        pagination: false,
        select: LISTING_CARD_SELECT,
        populate: LISTING_CARD_POPULATE,
        sort: "-updatedAt",
      });
      let kept = await fineFilter(
        result.docs as unknown as Record<string, unknown>[],
        asOf,
      );
      // 回填：精选不足 limit 时，用非精选的有效房源补足（按 updatedAt 倒序），
      // 保证首页「推荐房源」两行布局在精选数据稀缺时仍能填满，不出现稀疏单行。
      if (kept.length < limit) {
        const excludeIds = kept.map((l) => l.id);
        const existingNotIn =
          (baseWhere.id as { not_in?: unknown[] } | undefined)?.not_in ?? [];
        const combinedExclude = [...existingNotIn, ...excludeIds];
        const fallbackWhere: Where = combinedExclude.length
          ? { ...baseWhere, id: { not_in: combinedExclude } }
          : { ...baseWhere };
        const more = await payload.find({
          collection: "listings",
          where: fallbackWhere,
          limit: (limit - kept.length) * 3,
          depth: 2,
          pagination: false,
          select: LISTING_CARD_SELECT,
          populate: LISTING_CARD_POPULATE,
          sort: "-updatedAt",
        });
        const moreKept = await fineFilter(
          more.docs as unknown as Record<string, unknown>[],
          asOf,
        );
        kept = [...kept, ...moreKept].slice(0, limit);
      }
      return kept;
    },

    async findEffectiveDistricts(ctx) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "locations",
        where: {
          type: { equals: "district" },
          status: { equals: "active" },
          // Locations 的「前台可见」开关此前只被后台地区树用来画标记，C 端查询
          // 没读过它——运营勾掉不生效。接上后运营即可控制哪些商圈进入 C 端。
          // location-protect 保证停用节点会被强制取消勾选，故与 status 不冲突。
          frontendVisible: { equals: true },
          "parent.slug": { equals: ctx.city },
        },
        pagination: false,
        limit: 100,
        sort: "sortOrder",
      });
      return result.docs as readonly Location[];
    },

    async findEffectiveBusinessAreas(ctx) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "locations",
        where: {
          type: { equals: "business_area" },
          status: { equals: "active" },
          frontendVisible: { equals: true },
          // 商圈的 parent 是行政区，城市在再上一层，故按祖父的 slug 过滤
          "parent.parent.slug": { equals: ctx.city },
        },
        pagination: false,
        limit: 200,
        sort: "sortOrder",
        depth: 1, // coverImage 一次填充；缺封面的商圈由 facade 回退到楼盘封面
      });
      return result.docs as readonly Location[];
    },

    async findCityCenter(ctx) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "locations",
        where: {
          slug: { equals: ctx.city },
          type: { equals: "city" },
          status: { equals: "active" },
        } as unknown as Where,
        depth: 0,
        pagination: false,
        limit: 1,
      });
      const doc = result.docs[0] as
        { centerLatitude?: unknown; centerLongitude?: unknown } | undefined;
      const lat =
        typeof doc?.centerLatitude === "number" ? doc.centerLatitude : null;
      const lng =
        typeof doc?.centerLongitude === "number" ? doc.centerLongitude : null;
      if (lat == null || lng == null) return null;
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
      return { latitude: lat, longitude: lng };
    },

    async findLatestArticles(limit = 5) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "articles",
        where: {
          status: { equals: "published" },
          deletedAt: { exists: false }, // articles 启用 trash，排除逻辑删除
        },
        depth: 2, // coverImage 填充为 Media
        pagination: false,
        limit: Math.min(Math.max(limit, 1), 50),
        sort: "-publishedAt",
      });
      return result.docs as readonly Article[];
    },

    async findHomeFeaturedArticle() {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "articles",
        where: {
          status: { equals: "published" },
          deletedAt: { exists: false },
          isHomeFeatured: { equals: true },
        },
        depth: 2,
        pagination: false,
        limit: 1,
        sort: "-publishedAt",
      });
      return (result.docs[0] as Article | undefined) ?? null;
    },

    async findPublishedArticles(options = {}) {
      const payload = await getPayload();
      const page = Math.max(options.page ?? 1, 1);
      const pageSize = Math.min(Math.max(options.pageSize ?? 12, 1), 48);
      // 逐词匹配（词间 AND，词内标题 OR 摘要），见 article-where.ts。
      const searchClauses = articleSearchClauses(options.q?.trim());
      const result = await payload.find({
        collection: "articles",
        where: {
          status: { equals: "published" },
          deletedAt: { exists: false },
          ...(searchClauses.length > 0 ? { and: searchClauses } : {}),
        },
        depth: 2, // coverImage 填充为 Media
        limit: pageSize,
        page,
        sort: "-publishedAt",
      });
      return {
        docs: result.docs as readonly Article[],
        totalDocs: result.totalDocs,
      };
    },

    async findPublishedArticleBySlug(slug) {
      const payload = await getPayload();
      const result = await payload.find({
        collection: "articles",
        where: {
          slug: { equals: slug },
          status: { equals: "published" },
          deletedAt: { exists: false },
        },
        depth: 3, // 关联楼盘/区域填充
        limit: 1,
      });
      return (result.docs[0] as Article | undefined) ?? null;
    },

    async assertEffectiveListingBySlug(slug, ctx) {
      // 与 findEffectiveListingBySlug 同口径（含完整精筛），用于询盘目标校验
      const payload = await getPayload();
      const asOf = new Date(ctx.asOf);
      const where = await baseEffectiveWhere(ctx);
      where.slug = { equals: slug };
      const result = await payload.find({
        collection: "listings",
        where: where as Where,
        limit: 1,
        depth: 2, // 精筛需要 building + merchant + gallery
      });
      const kept = await fineFilter(
        result.docs as unknown as Record<string, unknown>[],
        asOf,
      );
      return kept[0] ?? null;
    },

    async findPublishedPageBySlug(slug) {
      // F6.1：只读取 status=published 且未逻辑删除的页面
      // Pages collection 启用 trash，删除的文档 deletedAt 非空，需排除
      const payload = await getPayload();
      const result = await payload.find({
        collection: "pages",
        where: {
          slug: { equals: slug },
          status: { equals: "published" },
          deletedAt: { exists: false },
        },
        limit: 1,
        depth: 2, // hero.image 填充为 Media
      });
      return (result.docs[0] as Page | undefined) ?? null;
    },

    async findPublishedPages(limit) {
      // F6.4：sitemap 用，仅返回已发布且未删除的页面
      const payload = await getPayload();
      const requestedLimit = limit ?? Number.POSITIVE_INFINITY;
      async function readPage(page: number, docs: Page[]): Promise<Page[]> {
        const result = await payload.find({
          collection: "pages",
          where: {
            status: { equals: "published" },
            deletedAt: { exists: false },
          },
          limit: Math.min(QUERY_PAGE_SIZE, requestedLimit - docs.length),
          page,
          depth: 0,
          sort: "-updatedAt",
        });
        docs.push(...(result.docs as Page[]));
        if (
          docs.length >= requestedLimit ||
          !result.hasNextPage ||
          result.nextPage == null
        ) {
          return docs;
        }
        return readPage(result.nextPage, docs);
      }
      return readPage(1, []);
    },
  };
}
