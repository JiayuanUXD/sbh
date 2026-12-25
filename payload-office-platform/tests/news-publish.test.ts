import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseArticleFile } from '../scripts/lib/article-content'
import { authenticate, executePublish, preparePublish, readBotCredentials, type Fetch } from '../scripts/lib/news-publish'

const BASE = 'https://example.test'

function article(extraMeta = '') {
  const paragraph = '小团队找办公室，先想清楚每天几个人坐、客户会不会上门，再去看面积和价格，顺序反过来很容易多花钱。'
  const body = `## 先想清楚几个人坐\n\n${Array.from({ length: 30 }, () => paragraph).join('\n\n')}\n\n> 数据截至 2026 年 12 月 15 日 10:00，挂牌价仅供参考。\n`
  const meta = [
    'slug: sample-article',
    'title: 上海小办公室怎么挑',
    'category: guide',
    'excerpt: 摘要',
    'seoTitle: 上海小办公室怎么挑',
    'seoDescription: SEO 描述',
    'coverAlt: 采光明亮的小办公室',
    extraMeta,
  ]
    .filter(Boolean)
    .join('\n')
  return parseArticleFile(`---\n${meta}\n---\n${body}`, 'sample-article.md')
}

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown }

/** 假后端：按路径返回预设结果，模拟登录、会话校验、两阶段发布、前台验收与回退。 */
function fakeBackend(
  options: {
    existing?: boolean
    meNull?: boolean
    publishedPageTitle?: string
    coverStatus?: number
    listHasLink?: boolean
    areaHasLink?: boolean
    expireFirstPatch?: boolean
  } = {},
) {
  const calls: Call[] = []
  let currentStatus: 'draft' | 'published' = 'draft'
  let createdCover: number | null = null
  let loginCount = 0
  let patchAttempt = 0
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetchImpl: Fetch = async (url, init) => {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    calls.push({ method, url, headers, body: init?.body })

    if (u.pathname === '/api/locations') {
      const slug = u.searchParams.get('where[slug][equals]')
      return reply({ docs: slug === 'lujiazui' ? [{ id: 12 }] : [] })
    }
    if (u.pathname === '/api/buildings') {
      // 与线上一致：楼盘接口匿名 403（OPT-130）
      return headers.authorization ? reply({ docs: [{ id: 248 }] }) : reply({ errors: [{ message: '您无权执行此操作。' }] }, 403)
    }
    if (u.pathname === '/api/users/login') {
      loginCount += 1
      return reply({ token: `tkn-${loginCount}` })
    }
    if (u.pathname === '/api/users/me') {
      return reply({ user: options.meNull ? null : { id: 9, email: 'bot@example.test' } })
    }
    if (u.pathname === '/api/media' && method === 'POST') {
      return reply({ doc: { id: 77, url: '/api/media/file/sample-article.jpg?prefix=media' } }, 201)
    }
    if (u.pathname === '/api/media/file/sample-article.jpg') {
      return new Response('jpg', { status: options.coverStatus ?? 200 })
    }
    if (u.pathname === '/api/articles' && method === 'GET') {
      const created = calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/articles'))
      return reply({ docs: options.existing || created ? [{ id: 501, status: currentStatus }] : [] })
    }
    if (u.pathname === '/api/articles' && method === 'POST') {
      const data = JSON.parse(String(init?.body)) as { status: 'draft' | 'published'; coverImage?: number }
      currentStatus = data.status
      createdCover = data.coverImage ?? null
      return reply({ doc: { id: 501, slug: 'sample-article', status: currentStatus } }, 201)
    }
    if (u.pathname === '/api/articles/501' && method === 'GET') {
      return reply({ id: 501, slug: 'sample-article', status: currentStatus, coverImage: createdCover, content: { root: {} } })
    }
    if (u.pathname === '/api/articles/501' && method === 'PATCH') {
      patchAttempt += 1
      if (options.expireFirstPatch && patchAttempt === 1) {
        return reply({ errors: [{ message: '您无权执行此操作。' }] }, 403)
      }
      const patch = JSON.parse(String(init?.body)) as { status?: 'draft' | 'published' }
      if (patch.status) currentStatus = patch.status
      return reply({ doc: { id: 501, slug: 'sample-article', status: currentStatus } })
    }
    if (u.pathname === '/news/sample-article') {
      return new Response(`<h1>${options.publishedPageTitle ?? '上海小办公室怎么挑'}</h1>`, { status: 200 })
    }
    if (u.pathname === '/news') {
      const html = options.listHasLink === false ? '<main>列表</main>' : '<main><a href="/news/sample-article">文章</a></main>'
      return new Response(html, { status: 200 })
    }
    if (u.pathname === '/shanghai/area/lujiazui') {
      const html = options.areaHasLink === false ? '<section>暂无</section>' : '<section><a href="/news/sample-article">相关资讯</a></section>'
      return new Response(html, { status: 200 })
    }
    return reply({ errors: [{ message: 'not found' }] }, 404)
  }
  return { calls, fetchImpl }
}

const now = new Date('2026-10-22T08:00:00.000Z')

describe('preparePublish：只读准备', () => {
  it('解析关联、确认 slug 未占用、初稿请求体恒为 draft；不写', async () => {
    const { calls, fetchImpl } = fakeBackend()
    const plan = await preparePublish({
      article: article('relatedDistricts: lujiazui\nrelatedBuildings: qian-tan-zhong-xin-248'),
      cover: null,
      status: 'published',
      baseUrl: BASE,
      fetchImpl,
      now,
      token: 'tkn-0',
    })
    expect(plan.status).toBe('published')
    expect(plan.publishedAt).toBe(now.toISOString())
    expect(plan.related).toEqual({ relatedDistricts: [12], relatedBuildings: [248] })
    // 初稿请求体始终为 draft，不直接发布
    expect(plan.data).toMatchObject({ slug: 'sample-article', status: 'draft', relatedDistricts: [12], relatedBuildings: [248] })
    expect(plan.data).not.toHaveProperty('publishedAt')
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
    expect(calls.find((c) => c.url.includes('/api/locations'))?.url).toContain('where%5Btype%5D%5Bin%5D=district%2Cbusiness_area')
  })

  it('token 带给楼盘与文章查询', async () => {
    const { calls, fetchImpl } = fakeBackend()
    await preparePublish({ article: article('relatedBuildings: qian-tan-zhong-xin-248'), cover: null, status: 'draft', baseUrl: BASE, fetchImpl, now, token: 'tkn-0' })
    for (const p of ['/api/buildings', '/api/articles']) {
      expect(calls.find((c) => c.url.includes(p))?.headers.authorization).toBe('JWT tkn-0')
    }
  })

  it('关联了楼盘却没登录：报错点名要哪两个环境变量，且不发请求', async () => {
    const { calls, fetchImpl } = fakeBackend()
    await expect(
      preparePublish({ article: article('relatedBuildings: qian-tan-zhong-xin-248'), cover: null, status: 'draft', baseUrl: BASE, fetchImpl, now }),
    ).rejects.toThrow('SBH_BOT_EMAIL')
    expect(calls.some((c) => c.url.includes('/api/buildings'))).toBe(false)
  })

  it('同 slug 已存在就停下，不覆盖', async () => {
    const { fetchImpl } = fakeBackend({ existing: true })
    await expect(preparePublish({ article: article(), cover: null, status: 'draft', baseUrl: BASE, fetchImpl, now })).rejects.toThrow('只新建不覆盖')
  })

  it('关联查不到就停下', async () => {
    const { fetchImpl } = fakeBackend()
    await expect(
      preparePublish({ article: article('relatedDistricts: nowhere'), cover: null, status: 'draft', baseUrl: BASE, fetchImpl, now }),
    ).rejects.toThrow('nowhere')
  })
})

describe('专用账号登录', () => {
  it('两个环境变量都没设 → null；只设一个 → 报错', () => {
    expect(readBotCredentials({})).toBeNull()
    expect(readBotCredentials({ SBH_BOT_EMAIL: 'a@example.test', SBH_BOT_PASSWORD: 'pw' })).toEqual({ email: 'a@example.test', password: 'pw' })
    expect(() => readBotCredentials({ SBH_BOT_EMAIL: 'a@example.test' })).toThrow('只设了一个')
  })

  it('登录后校验会话，会话无效就停下', async () => {
    const creds = { email: 'bot@example.test', password: 'pw' }
    expect(await authenticate(BASE, fakeBackend().fetchImpl, creds)).toBe('tkn-1')
    await expect(authenticate(BASE, fakeBackend({ meNull: true }).fetchImpl, creds)).rejects.toThrow('/api/users/me')
  })
})

describe('executePublish：两阶段安全发布 + 会话校验 + 全项验收 + 自动回退', () => {
  const cover = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'news-publish-')), 'sample-article.jpg')
  fs.writeFileSync(cover, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const creds = { email: 'bot@example.test', password: 'pw', title: '上海小办公室怎么挑', coverAlt: '采光明亮的小办公室' }

  it('先以 draft 入库读回，再仅 PATCH status 切 published，并验详情页/封面/列表/关联落地页', async () => {
    const { calls, fetchImpl } = fakeBackend()
    const plan = await preparePublish({ article: article('relatedDistricts: lujiazui'), cover, status: 'published', baseUrl: BASE, fetchImpl, now })
    const result = await executePublish(plan, {
      baseUrl: BASE,
      fetchImpl,
      ...creds,
      visibleRelatedDistricts: ['lujiazui'],
    })

    // 1. 登录后必须校验 /api/users/me
    expect(calls.some((c) => c.method === 'GET' && c.url.endsWith('/api/users/me'))).toBe(true)

    // 2. 封面以 article 用途上传
    const upload = calls.find((c) => c.url.endsWith('/api/media'))
    expect(upload?.headers.authorization).toBe('JWT tkn-1')
    expect(JSON.parse(String((upload?.body as FormData).get('_payload')))).toEqual({ alt: '采光明亮的小办公室', usage: 'article' })

    // 3. POST /api/articles 必须先传 status=draft
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/articles'))
    expect(JSON.parse(String(create?.body))).toMatchObject({ status: 'draft', coverImage: 77, relatedDistricts: [12] })

    // 4. PATCH 只传 status 与 publishedAt，不重传正文，不传 _status
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/api/articles/501'))
    expect(JSON.parse(String(patch?.body))).toEqual({ status: 'published', publishedAt: now.toISOString() })

    expect(result).toMatchObject({
      id: 501,
      status: 'published',
      coverImage: 77,
      rolledBackToDraft: false,
      url: `${BASE}/news/sample-article`,
      verifyProblems: [],
    })
  })

  it('登录会话 /api/users/me 返回 null 时立即中止，不上传封面也不建文章', async () => {
    const { calls, fetchImpl } = fakeBackend({ meNull: true })
    const plan = await preparePublish({ article: article(), cover, status: 'published', baseUrl: BASE, fetchImpl, now })
    await expect(executePublish(plan, { baseUrl: BASE, fetchImpl, ...creds })).rejects.toThrow('/api/users/me')
    expect(calls.some((c) => c.url.endsWith('/api/media'))).toBe(false)
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/articles'))).toBe(false)
  })

  it('PATCH 遇到 403 会话失效时自动重新登录换新 token 重试', async () => {
    const { calls, fetchImpl } = fakeBackend({ expireFirstPatch: true })
    const plan = await preparePublish({ article: article(), cover: null, status: 'published', baseUrl: BASE, fetchImpl, now })
    const result = await executePublish(plan, { baseUrl: BASE, fetchImpl, ...creds })
    expect(result.status).toBe('published')
    expect(result.verifyProblems).toEqual([])
    const patches = calls.filter((c) => c.method === 'PATCH')
    expect(patches).toHaveLength(2)
    expect(patches[0]?.headers.authorization).toBe('JWT tkn-1')
    expect(patches[1]?.headers.authorization).toBe('JWT tkn-2')
  })

  it('发布后任一验收失败（如标题缺失/封面 404/落地页无露出）自动 PATCH 回 draft', async () => {
    const { calls, fetchImpl } = fakeBackend({ publishedPageTitle: '别的标题', coverStatus: 404, areaHasLink: false })
    const plan = await preparePublish({ article: article('relatedDistricts: lujiazui'), cover, status: 'published', baseUrl: BASE, fetchImpl, now })
    const result = await executePublish(plan, {
      baseUrl: BASE,
      fetchImpl,
      ...creds,
      visibleRelatedDistricts: ['lujiazui'],
    })
    expect(result.rolledBackToDraft).toBe(true)
    expect(result.status).toBe('draft')
    expect(result.verifyProblems.join('\n')).toContain('详情页 HTML 里找不到文章标题')
    expect(result.verifyProblems.join('\n')).toContain('封面图')
    expect(result.verifyProblems.join('\n')).toContain('关联落地页 /shanghai/area/lujiazui')

    const patches = calls.filter((c) => c.method === 'PATCH')
    expect(patches).toHaveLength(2)
    expect(JSON.parse(String(patches[1]?.body))).toEqual({ status: 'draft' })
  })

  it('目标为 draft：读回接口确认，不切 published 也不看前台页面', async () => {
    const { calls, fetchImpl } = fakeBackend()
    const plan = await preparePublish({ article: article(), cover: null, status: 'draft', baseUrl: BASE, fetchImpl, now })
    const result = await executePublish(plan, { baseUrl: BASE, fetchImpl, ...creds })
    expect(result.status).toBe('draft')
    expect(result.rolledBackToDraft).toBe(false)
    expect(result.verifyProblems).toEqual([])
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
    expect(calls.some((c) => c.url.includes('/news'))).toBe(false)
  })
})
