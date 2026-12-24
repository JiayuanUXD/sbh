import { isIP } from 'node:net'

import type { GuardClass } from './path-class'
import type { ClassLimits } from './limiter'

export type BotGuardMode = 'off' | 'observe' | 'enforce'

export type BotGuardConfig = Readonly<{
  mode: BotGuardMode
  trustedProxyHops: number | null
  allowIps: ReadonlySet<string>
  logKey: string
  /** 每实例同时处理的筛选页上限。 */
  filterConcurrency: number
}>

/**
 * 每实例阈值（初值是判断而非实测，须靠 observe 日志校准后再 enforce）。
 * mini-read 一期只 observe，沿用 page 的数值。
 */
const PAGE_LIMITS: ClassLimits = { burst: 30, perMinute: 30, perHour: 600 }

export const CLASS_LIMITS: Readonly<
  Record<'page' | 'page-filter' | 'page-prefetch' | 'sitemap' | 'media' | 'mini-read', ClassLimits>
> = {
  page: PAGE_LIMITS,
  // 筛选组合 URL（如楼盘页 ?areaMin=...&availableBefore=...）单 IP 严控：
  // 真实用户一小时内极少切换超百次筛选，伪装浏览器采集器会被快速按住且不影响普通 page 浏览。
  'page-filter': { burst: 15, perMinute: 20, perHour: 120 },
  // 预取头可伪造，故不豁免而是单独给一档较宽的额度。
  // 额度依据：每次页面访问会触发约 12 个 Next RSC 预取请求（页头/页脚链接），
  // 真人连续快速翻页也会很快用完；Task 7 验证中旧值 60/120/1200 被真人耗尽。
  // 已接受的权衡：伪造预取头的爬虫最多拿到这档额度，且只能拿到 RSC payload。
  'page-prefetch': { burst: 200, perMinute: 300, perHour: 3000 },
  sitemap: { burst: 5, perMinute: 5, perHour: 12 },
  media: { burst: 100, perMinute: 300, perHour: 3000 },
  'mini-read': PAGE_LIMITS,
}

/** 真正会返回 403/429 的类别；mini-read 一期不在内。 */
export const ENFORCED_CLASSES: ReadonlySet<GuardClass> = new Set<GuardClass>([
  'page',
  'page-filter',
  'page-prefetch',
  'sitemap',
  'media',
])

export const LIMITER_MAX_KEYS = 50_000

/** 搜索引擎验真「未决」时的阈值放大倍数。 */
export const UNRESOLVED_ENGINE_LIMIT_FACTOR = 10

/**
 * 每实例同时处理的筛选页上限，可用 BOT_GUARD_FILTER_CONCURRENCY 覆盖。
 * 生产为 1 核、V8 堆约 1GB：Node 单线程渲染，放更多进来不会更快，只会一起占内存排队。
 */
export const DEFAULT_FILTER_CONCURRENCY = 8
const MAX_FILTER_CONCURRENCY = 1000

/**
 * 客户端提前断开后，名额继续占用的时长。服务端的查询与渲染不会随断开取消，
 * 取值须盖住一次冷筛选页的处理耗时。
 */
export const FILTER_ABANDONED_HOLD_MS = 10_000

/** 名额已满时建议客户端的重试间隔（秒）。 */
export const FILTER_BUSY_RETRY_SECONDS = 5

function parseMode(raw: string | undefined, fallback: BotGuardMode): BotGuardMode {
  return raw === 'off' || raw === 'observe' || raw === 'enforce' ? raw : fallback
}

function parseHops(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return n >= 1 && n <= 5 ? n : null
}

function parseFilterConcurrency(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return DEFAULT_FILTER_CONCURRENCY
  const n = Number(raw.trim())
  return n >= 1 && n <= MAX_FILTER_CONCURRENCY ? n : DEFAULT_FILTER_CONCURRENCY
}

function parseIps(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v !== '' && isIP(v) !== 0),
  )
}

export function readBotGuardConfig(
  env: Readonly<Record<string, string | undefined>>,
): BotGuardConfig {
  const defaultMode: BotGuardMode = env.NODE_ENV === 'production' ? 'observe' : 'off'
  return {
    mode: parseMode(env.BOT_GUARD_MODE, defaultMode),
    trustedProxyHops: parseHops(env.BOT_GUARD_TRUSTED_PROXY_HOPS),
    allowIps: parseIps(env.BOT_GUARD_ALLOW_IPS),
    logKey: env.BOT_GUARD_LOG_KEY || env.PAYLOAD_SECRET || '',
    filterConcurrency: parseFilterConcurrency(env.BOT_GUARD_FILTER_CONCURRENCY),
  }
}
