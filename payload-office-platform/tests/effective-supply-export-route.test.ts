import { describe, expect, it, vi } from 'vitest'

import {
  buildEffectiveListingIdsQuery,
  parseEffectiveSupplyExportQuery,
  queryEffectiveSupplyExport,
  type PoolQueryRunner,
} from '@/domain/public-catalog/effective-supply-export'
import { createSearchContext } from '@/domain/public-catalog/types'

const getPayloadMock = vi.fn()
vi.mock('payload', () => ({ getPayload: (...args: unknown[]) => getPayloadMock(...args) }))
vi.mock('@/payload.config', () => ({ default: {} }))

import { GET } from '@/app/api/public/effective-supply/route'

describe('effective-supply-export 领域查询', () => {
  it('解析默认参数并拒绝非法 city / businessType', () => {
    expect(parseEffectiveSupplyExportQuery(new URLSearchParams())).toEqual({ city: 'shanghai', businessType: 'lease' })
    expect(parseEffectiveSupplyExportQuery(new URLSearchParams('city=beijing&businessType=sale'))).toEqual({
      city: 'beijing',
      businessType: 'sale',
    })
    expect(parseEffectiveSupplyExportQuery(new URLSearchParams('city=Shanghai!'))).toBeNull()
    expect(parseEffectiveSupplyExportQuery(new URLSearchParams('businessType=rent'))).toBeNull()
  })

  it('SQL 直接复用统一有效供给谓词（含商户服务城市与举报暂停排除）', () => {
    const asOf = new Date('2026-12-15T10:00:00.000Z')
    const q = buildEffectiveListingIdsQuery(createSearchContext('shanghai', asOf, 'lease'))
    expect(q.text).toContain('merchants_rels')
    expect(q.text).toContain('listing_reports')
    expect(q.text).toContain('supply_visibility_hold')
    expect(q.values).toEqual([asOf.toISOString(), null, 'shanghai', 'lease'])
  })

  it('城市不存在返回 null；存在时返回同口径 IDs 与区域统计', async () => {
    const emptyPool: PoolQueryRunner = {
      query: vi.fn(async () => ({ rows: [] })),
    }
    expect(await queryEffectiveSupplyExport(emptyPool, { city: 'nowhere', businessType: 'lease' })).toBeNull()

    const pool: PoolQueryRunner = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ ok: 1 }] })
        .mockResolvedValueOnce({ rows: [{ id: 101 }, { id: 102 }] })
        .mockResolvedValueOnce({
          rows: [
            {
              kind: 'district',
              id: 10,
              slug: 'huangpu',
              name: '黄浦区',
              parent_slug: null,
              parent_name: null,
              listing_count: 2,
              building_count: 1,
              price_sample_count: 2,
              price_min: 4.5,
              price_p25: 4.75,
              price_median: 5.0,
              price_p75: 5.25,
              price_max: 5.5,
              other_unit_count: 0,
              area_median: 200,
              last_updated_at: '2026-12-15T09:00:00.000Z',
            },
          ],
        }),
    }
    const asOf = new Date('2026-12-15T10:00:00.000Z')
    const data = await queryEffectiveSupplyExport(pool, { city: 'shanghai', businessType: 'lease' }, asOf)
    expect(data).toMatchObject({
      asOf: '2026-12-15T10:00:00.000Z',
      city: 'shanghai',
      businessType: 'lease',
      total: 2,
      listingIds: [101, 102],
      businessAreas: [],
    })
    expect(data?.districts).toHaveLength(1)
    expect(data?.districts[0]?.slug).toBe('huangpu')
  })
})

describe('GET /api/public/effective-supply 路由', () => {
  it('非法参数返回 400', async () => {
    const res = await GET(new Request('https://shangban.cc/api/public/effective-supply?businessType=bad'))
    expect(res.status).toBe(400)
  })

  it('城市不存在返回 404，正常返回 200 与公有缓存头', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] })
    getPayloadMock.mockResolvedValue({ db: { pool: { query } } })
    const res404 = await GET(new Request('https://shangban.cc/api/public/effective-supply?city=unknown'))
    expect(res404.status).toBe(404)

    const okQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ ok: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }] })
      .mockResolvedValueOnce({ rows: [] })
    getPayloadMock.mockResolvedValue({ db: { pool: { query: okQuery } } })
    const res200 = await GET(new Request('https://shangban.cc/api/public/effective-supply?city=shanghai&businessType=lease'))
    expect(res200.status).toBe(200)
    expect(res200.headers.get('cache-control')).toContain('max-age=30')
    const body = (await res200.json()) as { total: number; listingIds: number[] }
    expect(body.total).toBe(2)
    expect(body.listingIds).toEqual([1, 2])
  })
})
