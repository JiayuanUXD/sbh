/**
 * 资讯日更的 REST 发布（OPT-124 + 两阶段安全发布）：
 * 专用后台账号登录 → /api/users/me 会话校验 → 上传封面 → 先以 draft 入库并读回核验
 * → 若目标为 published 则仅 PATCH { status: 'published', publishedAt }
 * → 全项前台验收（详情页 / 封面 / /news 列表 / 关联落地页 / API 读回）
 * → 任一验收失败自动 PATCH 回 draft 止损。
 *
 * 为什么走 REST 而不是 Local API / 直连库：日更由外部定时任务执行，它不该拿到生产库连接串、
 * PAYLOAD_SECRET、COS 密钥。REST 只需要一个后台账号（角色仅给「资讯中心 + 素材库」），
 * 凭据只走内存环境变量，不落盘 token 文件。
 *
 * 只新建、不覆盖：同 slug 已存在（含回收站里的）就停下，改已发布的文章仍走后台人工。
 */
import fs from 'node:fs'
import path from 'node:path'

import { resolveRelated, toArticleData, type ArticleFile, type RelatedIds, type SlugLookup } from './article-content'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

async function bodyText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500)
  } catch {
    return ''
  }
}

async function json(res: Response, what: string): Promise<unknown> {
  if (!res.ok) throw new Error(`${what}失败：HTTP ${res.status} ${await bodyText(res)}`)
  return res.json()
}

function docsOf(body: unknown): Array<Record<string, unknown>> {
  const docs = (body as { docs?: unknown }).docs
  return Array.isArray(docs) ? (docs as Array<Record<string, unknown>>) : []
}

/**
 * 用 REST 把关联 slug 换成 id（只读）。
 * 行政区 / 商圈匿名可读；楼盘接口只对后台账号开放（OPT-130），没有 token 就直接说清楚，不去撞 403。
 */
export function restSlugLookup(baseUrl: string, fetchImpl: Fetch, token?: string): SlugLookup {
  return async (kind, slug) => {
    if (kind === 'building' && !token) throw new Error(`查询楼盘 ${slug} 需要登录：${BOT_CREDENTIALS_HINT}`)
    const params = new URLSearchParams({ 'where[slug][equals]': slug, limit: '1', depth: '0' })
    // 只认行政区 / 商圈，与 Articles.relatedDistricts 的 filterOptions 一致
    if (kind === 'location') params.set('where[type][in]', 'district,business_area')
    const url = `${baseUrl}/api/${kind === 'location' ? 'locations' : 'buildings'}?${params.toString()}`
    const init = kind === 'building' ? { headers: { Authorization: `JWT ${token}` } } : undefined
    const body = await json(await fetchImpl(url, init), `查询${slug}`)
    const id = docsOf(body)[0]?.id
    return typeof id === 'number' ? id : null
  }
}

/** 按 slug 查文章（含草稿与回收站）。 */
export async function findArticleBySlug(
  baseUrl: string,
  fetchImpl: Fetch,
  slug: string,
  token?: string,
): Promise<{ id: number; status: string } | null> {
  const params = new URLSearchParams({ 'where[slug][equals]': slug, limit: '1', depth: '0', trash: 'true' })
  const headers = token ? { Authorization: `JWT ${token}` } : undefined
  const doc = docsOf(await json(await fetchImpl(`${baseUrl}/api/articles?${params.toString()}`, { headers }), '查询文章'))[0]
  return doc && typeof doc.id === 'number' ? { id: doc.id, status: String(doc.status) } : null
}

/** 按 id 读回文章（带鉴权，确认正文、封面与状态均已落库）。 */
export async function getArticleById(
  baseUrl: string,
  fetchImpl: Fetch,
  token: string,
  id: number,
): Promise<{ id: number; slug: string; status: string; coverImage: unknown; hasContent: boolean }> {
  const body = await json(
    await fetchImpl(`${baseUrl}/api/articles/${id}?depth=0`, {
      headers: { Authorization: `JWT ${token}` },
    }),
    `读回文章 #${id}`,
  )
  const doc = (body && typeof body === 'object' && 'doc' in body ? (body as { doc?: Record<string, unknown> }).doc : body) as
    | Record<string, unknown>
    | undefined
  if (!doc || typeof doc.id !== 'number') throw new Error(`读回文章 #${id} 返回结构异常`)
  return {
    id: doc.id,
    slug: String(doc.slug ?? ''),
    status: String(doc.status ?? ''),
    coverImage: doc.coverImage ?? null,
    hasContent: typeof doc.content === 'object' && doc.content !== null,
  }
}

export async function login(baseUrl: string, fetchImpl: Fetch, email: string, password: string): Promise<string> {
  const body = await json(
    await fetchImpl(`${baseUrl}/api/users/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }),
    '登录',
  )
  const token = (body as { token?: unknown }).token
  if (typeof token !== 'string' || token === '') throw new Error('登录成功但没有返回 token')
  return token
}

/** 登录后立刻验证会话有效：/api/users/me 返回 user=null 说明 token 已失效。 */
export async function verifySession(baseUrl: string, fetchImpl: Fetch, token: string): Promise<void> {
  const body = await json(
    await fetchImpl(`${baseUrl}/api/users/me`, {
      headers: { Authorization: `JWT ${token}` },
    }),
    '校验登录会话',
  )
  const user = (body as { user?: unknown }).user
  if (!user || typeof user !== 'object') throw new Error('登录会话校验失败：/api/users/me 返回 user 为 null')
}

export const BOT_CREDENTIALS_HINT = '请在执行环境设置 SBH_BOT_EMAIL / SBH_BOT_PASSWORD（专用发稿账号）'

export type BotCredentials = Readonly<{ email: string; password: string }>

/** 专用账号只从环境变量取；两个都没设返回 null，只设一个按配置错误处理。 */
export function readBotCredentials(env: Readonly<Record<string, string | undefined>>): BotCredentials | null {
  const email = env.SBH_BOT_EMAIL
  const password = env.SBH_BOT_PASSWORD
  if (!email && !password) return null
  if (!email || !password) throw new Error(`SBH_BOT_EMAIL / SBH_BOT_PASSWORD 只设了一个。${BOT_CREDENTIALS_HINT}`)
  return { email, password }
}

/** 登录并确认会话有效。 */
export async function authenticate(baseUrl: string, fetchImpl: Fetch, credentials: BotCredentials): Promise<string> {
  const token = await login(baseUrl, fetchImpl, credentials.email, credentials.password)
  await verifySession(baseUrl, fetchImpl, token)
  return token
}

export type UploadedCover = Readonly<{ id: number; url: string | null }>

/** 上传封面。usage 必须是 article：其它用途（如 listing-photo）会被当成房源实景打满水印。 */
export async function uploadCover(
  baseUrl: string,
  fetchImpl: Fetch,
  token: string,
  file: string,
  alt: string,
): Promise<UploadedCover> {
  const form = new FormData()
  form.set('file', new Blob([fs.readFileSync(file)], { type: 'image/jpeg' }), path.basename(file))
  form.set('_payload', JSON.stringify({ alt, usage: 'article' }))
  const body = await json(await fetchImpl(`${baseUrl}/api/media`, { method: 'POST', headers: { Authorization: `JWT ${token}` }, body: form }), '上传封面')
  const doc = (body as { doc?: { id?: unknown; url?: unknown } }).doc
  if (!doc || typeof doc.id !== 'number') throw new Error('上传封面成功但没有返回 media id')
  return { id: doc.id, url: typeof doc.url === 'string' && doc.url.trim() !== '' ? doc.url : null }
}

export async function createArticle(baseUrl: string, fetchImpl: Fetch, token: string, data: Record<string, unknown>): Promise<{ id: number; slug: string; status: string }> {
  const body = await json(
    await fetchImpl(`${baseUrl}/api/articles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `JWT ${token}` },
      body: JSON.stringify(data),
    }),
    '创建文章',
  )
  const doc = (body as { doc?: Record<string, unknown> }).doc
  if (!doc || typeof doc.id !== 'number') throw new Error('创建文章成功但没有返回 id')
  return { id: doc.id, slug: String(doc.slug), status: String(doc.status) }
}

/**
 * 仅切换自定义 status 字段（不要传 Payload 原生 _status，也不要重发整篇正文）。
 * 若因会话失效返回 401/403，自动重新登录一次再重试。
 */
export async function patchArticleStatus(
  baseUrl: string,
  fetchImpl: Fetch,
  token: string,
  id: number,
  patch: Readonly<{ status: 'draft' | 'published'; publishedAt?: string }>,
  relogin?: () => Promise<string>,
): Promise<{ status: string; token: string }> {
  const send = (jwt: string) =>
    fetchImpl(`${baseUrl}/api/articles/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `JWT ${jwt}` },
      body: JSON.stringify(patch),
    })

  let currentToken = token
  let res = await send(currentToken)
  if ((res.status === 401 || res.status === 403) && relogin) {
    currentToken = await relogin()
    res = await send(currentToken)
  }
  const body = await json(res, `更新文章 #${id} 状态为 ${patch.status}`)
  const doc = (body as { doc?: Record<string, unknown> }).doc
  if (!doc || typeof doc.status !== 'string') throw new Error(`更新文章 #${id} 状态返回结构异常`)
  return { status: doc.status, token: currentToken }
}

export type PublishPlan = Readonly<{
  slug: string
  status: 'draft' | 'published'
  /** 目标为 published 时写入的发布时间；先以 draft 入库，读回通过后再 PATCH 带上它 */
  publishedAt: string | null
  related: RelatedIds
  /** 始终以 draft 组装初稿请求体，保证两阶段可回退 */
  data: Record<string, unknown>
  cover: string | null
}>

export type PublishResult = Readonly<{
  id: number
  slug: string
  status: string
  coverImage: number | null
  coverUrl: string | null
  related: RelatedIds
  url: string
  adminUrl: string
  /** 若目标为 published 但发布后验收未过，自动 PATCH 回 draft */
  rolledBackToDraft: boolean
  /** 验收发现的问题；空数组 = 验收通过 */
  verifyProblems: string[]
}>

/** 发布前的全部只读准备：解析关联、确认 slug 未占用、组装请求体。dry-run 只做到这一步。 */
export async function preparePublish(input: Readonly<{
  article: ArticleFile
  cover: string | null
  status: 'draft' | 'published'
  baseUrl: string
  fetchImpl: Fetch
  now: Date
  /** 专用账号 token：查楼盘必须有；有它时查重也能看到草稿与回收站 */
  token?: string
}>): Promise<PublishPlan> {
  const { article, baseUrl, fetchImpl, token } = input
  const related = await resolveRelated(article, restSlugLookup(baseUrl, fetchImpl, token))
  const existing = await findArticleBySlug(baseUrl, fetchImpl, article.slug, token)
  if (existing) throw new Error(`slug「${article.slug}」已被文章 #${existing.id}（${existing.status}）占用：只新建不覆盖，改稿请走后台`)
  const draftData = toArticleData(article, { status: 'draft', now: input.now })
  const publishedAt = input.status === 'published' ? (article.publishedAt ?? input.now.toISOString()) : (article.publishedAt ?? null)
  return {
    slug: article.slug,
    status: input.status,
    publishedAt,
    related,
    data: { ...draftData, ...related },
    cover: input.cover,
  }
}

function absoluteUrl(baseUrl: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl
  return `${baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`
}

/**
 * 登录 + 会话校验 → 上传封面 → 以 draft 建文章并读回确认
 * →（若目标 published）仅 PATCH status → 全项前台验收 → 失败自动回退 draft。
 */
export async function executePublish(
  plan: PublishPlan,
  input: Readonly<{
    baseUrl: string
    fetchImpl: Fetch
    email: string
    password: string
    title: string
    coverAlt: string | null
    citySlug?: string
    /** 线上检查已确认可见（HTTP 200）的关联区域 slug，用于发布后校验落地页「相关资讯」露出 */
    visibleRelatedDistricts?: readonly string[]
  }>,
): Promise<PublishResult> {
  const { baseUrl, fetchImpl } = input
  const citySlug = input.citySlug ?? 'shanghai'
  const relogin = () => authenticate(baseUrl, fetchImpl, { email: input.email, password: input.password })

  let token = await relogin()
  const uploaded = plan.cover ? await uploadCover(baseUrl, fetchImpl, token, plan.cover, input.coverAlt ?? input.title) : null
  const coverImage = uploaded?.id ?? null
  const coverUrl = uploaded?.url ?? null

  let created: { id: number; slug: string; status: string }
  try {
    created = await createArticle(baseUrl, fetchImpl, token, {
      ...plan.data,
      status: 'draft',
      ...(coverImage !== null ? { coverImage } : {}),
    })
  } catch (error) {
    const orphan = coverImage !== null ? `（封面已上传为 media #${coverImage}，需要的话到后台素材库删掉）` : ''
    throw new Error(`${error instanceof Error ? error.message : String(error)}${orphan}`)
  }

  const verifyProblems: string[] = []
  let finalStatus = created.status
  let rolledBackToDraft = false

  // 第 1 阶段：草稿读回校验（确认正文、封面与状态均落库）
  try {
    const draftBack = await getArticleById(baseUrl, fetchImpl, token, created.id)
    if (draftBack.status !== 'draft') verifyProblems.push(`草稿读回状态异常：期望 draft，实际 ${draftBack.status}`)
    if (!draftBack.hasContent) verifyProblems.push('草稿读回缺少正文 content')
    if (coverImage !== null && Number(draftBack.coverImage) !== coverImage) {
      verifyProblems.push(`草稿读回封面不一致：期望 ${coverImage}，实际 ${String(draftBack.coverImage)}`)
    }
  } catch (error) {
    verifyProblems.push(error instanceof Error ? error.message : String(error))
  }

  if (plan.status === 'published' && verifyProblems.length === 0) {
    // 第 2 阶段：仅 PATCH status（+ publishedAt）
    const patched = await patchArticleStatus(
      baseUrl,
      fetchImpl,
      token,
      created.id,
      { status: 'published', ...(plan.publishedAt ? { publishedAt: plan.publishedAt } : {}) },
      relogin,
    )
    token = patched.token
    finalStatus = patched.status
    if (finalStatus !== 'published') {
      verifyProblems.push(`PATCH 转发布后状态是 ${finalStatus}，期望 published`)
    }

    // 发布后全项验收
    const articlePath = `/news/${encodeURIComponent(plan.slug)}`
    const detailRes = await fetchImpl(`${baseUrl}${articlePath}`)
    if (detailRes.status !== 200) {
      verifyProblems.push(`详情页返回 HTTP ${detailRes.status}`)
    } else if (!(await detailRes.text()).includes(escapeHtml(input.title))) {
      verifyProblems.push('详情页 HTML 里找不到文章标题')
    }

    if (coverUrl) {
      const coverRes = await fetchImpl(absoluteUrl(baseUrl, coverUrl))
      if (coverRes.status !== 200) verifyProblems.push(`封面图 ${coverUrl} 返回 HTTP ${coverRes.status}`)
    }

    const listRes = await fetchImpl(`${baseUrl}/news`)
    if (listRes.status !== 200) {
      verifyProblems.push(`/news 列表页返回 HTTP ${listRes.status}`)
    } else if (!(await listRes.text()).includes(`/news/${plan.slug}`)) {
      verifyProblems.push('/news 列表页 HTML 里找不到新发布文章链接')
    }

    for (const districtSlug of input.visibleRelatedDistricts ?? []) {
      const areaRes = await fetchImpl(`${baseUrl}/${citySlug}/area/${encodeURIComponent(districtSlug)}`)
      if (areaRes.status !== 200) {
        verifyProblems.push(`关联落地页 /${citySlug}/area/${districtSlug} 返回 HTTP ${areaRes.status}`)
      } else if (!(await areaRes.text()).includes(`/news/${plan.slug}`)) {
        verifyProblems.push(`关联落地页 /${citySlug}/area/${districtSlug} 未出现该文章链接`)
      }
    }

    try {
      const publishedBack = await getArticleById(baseUrl, fetchImpl, token, created.id)
      if (publishedBack.status !== 'published') {
        verifyProblems.push(`API 读回状态为 ${publishedBack.status}，期望 published`)
      }
    } catch (error) {
      verifyProblems.push(error instanceof Error ? error.message : String(error))
    }

    // 验收任一项失败 → 自动回退 draft 止损
    if (verifyProblems.length > 0 && finalStatus === 'published') {
      try {
        const reverted = await patchArticleStatus(baseUrl, fetchImpl, token, created.id, { status: 'draft' }, relogin)
        finalStatus = reverted.status
        rolledBackToDraft = finalStatus === 'draft'
      } catch (rollbackError) {
        verifyProblems.push(`自动回退 draft 失败（请立即到后台手动下线）：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
      }
    }
  }

  return {
    id: created.id,
    slug: created.slug,
    status: finalStatus,
    coverImage,
    coverUrl,
    related: plan.related,
    url: `${baseUrl}/news/${plan.slug}`,
    adminUrl: `${baseUrl}/admin/collections/articles/${created.id}`,
    rolledBackToDraft,
    verifyProblems,
  }
}

/** 与 React 文本转义一致的五个字符，标题里有引号时也能在 HTML 里找到。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
}
