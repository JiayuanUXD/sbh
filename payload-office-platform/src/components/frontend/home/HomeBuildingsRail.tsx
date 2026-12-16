import React from 'react'
import HorizontalRail from './HorizontalRail'
import HomeSupplyCard from './HomeSupplyCard'
import { getBuildingGradeLabel } from '@/components/frontend/building-grade'
import type { BuildingSummaryViewModel } from '@/domain/public-catalog/contracts'

/**
 * OPT-035 首页楼盘通栏横滑（「热门楼盘」与「在售楼盘」共用）。
 *
 * 楼盘卡刻意无价格行——BuildingSummaryViewModel 没有起价数据，省略优于编造，
 * 这是与设计稿（`docs/SBH设计任务讨论/首页.dc.html`）的有意偏差。
 */
export default function HomeBuildingsRail({
  buildings,
  citySlug,
  business = 'lease',
}: Readonly<{
  buildings: readonly BuildingSummaryViewModel[]
  citySlug?: string
  totalCount?: number
  /** 业务口径：默认租赁（「热门楼盘」）；传 `'sale'` 渲染「在售楼盘」并链接到 `?business=sale`。 */
  business?: 'lease' | 'sale'
}>) {
  if (buildings.length === 0) return null
  const prefix = citySlug ? `/${citySlug}` : ''
  const isSale = business === 'sale'
  const titleId = isSale ? 'hm-sale-buildings-title' : 'hm-buildings-title'
  const heading = isSale ? '在售楼盘' : '热门楼盘'
  const moreHref = isSale ? `${prefix}/buildings?business=sale` : `${prefix}/buildings`
  const moreLabel = '查看更多'
  const eventName = isSale ? 'home_browse_all_sale_buildings' : 'home_browse_all_buildings'
  const scopeLabel = isSale ? '在售' : '在租'

  return (
    <section className="hm-section" aria-labelledby={titleId}>
      <div className="hm-container hm-section-head">
        <h2 className="hm-h2" id={titleId}>{heading}</h2>
        <a className="hm-section-link" href={moreHref} data-event-name={eventName}>
          {moreLabel}
        </a>
      </div>
      <HorizontalRail ariaLabel={heading}>
        {buildings.map((b) => {
          const stockTag = b.leasableArea
            ? { text: `${scopeLabel} ${Math.round(b.leasableArea).toLocaleString('en-US')} ㎡`, numeric: true }
            : isSale && b.listingCount && b.listingCount > 0
              ? { text: `${scopeLabel} ${b.listingCount.toLocaleString('en-US')} 套`, numeric: true }
              : null
          return (
            <div className="hm-rail__item" role="listitem" key={b.slug}>
              <HomeSupplyCard
                href={`${prefix}/buildings/${b.slug}`}
                image={b.coverImage ?? null}
                photoTags={[
                  ...(b.grade ? [{ text: getBuildingGradeLabel(b.grade) ?? '' }].filter((t) => t.text) : []),
                  ...(stockTag ? [stockTag] : []),
                ]}
                title={b.name}
                whereLine={[b.district?.name, b.nearestMetro ? `近${b.nearestMetro.name}` : null].filter(Boolean).join(' · ') || null}
                metaLine={null}
                price={null}
              />
            </div>
          )
        })}
      </HorizontalRail>
    </section>
  )
}
