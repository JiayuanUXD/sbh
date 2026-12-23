import { COMMERCIAL_BOT_USER_AGENTS } from './crawl-trap'

/**
 * 脚本与非搜索引擎商业 / AI 爬虫 UA 规则（纯函数）。
 * 不拦正规搜索引擎、微信 / 微博分享卡片抓取与 Lighthouse（它们不在名单内）。
 * 商业爬虫名单与 `src/app/robots.ts` 共用 `crawl-trap.ts` 单一事实源。
 */
export type UaVerdict = Readonly<{ deny: boolean; rule: string | null; family: string }>

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const COMMERCIAL_BOT_RULES: ReadonlyArray<Readonly<{ name: string; pattern: RegExp }>> =
  COMMERCIAL_BOT_USER_AGENTS.map((agent) => ({
    name: agent.toLowerCase(),
    pattern: new RegExp(escapeRegex(agent), 'i'),
  }))

export const DENY_UA_RULES: ReadonlyArray<Readonly<{ name: string; pattern: RegExp }>> = [
  { name: 'python-requests', pattern: /python-requests/i },
  { name: 'python-urllib', pattern: /python-urllib/i },
  { name: 'aiohttp', pattern: /aiohttp/i },
  { name: 'httpx', pattern: /httpx/i },
  { name: 'curl', pattern: /(?:^|[^a-z])curl\//i },
  { name: 'wget', pattern: /(?:^|[^a-z])wget\//i },
  { name: 'libwww-perl', pattern: /libwww-perl/i },
  { name: 'go-http-client', pattern: /go-http-client/i },
  { name: 'java', pattern: /^java\//i },
  { name: 'apache-httpclient', pattern: /apache-httpclient/i },
  { name: 'scrapy', pattern: /scrapy/i },
  { name: 'node-fetch', pattern: /node-fetch/i },
  { name: 'axios', pattern: /axios/i },
  { name: 'headlesschrome', pattern: /headlesschrome/i },
  { name: 'phantomjs', pattern: /phantomjs/i },
  ...COMMERCIAL_BOT_RULES,
]

const FAMILY_MAX_LENGTH = 24
const FAMILY_PATTERN = /^[A-Za-z0-9._-]+/

/** 日志用 UA 族名：首个产品令牌，只保留 [A-Za-z0-9._-]，截断到 24，取不到为 other。 */
function extractFamily(ua: string): string {
  const head = ua.trimStart().slice(0, 256)
  const match = FAMILY_PATTERN.exec(head)
  return match ? match[0].slice(0, FAMILY_MAX_LENGTH) : 'other'
}

export function classifyUserAgent(ua: string | null): UaVerdict {
  if (ua === null || ua.trim() === '') {
    return { deny: true, rule: 'empty', family: 'other' }
  }
  const family = extractFamily(ua)
  for (const rule of DENY_UA_RULES) {
    if (rule.pattern.test(ua)) return { deny: true, rule: rule.name, family }
  }
  return { deny: false, rule: null, family }
}

/** 低于该主版本的桌面 Chrome 距今已逾 4 年，线上高频出现在住宅代理池扫筛选页的固定旧 UA 中。 */
export const LEGACY_CHROME_MAX_MAJOR = 100

const CHROME_MAJOR_PATTERN = /\bChrome\/(\d+)\./i
/** 移动端与国产 App 内置 WebView 仍可能携带较老内核，显式豁免避免误伤真实访客。 */
const LEGACY_CHROME_EXEMPT_PATTERN = /Mobile|MicroMessenger|WeChat|DingTalk|QQ\//i

/** 仅用于 `page-filter` 筛选组合页：识别伪装成古董桌面 Chrome (<100) 的代理池采集器。 */
export function isLegacyDesktopChrome(ua: string | null): boolean {
  if (!ua) return false
  if (LEGACY_CHROME_EXEMPT_PATTERN.test(ua)) return false
  const match = CHROME_MAJOR_PATTERN.exec(ua)
  if (!match) return false
  const major = Number(match[1])
  return Number.isFinite(major) && major > 0 && major < LEGACY_CHROME_MAX_MAJOR
}
