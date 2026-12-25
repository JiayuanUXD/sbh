/**
 * 资讯日更发布（OPT-124 + 两阶段安全发布）：
 * 先跑与 news:check 相同的全部检查，不通过不发；再用专用后台账号走 REST 两阶段新建并验收。
 *
 *   SBH_BOT_EMAIL=… SBH_BOT_PASSWORD=… pnpm news:publish --slug=<slug> --numbers=<numbers.json> [--status=draft|published] [--max-length=1800] [--require-facts] [--base-url=https://shangban.cc] [--dry-run]
 *
 * - 账号：后台建一个只有「资讯中心」「素材库」两个菜单权限的角色和账号，凭据只放在执行环境的环境变量里，
 *   不要写进仓库或 .env 文件。本脚本不读任何 .env、不连数据库、不写 token 文件。
 * - 只新建不覆盖：同 slug 已有文章（含回收站）直接停下。
 * - 两阶段发布：目标为 published 时也先以 draft 入库并读回核验，再 PATCH 切 published 并全项验收；
 *   任一验收失败自动 PATCH 回 draft 止损。
 * - --dry-run：只做检查与只读准备（解析关联、确认 slug 未占用），打印将要提交的字段，不写。同样要登录：查关联楼盘需要（OPT-130）。
 * - 输出最后一行是 JSON 结果（id、链接、后台链接、是否回退、验收问题），方便调用方解析。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { coverPathFor, loadArticleFiles, selectArticles } from '../lib/article-content'
import { runArticleChecks } from '../lib/news-check'
import { BOT_CREDENTIALS_HINT, authenticate, executePublish, preparePublish, readBotCredentials } from '../lib/news-publish'

const here = path.dirname(fileURLToPath(import.meta.url))
const CONTENT_DIR = path.resolve(here, '../../content/articles')

function arg(name: string): string | undefined {
  const prefix = `--${name}=`
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length)
}
const flag = (name: string) => process.argv.includes(`--${name}`)
// biome-ignore lint/suspicious/noConsole: CLI script
const log = (...args: unknown[]) => console.log('[news:publish]', ...args)

async function main() {
  const slug = arg('slug')
  const numbersFile = arg('numbers')
  if (!slug || !numbersFile) throw new Error('用法：pnpm news:publish --slug=<slug> --numbers=<numbers.json> [--status=draft|published] [--dry-run]')
  const status = arg('status') ?? 'draft'
  if (status !== 'draft' && status !== 'published') throw new Error(`--status 只能是 draft 或 published，得到 ${status}`)
  const baseUrl = (arg('base-url') ?? 'https://shangban.cc').replace(/\/+$/, '')
  const citySlug = arg('city') ?? 'shanghai'
  const maxLengthRaw = arg('max-length')
  const maxLength = maxLengthRaw === undefined ? 1800 : Number(maxLengthRaw)
  if (!Number.isFinite(maxLength) || maxLength < 0) throw new Error(`--max-length 必须是非负数字，得到 ${String(maxLengthRaw)}`)

  const [article] = selectArticles(loadArticleFiles(CONTENT_DIR), slug)
  const now = new Date()

  const credentials = readBotCredentials(process.env)
  if (!credentials) throw new Error(`没有发布：${BOT_CREDENTIALS_HINT}`)
  const token = await authenticate(baseUrl, fetch, credentials)

  const report = await runArticleChecks({
    article,
    contentDir: CONTENT_DIR,
    numbersFile,
    maxAgeHours: Number(arg('max-age-hours') ?? 36),
    maxLength,
    requireFacts: flag('require-facts'),
    strict: flag('strict'),
    citySlug,
    now,
    remote: { baseUrl, fetchImpl: fetch, citySlug, token },
  })
  for (const w of report.warnings) log(`! ${w}`)
  if (report.problems.length > 0) {
    for (const p of report.problems) log(`✗ ${p}`)
    throw new Error(`检查不通过（${report.problems.length} 个问题），没有发布`)
  }

  const plan = await preparePublish({ article, cover: coverPathFor(CONTENT_DIR, slug), status, baseUrl, fetchImpl: fetch, now, token })
  if (flag('dry-run')) {
    const fields: Record<string, unknown> = { ...plan.data }
    delete fields.content
    log('dry-run：检查通过，slug 未占用。将要提交：')
    log(JSON.stringify({ ...fields, targetStatus: plan.status, publishedAt: plan.publishedAt, content: `（Lexical，${article.length} 字）`, cover: plan.cover }, null, 2))
    return
  }

  const result = await executePublish(plan, {
    baseUrl,
    fetchImpl: fetch,
    ...credentials,
    title: article.title,
    coverAlt: article.coverAlt,
    citySlug,
    visibleRelatedDistricts: report.visibleRelatedDistricts,
  })
  if (result.verifyProblems.length > 0) {
    for (const p of result.verifyProblems) log(`✗ 验收：${p}`)
    if (result.rolledBackToDraft) log(`! 已自动回退为 draft：#${result.id} ${result.adminUrl}`)
    process.exitCode = 1
  } else {
    log(`已${result.status === 'published' ? '发布' : '存为草稿'}：#${result.id} ${result.url}`)
  }
  log(JSON.stringify(result))
}

main().catch((err) => {
  console.error('[news:publish] failed:', err)
  process.exit(1)
})
