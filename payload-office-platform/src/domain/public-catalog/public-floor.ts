/**
 * 楼层对外脱敏（OPT-130）：后台存精确楼层，公开 DTO 只给低 / 中 / 高层。
 *
 * 必须在 mapper 里换算，不能放到组件里：DTO 会原样进 RSC 数据和小程序响应，
 * 组件里再藏，精确值仍在页面源码中。
 *
 * 默认不外露：只有明确认得、且不含具体层数的写法才给文案，其余一律 `inquire`。
 */

export type PublicFloor = Readonly<{
  /** 对外文案；null = 不给楼层 */
  label: string | null
  /** 后台填了楼层但对外给不出档位，界面可引导咨询 */
  inquire: boolean
}>

export const FLOOR_INQUIRY_TEXT = '咨询具体楼层'

/** 总高低于它时一档只剩 1 层左右，报档位等于报楼层。 */
export const MIN_TOTAL_FLOORS_FOR_BAND = 6

const BANDS = ['低层', '中层', '高层'] as const

const NOT_FILLED: PublicFloor = { label: null, inquire: false }
const INQUIRE: PublicFloor = { label: null, inquire: true }

/** 本来就不含具体层数的写法。 */
const VAGUE_LABELS: ReadonlyMap<string, string> = new Map([
  ...(['低', '中', '高'] as const).flatMap((zone) =>
    ['', '层', '区', '楼层'].map((suffix) => [`${zone}${suffix}`, `${zone}层`] as const),
  ),
  ['顶层', '高层'],
  ['底层', '低层'],
  ['独栋', '独栋'],
  ['整栋', '整栋'],
  ['整层', '整层'],
])

const BASEMENT_PATTERN = /^(?:B\d|负|地下|-\d)/
const FLOOR_PATTERN = /^第?(\d{1,3})(?:层|楼|F)?(?:[-~–—至到]第?(\d{1,3})(?:层|楼|F)?)?$/

export function toPublicFloor(floor: unknown, totalFloors: unknown): PublicFloor {
  const text =
    typeof floor === 'string' || typeof floor === 'number'
      ? String(floor).normalize('NFKC').replace(/\s/g, '').toUpperCase()
      : ''
  if (text === '') return NOT_FILLED

  const vague = VAGUE_LABELS.get(text)
  if (vague !== undefined) return { label: vague, inquire: false }
  if (BASEMENT_PATTERN.test(text)) return { label: '地下', inquire: false }

  const match = FLOOR_PATTERN.exec(text)
  if (!match) return INQUIRE
  if (
    typeof totalFloors !== 'number' ||
    !Number.isFinite(totalFloors) ||
    totalFloors < MIN_TOTAL_FLOORS_FOR_BAND
  ) {
    return INQUIRE
  }

  const from = Number(match[1])
  const to = match[2] === undefined ? from : Number(match[2])
  const low = Math.min(from, to)
  const high = Math.max(from, to)
  // 楼层比总楼层还高：两个字段至少有一个是错的，不猜
  if (low < 1 || high > totalFloors) return INQUIRE

  const lowBand = bandOf(low, totalFloors)
  const highBand = bandOf(high, totalFloors)
  return { label: lowBand === highBand ? lowBand : `${lowBand}–${highBand}`, inquire: false }
}

function bandOf(floor: number, totalFloors: number): (typeof BANDS)[number] {
  return BANDS[Math.min(BANDS.length, Math.ceil((floor * BANDS.length) / totalFloors)) - 1]
}
