import React from 'react'
import HorizontalRail from './HorizontalRail'
import HomeSupplyCard from './HomeSupplyCard'
import { formatArea } from '@/lib/frontend/format'
import { LISTING_TYPE_LABEL, listingWhereLine, splitPriceText } from '@/lib/frontend/listing-display'
import { saleChannelPath } from '@/lib/frontend/sale-channel'
import type { ListingCardViewModel } from '@/domain/public-catalog/contracts'

/**
 * OPT-035 首页房源通栏横滑（「精选房源」与「在售房源」共用）。
 */
export default function HomeListingsRail({
  listings,
  citySlug,
  business = 'lease',
}: Readonly<{
  listings: readonly ListingCardViewModel[]
  citySlug?: string
  totalCount?: number
  /** 业务口径：默认租赁（「精选房源」）；传 `'sale'` 渲染「在售房源」并链接到出售频道。 */
  business?: 'lease' | 'sale'
}>) {
  if (listings.length === 0) return null
  const prefix = citySlug ? `/${citySlug}` : ''
  const isSale = business === 'sale'
  const titleId = isSale ? 'hm-sale-listings-title' : 'hm-listings-title'
  const heading = isSale ? '在售房源' : '精选房源'
  const moreHref = isSale ? saleChannelPath(citySlug) : `${prefix}/listings`
  const moreLabel = '查看更多'
  const eventName = isSale ? 'home_browse_all_sale_listings' : 'home_browse_all_listings'

  return (
    <section className="hm-section" aria-labelledby={titleId}>
      <div className="hm-container hm-section-head">
        <h2 className="hm-h2" id={titleId}>{heading}</h2>
        <a className="hm-section-link" href={moreHref} data-event-name={eventName}>
          {moreLabel}
        </a>
      </div>
      <HorizontalRail ariaLabel={heading}>
        {listings.map((l) => (
          <div className="hm-rail__item" role="listitem" key={l.slug}>
            <HomeSupplyCard
              href={`${prefix}/listings/${l.slug}`}
              image={l.coverImage}
              photoTags={[
                { text: LISTING_TYPE_LABEL[l.listingType] },
                ...(l.isFeatured ? [{ text: '精选' }] : []),
              ]}
              title={l.title}
              whereLine={listingWhereLine(l.building)}
              metaLine={l.area != null ? `面积 ${formatArea(l.area)}` : null}
              price={splitPriceText(l.price)}
            />
          </div>
        ))}
      </HorizontalRail>
    </section>
  )
}
