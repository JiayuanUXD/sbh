/**
 * 浏览器语言判定（纯函数），仅用于 `page-filter` 筛选组合页。
 *
 * 2026-12-24 故障：约 11 万个代理 IP、人均 1.2 次请求刷筛选页，把 Web 进程打到堆内存溢出。
 * 按 IP 限速与古董 Chrome 规则都拦不住，唯一稳定的特征是约 98.8% 的请求声明了
 * 不含中文的 Accept-Language（几乎全是 `en-US,en;q=0.9`）。
 *
 * 没有声明语言（缺头 / 空值）时返回 false：微信、微博等分享卡片抓取可能不带这个头，
 * 真要滥用仍受单 IP 限速与并发上限约束。
 */
const CHINESE_PRIMARY_TAGS: ReadonlySet<string> = new Set(['zh', 'cmn', 'yue'])

export function declaresOnlyNonChinese(acceptLanguage: string | null): boolean {
  if (acceptLanguage === null) return false
  const primaryTags = acceptLanguage
    .split(',')
    .map((item) => item.split(';')[0].trim().split('-')[0].toLowerCase())
    .filter((tag) => tag !== '')
  return primaryTags.length > 0 && !primaryTags.some((tag) => CHINESE_PRIMARY_TAGS.has(tag))
}
