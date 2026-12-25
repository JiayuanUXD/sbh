/**
 * 一篇资讯发布前的全部检查（OPT-124 + 日更闸门收口），`news:check` 与 `news:publish` 共用：
 *
 * 1. 内容规则与封面（lintArticle / lintCover，与单测同一份）
 * 2. 日更编辑与站内链接红线（字数上限、seoTitle 含城市名、禁用词、站内链接前缀、末尾声明要素）
 * 3. 数字核对：每个数都要在 numbers.json 里找得到；numbers.json 不能太旧
 * 4. 事实核对：若 numbers.json 声明了 facts（nodeDistricts / segments），逐句核对行政区归属与区段成员完整性
 * 5. 线上核对（可关）：关联的行政区 / 商圈 / 楼盘查得到；正文站内链接返回 200；
 *    关联区域的落地页不公开时只给提醒（详情页会只显示名称、不带链接）
 */
import fs from 'node:fs'

import { articleLinks, articleTexts, lintArticle, lintCover, resolveRelated, type ArticleFile } from './article-content'
import { checkDailyEditorialRules, checkDistrictAttribution, checkSegmentMembers, parseNewsFacts } from './news-facts'
import { checkNumbers, freshnessProblem, parseNumbersFile } from './news-numbers'
import { restSlugLookup, type Fetch } from './news-publish'

export type CheckReport = Readonly<{
  problems: string[]
  warnings: string[]
  numbersChecked: number
  /** 在本次线上检查中返回 HTTP 200 的关联区域 slug，供发布后验收「相关资讯」露出 */
  visibleRelatedDistricts: readonly string[]
}>

export async function runArticleChecks(input: Readonly<{
  article: ArticleFile
  contentDir: string
  numbersFile: string
  maxAgeHours: number
  strict: boolean
  now: Date
  /** 是否启用日更编辑与链接红线（默认 true） */
  dailyPolicy?: boolean
  /** 正文字数上限（默认 1800；传 0 或 null 关闭） */
  maxLength?: number | null
  /** 是否强制要求 numbers.json 包含 facts.nodeDistricts（默认 false，有则必核） */
  requireFacts?: boolean
  /** 城市 slug，用于日更编辑规则与落地页校验（默认取 remote.citySlug 或 'shanghai'） */
  citySlug?: string
  /** null = 跳过线上核对（离线时用；发布前不要跳）。token：文章关联了楼盘时必须有 */
  remote: Readonly<{ baseUrl: string; fetchImpl: Fetch; citySlug: string; token?: string }> | null
}>): Promise<CheckReport> {
  const { article } = input
  const citySlug = input.citySlug ?? input.remote?.citySlug ?? 'shanghai'
  const problems = [...lintArticle(article), ...(await lintCover(input.contentDir, article))]
  const warnings: string[] = []
  const visibleRelatedDistricts: string[] = []

  if (input.dailyPolicy !== false) {
    problems.push(
      ...checkDailyEditorialRules(article, {
        citySlug,
        baseUrl: input.remote?.baseUrl,
        maxLength: input.maxLength,
      }),
    )
  }

  let numbersChecked = 0
  const texts = articleTexts(article)
  try {
    const rawJson: unknown = JSON.parse(fs.readFileSync(input.numbersFile, 'utf8'))
    const numbers = parseNumbersFile(rawJson, input.numbersFile)
    const stale = freshnessProblem(numbers.asOf, input.now, input.maxAgeHours)
    if (stale) problems.push(stale)
    const result = checkNumbers(texts, numbers, { strict: input.strict })
    numbersChecked = result.checked
    for (const t of result.unmatched) problems.push(`数字「${t.raw}${t.unit ?? ''}」在 numbers.json 里找不到出处（${t.source}：…${t.context}…）`)

    const facts = parseNewsFacts(rawJson, input.numbersFile)
    if (input.requireFacts && Object.keys(facts.nodeDistricts).length === 0) {
      problems.push('numbers.json 缺少 facts.nodeDistricts（行政区归属核对表）')
    }
    problems.push(...checkDistrictAttribution(texts, facts.nodeDistricts))
    problems.push(...checkSegmentMembers(texts, facts.segments))
  } catch (error) {
    problems.push(`numbers.json：${error instanceof Error ? error.message : String(error)}`)
  }

  const remote = input.remote
  if (remote) {
    try {
      await resolveRelated(article, restSlugLookup(remote.baseUrl, remote.fetchImpl, remote.token))
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
    for (const slug of article.relatedDistricts ?? []) {
      const res = await remote.fetchImpl(`${remote.baseUrl}/${remote.citySlug}/area/${encodeURIComponent(slug)}`)
      if (res.status === 200) {
        visibleRelatedDistricts.push(slug)
      } else {
        warnings.push(`关联区域 ${slug} 的落地页返回 ${res.status}：详情页的「相关推荐」只会显示名称、不带链接，落地页上也看不到这篇`)
      }
    }
    for (const url of articleLinks(article)) {
      if (!url.startsWith('/')) continue
      if (url === `/news/${article.slug}`) continue
      const res = await remote.fetchImpl(`${remote.baseUrl}${url}`)
      if (res.status !== 200) problems.push(`站内链接 ${url} 返回 HTTP ${res.status}`)
    }
  }
  return { problems, warnings, numbersChecked, visibleRelatedDistricts }
}
