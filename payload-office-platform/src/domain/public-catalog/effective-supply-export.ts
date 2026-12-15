/**
 * 统一有效供给只读导出契约（供日更取数脚本与前后台对账复用）。
 *
 * 复用 `effectiveSupplySqlFrom`（与前台列表 / 详情 / 落地页 / sitemap 同一份谓词）与
 * `buildAreaLandingStatsQuery`（与区域落地页同一份分位数 SQL），不在路由层复制任何一条有效供给条件。
 */
import { buildAreaLandingStatsQuery, mapAreaLandingStatsRow } from './area-landing-sql'
import type { AreaLandingStatsRow } from './area-landing'
import { effectiveSupplySqlFrom } from './effective-supply-sql'
import { createSearchContext, type SearchContext } from './types'

export type EffectiveSupplyBusinessType = 'lease' | 'sale'

export type EffectiveSupplyExportQuery = Readonly<{
  city: string
  businessType: EffectiveSupplyBusinessType
}>

export type EffectiveSupplyExportPayload = Readonly<{
  asOf: string
  city: string
  businessType: EffectiveSupplyBusinessType
  total: number
  listingIds: readonly number[]
  districts: readonly AreaLandingStatsRow[]
  businessAreas: readonly AreaLandingStatsRow[]
}>

const CITY_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 解析并校验只读接口查询参数；非法参数返回 null（由路由返回 400）。 */
export function parseEffectiveSupplyExportQuery(searchParams: URLSearchParams): EffectiveSupplyExportQuery | null {
  const cityRaw = (searchParams.get('city') ?? 'shanghai').trim().toLowerCase()
  if (!CITY_SLUG_PATTERN.test(cityRaw)) return null
  const businessTypeRaw = (searchParams.get('businessType') ?? 'lease').trim().toLowerCase()
  if (businessTypeRaw !== 'lease' && businessTypeRaw !== 'sale') return null
  return { city: cityRaw, businessType: businessTypeRaw }
}

/** 查询当前有效供给的全部房源 ID（升序稳定输出），与前台有效供给谓词 100% 同源。 */
export function buildEffectiveListingIdsQuery(ctx: SearchContext): Readonly<{ text: string; values: unknown[] }> {
  const text = `SELECT l.id::int AS id ${effectiveSupplySqlFrom()} ORDER BY l.id ASC`
  return { text, values: [ctx.asOf, null, ctx.city, ctx.businessType ?? null] }
}

export function mapEffectiveListingIdRow(row: Readonly<Record<string, unknown>>): number {
  const raw = typeof row.id === 'string' ? Number(row.id) : row.id
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error('effective_listing_id_row_invalid')
  }
  return raw
}

export type PoolQueryRunner = Readonly<{
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: T[] }>
}>

/**
 * 顺序执行三段轻查询（单连接串行，避免突发占满 DB 连接池）：
 * 1. 确认目标城市存在且启用（不存在返回 null → 404）
 * 2. 读取有效房源 ID 列表（`effectiveSupplySqlFrom`）
 * 3. 读取行政区 / 商圈同口径统计（`buildAreaLandingStatsQuery`）
 */
export async function queryEffectiveSupplyExport(
  pool: PoolQueryRunner,
  query: EffectiveSupplyExportQuery,
  asOf: Date = new Date(),
): Promise<EffectiveSupplyExportPayload | null> {
  const cityRes = await pool.query(
    `SELECT 1 AS ok FROM locations WHERE type = 'city' AND status = 'active' AND slug = $1 LIMIT 1`,
    [query.city],
  )
  if (cityRes.rows.length === 0) return null

  const ctx: SearchContext = createSearchContext(query.city, asOf, query.businessType)
  const idsQuery = buildEffectiveListingIdsQuery(ctx)
  const idsRes = await pool.query(idsQuery.text, idsQuery.values)
  const listingIds = idsRes.rows.map(mapEffectiveListingIdRow)

  const statsQuery = buildAreaLandingStatsQuery(ctx)
  const statsRes = await pool.query(statsQuery.text, statsQuery.values)
  const stats = statsRes.rows.map(mapAreaLandingStatsRow)

  return {
    asOf: ctx.asOf,
    city: query.city,
    businessType: query.businessType,
    total: listingIds.length,
    listingIds,
    districts: stats.filter((s) => s.kind === 'district'),
    businessAreas: stats.filter((s) => s.kind === 'business_area'),
  }
}
