/**
 * 资讯日更的事实核对与编辑策略校验（收口原手工 publish_check.py 规则到代码唯一事实源）。
 *
 * 覆盖四类高发风险：
 * 1. 行政区归属逐句核对（如浦江镇属闵行区、世博滨江按房源归属算浦东新区）
 * 2. 区段成员完整性核对（正文宣称某区段时，该段成员全部出现）
 * 3. 日更编辑红线（seoTitle 含城市名、正文上限、禁用绝对化用语与破折号、末尾声明要素）
 * 4. 站内链接合规（禁止 /listings?district=，仅允许已约定的站内前缀）
 */
import { articleLinks, articleTexts, type ArticleFile } from './article-content'

export type NewsFacts = Readonly<{
  /** 节点名称（商圈/板块/楼盘）→ 归属行政区（如 { 浦江镇: '闵行区', 世博滨江: '浦东新区' }） */
  nodeDistricts: Readonly<Record<string, string>>
  /** 区段名称 → 包含的节点名称数组（如 { 黄浦六板块: ['打浦桥', '老西门', ...] }） */
  segments: Readonly<Record<string, readonly string[]>>
}>

const SHANGHAI_DISTRICTS = [
  '浦东新区',
  '徐汇区',
  '黄浦区',
  '静安区',
  '长宁区',
  '虹口区',
  '杨浦区',
  '普陀区',
  '闵行区',
  '宝山区',
  '嘉定区',
  '松江区',
  '青浦区',
  '奉贤区',
  '金山区',
  '崇明区',
  '浦东',
  '徐汇',
  '黄浦',
  '静安',
  '长宁',
  '虹口',
  '杨浦',
  '普陀',
  '闵行',
  '宝山',
  '嘉定',
  '松江',
  '青浦',
  '奉贤',
  '金山',
  '崇明',
] as const

const CITY_ZH_NAME: Readonly<Record<string, string>> = {
  shanghai: '上海',
  beijing: '北京',
  shenzhen: '深圳',
  guangzhou: '广州',
  hangzhou: '杭州',
  suzhou: '苏州',
  nanjing: '南京',
}

/** 规范化行政区名（去「新区」「区」后缀），便于匹配「浦东」与「浦东新区」。 */
function normalizeDistrict(name: string): string {
  return name.replace(/新区$/, '').replace(/区$/, '').trim()
}

function parseLegacyNodeDistrict(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split(/[;；]/)) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const node = part.slice(0, idx).trim()
    const district = part.slice(idx + 1).split(/[（(]/)[0].trim()
    if (node && district) out[node] = district
  }
  return out
}

function parseLegacySegMembers(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const part of raw.split(/[;；]/)) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const seg = part.slice(0, idx).trim()
    const members = part
      .slice(idx + 1)
      .split(/[,，、]/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (seg && members.length > 0) out[seg] = members
  }
  return out
}

/**
 * 从 numbers.json 原始对象解析可选的事实声明（`facts` 对象，或兼容顶层 `node_district` / `seg_members` 字符串）。
 * 没有声明时返回空表；声明了但结构非法时抛错。
 */
export function parseNewsFacts(raw: unknown, file: string): NewsFacts {
  if (typeof raw !== 'object' || raw === null) return { nodeDistricts: {}, segments: {} }
  const obj = raw as Record<string, unknown>
  const nodeDistricts: Record<string, string> = {}
  const segments: Record<string, string[]> = {}

  if (typeof obj.node_district === 'string') {
    Object.assign(nodeDistricts, parseLegacyNodeDistrict(obj.node_district))
  }
  if (typeof obj.seg_members === 'string') {
    Object.assign(segments, parseLegacySegMembers(obj.seg_members))
  }

  if (obj.facts !== undefined) {
    if (typeof obj.facts !== 'object' || obj.facts === null || Array.isArray(obj.facts)) {
      throw new Error(`${file}: facts 必须是 JSON 对象`)
    }
    const facts = obj.facts as Record<string, unknown>
    if (facts.nodeDistricts !== undefined) {
      if (typeof facts.nodeDistricts !== 'object' || facts.nodeDistricts === null || Array.isArray(facts.nodeDistricts)) {
        throw new Error(`${file}: facts.nodeDistricts 必须是键值映射对象`)
      }
      for (const [node, dist] of Object.entries(facts.nodeDistricts as Record<string, unknown>)) {
        if (typeof dist !== 'string' || dist.trim() === '') {
          throw new Error(`${file}: facts.nodeDistricts.${node} 必须是非空字符串`)
        }
        nodeDistricts[node.trim()] = dist.trim()
      }
    }
    if (facts.segments !== undefined) {
      if (typeof facts.segments !== 'object' || facts.segments === null || Array.isArray(facts.segments)) {
        throw new Error(`${file}: facts.segments 必须是键值映射对象`)
      }
      for (const [seg, members] of Object.entries(facts.segments as Record<string, unknown>)) {
        if (!Array.isArray(members) || members.some((m) => typeof m !== 'string' || m.trim() === '')) {
          throw new Error(`${file}: facts.segments.${seg} 必须是非空字符串数组`)
        }
        segments[seg.trim()] = members.map((m) => m.trim())
      }
    }
  }

  return { nodeDistricts, segments }
}

/** 扫描子句中出现的行政区（按长词优先匹配，避免把「浦东新区」同时计成「浦东」）。 */
function findMentionedDistricts(clauseWithoutNodes: string): string[] {
  let remaining = clauseWithoutNodes
  const found: string[] = []
  for (const dist of SHANGHAI_DISTRICTS) {
    if (remaining.includes(dist)) {
      found.push(dist)
      remaining = remaining.split(dist).join(' '.repeat(dist.length))
    }
  }
  return found
}

/**
 * 逐句（按句号/分号/逗号/换行切分）核对节点与行政区归属是否冲突。
 * - 跳过本身就是行政区名的节点（如「徐汇区 → 徐汇区」），避免「徐汇和嘉定」这类并列比较误报。
 * - 匹配前先抹去节点自身文字，避免「中港汇黄浦」「嘉定新城」因自身含区名触发误报。
 */
export function checkDistrictAttribution(
  texts: readonly Readonly<{ source: string; text: string }>[],
  nodeDistricts: Readonly<Record<string, string>>,
): string[] {
  const nodes = Object.entries(nodeDistricts)
    .filter(([node, dist]) => !(node.endsWith('区') && normalizeDistrict(node) === normalizeDistrict(dist)))
    .sort((a, b) => b[0].length - a[0].length)

  if (nodes.length === 0) return []

  const problems: string[] = []
  for (const { source, text } of texts) {
    for (const rawClause of text.split(/[。；，\n]/)) {
      const clause = rawClause.trim()
      if (!clause) continue
      const presentNodes = nodes.filter(([node]) => clause.includes(node))
      if (presentNodes.length === 0) continue

      let scrubbed = clause
      for (const [node] of presentNodes) {
        scrubbed = scrubbed.split(node).join(' '.repeat(node.length))
      }
      const mentionedDistricts = findMentionedDistricts(scrubbed)
      if (mentionedDistricts.length === 0) continue

      for (const [node, expected] of presentNodes) {
        for (const mentioned of mentionedDistricts) {
          if (normalizeDistrict(expected) !== normalizeDistrict(mentioned)) {
            problems.push(
              `行政区归属冲突（${source}）：「${clause.slice(0, 48)}」将「${node}」写成「${mentioned}」，应为「${expected}」`,
            )
          }
        }
      }
    }
  }
  return problems
}

/** 核对区段成员完整性：在 facts.segments 里声明的每个成员都应出现在文章文本中。 */
export function checkSegmentMembers(
  texts: readonly Readonly<{ source: string; text: string }>[],
  segments: Readonly<Record<string, readonly string[]>>,
): string[] {
  const entries = Object.entries(segments)
  if (entries.length === 0) return []
  const fullText = texts.map((t) => t.text).join('\n')
  const problems: string[] = []
  for (const [segName, members] of entries) {
    const missing = members.filter((m) => !fullText.includes(m))
    if (missing.length > 0) {
      problems.push(`区段「${segName}」缺少成员：${missing.join('、')}`)
    }
  }
  return problems
}

const DAILY_BANNED_TERMS = /全网|绝对|首选|顶级|唯一|第一品牌|第一名|第一大|最(?:好|佳|优|强|便宜|划算|值得|推荐|靠谱|适合|完美)|(?<!—)—(?!—)/g

export type DailyEditorialOptions = Readonly<{
  citySlug: string
  baseUrl?: string
  /** 正文字数上限；默认 1800，传 0 或 null 关闭上限校验 */
  maxLength?: number | null
}>

/**
 * 日更流水线专用编辑与链接校验（在 `lintArticle` 基础上收紧，不影响仓库历史 8 篇静态单测）：
 * 1. 正文不超过上限（默认 1800 字）
 * 2. seoTitle 含城市名（如「上海」）
 * 3. 禁用绝对化用语与单破折号 `—`
 * 4. 站内链接禁止 `listings?district=`，且前缀只能是 `/{city}/area/`、`/{city}/buildings/`、`/news/`
 * 5. 末尾引用声明必须同时包含「数据截至」「挂牌价」「仅供参考」
 */
export function checkDailyEditorialRules(article: ArticleFile, options: DailyEditorialOptions): string[] {
  const problems: string[] = []
  const maxLength = options.maxLength === undefined ? 1800 : options.maxLength
  if (maxLength !== null && maxLength > 0 && article.length > maxLength) {
    problems.push(`正文 ${article.length} 字，超过日更上限 ${maxLength} 字`)
  }

  const cityName = CITY_ZH_NAME[options.citySlug]
  if (cityName && !article.seoTitle.includes(cityName)) {
    problems.push(`seoTitle 缺少城市关键词「${cityName}」`)
  }

  const texts = articleTexts(article)
  const hitSet = new Set<string>()
  for (const { text } of texts) {
    for (const m of text.matchAll(DAILY_BANNED_TERMS)) hitSet.add(m[0])
  }
  for (const hit of hitSet) {
    problems.push(`含日更禁用词或符号「${hit}」`)
  }

  const base = (options.baseUrl ?? 'https://shangban.cc').replace(/\/+$/, '')
  const allowedPrefixes = [
    `/${options.citySlug}/area/`,
    `/${options.citySlug}/buildings/`,
    '/news/',
    `${base}/${options.citySlug}/area/`,
    `${base}/${options.citySlug}/buildings/`,
    `${base}/news/`,
  ]
  for (const url of articleLinks(article)) {
    if (url.includes('listings?district=')) {
      problems.push(`禁止链接筛选页「${url}」，行政区/商圈应链落地页 /${options.citySlug}/area/<slug>`)
      continue
    }
    const isInternal = url.startsWith('/') || url.startsWith(`${base}/`) || url === base
    if (isInternal && !allowedPrefixes.some((p) => url.startsWith(p))) {
      problems.push(`站内链接「${url}」不在允许前缀内（仅允许 /${options.citySlug}/area/、/${options.citySlug}/buildings/、/news/）`)
    }
  }

  const quotes = texts.filter((t) => t.source.includes('（quote）'))
  const lastQuote = quotes[quotes.length - 1]?.text ?? ''
  const missingNotice = (['数据截至', '挂牌价', '仅供参考'] as const).filter((k) => !lastQuote.includes(k))
  if (missingNotice.length > 0) {
    problems.push(`末尾引用声明缺少关键词：${missingNotice.join('、')}`)
  }

  return problems
}
