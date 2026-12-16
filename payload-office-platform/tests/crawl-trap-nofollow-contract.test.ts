import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

const FILTER_LINK_COMPONENTS = [
  {
    file: 'src/components/frontend/BuildingSupplyBrowser.tsx',
    minNofollowLinks: 5,
  },
  {
    file: 'src/components/frontend/listing/FilterFormC.tsx',
    minNofollowLinks: 4,
  },
  {
    file: 'src/components/frontend/listing/FilterPill.tsx',
    minNofollowLinks: 1,
  },
  {
    file: 'src/components/frontend/listing/MobileFilterSheet.tsx',
    minNofollowLinks: 2,
  },
  {
    file: 'src/components/frontend/listing/ResultToolbar.tsx',
    minNofollowLinks: 3,
  },
  {
    file: 'src/components/frontend/listing/PriceUnitSegment.tsx',
    minNofollowLinks: 1,
  },
  {
    file: 'src/components/frontend/listing/ExcludedUnitsBar.tsx',
    minNofollowLinks: 1,
  },
] as const

describe('筛选 / 排序 / 视图链接 rel="nofollow" 契约', () => {
  it.each(FILTER_LINK_COMPONENTS)(
    '$file 至少有 $minNofollowLinks 处 rel="nofollow" 防止爬虫沿组合链接递归抓取',
    async ({ file, minNofollowLinks }) => {
      const source = await readFile(resolve(ROOT, file), 'utf8')
      const matches = source.match(/rel="nofollow"/g) ?? []
      expect(matches.length).toBeGreaterThanOrEqual(minNofollowLinks)
    },
  )
})
