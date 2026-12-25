/**
 * 公开有效供给只读导出接口（GET /api/public/effective-supply）。
 *
 * 用途：为 `pnpm news:data` 提供与前台列表/落地页 100% 同源的有效房源 ID 集合及各区/商圈分位数统计，
 * 根治 Payload REST 条件无法表达「商户服务城市覆盖 / 生效举报暂停」导致的对账误拦截。
 *
 * 安全边界：
 * - 严格只读，仅返回已在公开页面展示的房源整数 ID 与区域汇总统计，不暴露任何商户/隐私/草稿字段。
 * - 单连接顺序查询 + 30s 公有缓存，避免突发流量压垮连接池。
 */
import { NextResponse } from 'next/server'
import { getPayload } from 'payload'

import config from '@/payload.config'
import {
  parseEffectiveSupplyExportQuery,
  queryEffectiveSupplyExport,
  type PoolQueryRunner,
} from '@/domain/public-catalog/effective-supply-export'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=60'

export async function GET(request: Request): Promise<Response> {
  const parsed = parseEffectiveSupplyExportQuery(new URL(request.url).searchParams)
  if (!parsed) {
    return NextResponse.json(
      { error: 'invalid_query', message: '参数错误：city 需为合法 slug，businessType 仅支持 lease 或 sale' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  try {
    const payload = await getPayload({ config })
    const pool = (payload.db as unknown as { pool?: PoolQueryRunner }).pool
    if (!pool) throw new Error('db_pool_unavailable')

    const data = await queryEffectiveSupplyExport(pool, parsed, new Date())
    if (!data) {
      return NextResponse.json(
        { error: 'city_not_found', message: `城市 ${parsed.city} 不存在或未启用` },
        { status: 404, headers: { 'Cache-Control': CACHE_CONTROL } },
      )
    }

    return NextResponse.json(data, {
      status: 200,
      headers: { 'Cache-Control': CACHE_CONTROL },
    })
  } catch {
    return NextResponse.json(
      { error: 'service_unavailable', message: '有效供给服务暂不可用，请稍后重试' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
