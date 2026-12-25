import { GRAPHQL_POST, REST_GET } from '@payloadcms/next/routes'
import { getPayload, type Payload } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'

import config from '@/payload.config'

/**
 * OPT-130 真库测试：穿过 Payload 的 REST / GraphQL 处理器，确认匿名读不到供给类集合。
 *
 * 单测只证明 access 函数返回 false；这里证明从列表、单条、count、where 探测、GraphQL、
 * 以及别的公开集合的 `depth` 展开，都绕不过去。
 * 前提：migrate + seed 过的库（夹具账号见 scripts/seed.ts）。
 */
const databaseAvailable =
  typeof process.env.DATABASE_URL === 'string' && process.env.DATABASE_URL.startsWith('postgres')

const COLLECTIONS = [
  ['listings', 'Listings'],
  ['buildings', 'Buildings'],
  ['merchants', 'Merchants'],
  ['brokers', 'Brokers'],
] as const

describe.skipIf(!databaseAvailable)('供给类集合读侧准入（真实 PostgreSQL）', () => {
  let payload: Payload
  let staffToken: string

  async function rest(pathAndQuery: string, token?: string) {
    const url = new URL(`http://localhost${pathAndQuery}`)
    const handler = REST_GET(config) as unknown as (
      req: Request,
      ctx: { params: Promise<{ slug: string[] }> },
    ) => Promise<Response>
    const res = await handler(
      new Request(url, { headers: token ? { Authorization: `JWT ${token}` } : {} }),
      { params: Promise.resolve({ slug: url.pathname.replace(/^\/api\//, '').split('/') }) },
    )
    return { status: res.status, text: await res.text() }
  }

  async function graphql(query: string, token?: string): Promise<string> {
    const handler = GRAPHQL_POST(config) as unknown as (req: Request) => Promise<Response>
    const res = await handler(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}) },
        body: JSON.stringify({ query }),
      }),
    )
    return res.text()
  }

  beforeAll(async () => {
    payload = await getPayload({ config })
    // 权限最小的后台账号也要读得到：资讯脚本用的就是只有两个菜单的角色
    const login = await payload.login({
      collection: 'users',
      data: { email: 'e2e-csr@example.com', password: 'Test1234!' },
    })
    staffToken = login.token as string
  }, 120_000)

  it.each(COLLECTIONS)('匿名读 %s：列表 / 单条 / count / where 探测全部 403', async (slug) => {
    const { docs } = await payload.find({ collection: slug, limit: 1, depth: 0, overrideAccess: true })
    const paths = [`/api/${slug}?limit=1`, `/api/${slug}/count`, `/api/${slug}?where[id][greater_than]=0&select[id]=true`]
    if (docs[0]) paths.push(`/api/${slug}/${docs[0].id}`)
    for (const path of paths) expect((await rest(path)).status, path).toBe(403)
  })

  it.each(COLLECTIONS)('匿名 GraphQL 读 %s 拿不到数据', async (_slug, field) => {
    const body = JSON.parse(await graphql(`{ ${field}(limit: 1) { totalDocs docs { id } } }`))
    expect(body.errors?.length).toBeGreaterThan(0)
    expect(body.data?.[field] ?? null).toBeNull()
  })

  it.each(COLLECTIONS)('后台账号读 %s 照常 200', async (slug) => {
    expect((await rest(`/api/${slug}?limit=1&depth=0`, staffToken)).status).toBe(200)
  })

  it('公开集合 depth 展开带不出楼盘与商户：关系停在 id', async () => {
    const { docs } = await payload.find({ collection: 'building-merchant-relations', limit: 5, depth: 0, overrideAccess: true })
    expect(docs.length, 'seed 应有楼盘商户关系，否则本条什么都没验').toBeGreaterThan(0)
    const anon = await rest('/api/building-merchant-relations?limit=5&depth=2')
    if (anon.status === 403) return
    for (const doc of JSON.parse(anon.text).docs as Array<Record<string, unknown>>) {
      expect(typeof doc.building).not.toBe('object')
      expect(typeof doc.merchant).not.toBe('object')
    }
  })
})
