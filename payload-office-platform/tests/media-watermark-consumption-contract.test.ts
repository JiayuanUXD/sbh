import { readFileSync } from 'fs'
import path from 'path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import DetailGallery from '@/components/frontend/DetailGallery'
import { pickVariantSrc } from '@/domain/public-catalog/mappers'

function read(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), 'utf8')
}

/**
 * OPT-069 的物理基础（spec §3.2）：
 *   详情画廊主图与灯箱吃**母版** → 母版打满铺
 *   卡片与缩略图条吃**派生图**   → card / hero 打角标，thumb 无水印
 * 任一侧改成吃另一种文件，水印就错位——详情页会变成角标，或列表页突然满铺。
 */
describe('详情/卡片的文件消费分工', () => {
  const MEDIA_WITH_VARIANTS = {
    src: '/api/media/file/office.jpg',
    alt: '办公室主图',
    variants: [
      { src: '/api/media/file/office-320x213.webp', width: 320 },
      { src: '/api/media/file/office-768x512.webp', width: 768 },
      { src: '/api/media/file/office-1600x1067.webp', width: 1600 },
    ],
  }

  it('DetailGallery 的主图与灯箱吃 resource.src（母版），不发 srcSet', () => {
    const source = read('src/components/frontend/DetailGallery.tsx')
    expect(source).toContain('normalizePublicMediaUrl(item.resource?.src)')
    expect(source).not.toContain('cardCoverProps')
    expect(source).not.toContain('MAIN_IMAGE_SIZES')

    // 灯箱图片分支也不得挂 srcSet / sizes（否则全屏预览命中 1600w 角标派生档）
    const dialogMatch = source.match(/className="detail-gallery__dialog-content"[\s\S]*?<\/div>/)
    expect(dialogMatch).not.toBeNull()
    expect(dialogMatch![0]).not.toContain('srcSet')
    expect(dialogMatch![0]).not.toContain('sizes=')

    // 单图无缩略图条：整段渲染结果不含 srcSet，直接出母版
    const singleHtml = renderToStaticMarkup(
      createElement(DetailGallery, {
        title: '静安中心',
        media: [
          {
            id: 'img-1',
            kind: 'image',
            category: 'workspace',
            resource: MEDIA_WITH_VARIANTS,
            capturedAt: null,
            isSchematic: false,
          },
        ],
      }),
    )
    expect(singleHtml).toContain('src="/api/media/file/office.jpg"')
    expect(singleHtml).not.toMatch(/srcset=/i)

    // 多图场景：主图（figure.detail-gallery__main）仍不带 srcSet，仅缩略图条保留 srcSet
    const multiHtml = renderToStaticMarkup(
      createElement(DetailGallery, {
        title: '静安中心',
        media: [
          {
            id: 'img-1',
            kind: 'image',
            category: 'workspace',
            resource: MEDIA_WITH_VARIANTS,
            capturedAt: null,
            isSchematic: false,
          },
          {
            id: 'img-2',
            kind: 'image',
            category: 'meeting-room',
            resource: {
              ...MEDIA_WITH_VARIANTS,
              src: '/api/media/file/meeting.jpg',
            },
            capturedAt: null,
            isSchematic: false,
          },
        ],
      }),
    )
    const mainFigure = multiHtml.match(/<figure class="detail-gallery__main[\s\S]*?<\/figure>/)
    expect(mainFigure).not.toBeNull()
    expect(mainFigure![0]).toContain('src="/api/media/file/office.jpg"')
    expect(mainFigure![0]).not.toMatch(/srcset=/i)

    const thumbs = multiHtml.match(/<div class="detail-gallery__thumbnails"[\s\S]*?<\/div>/)
    expect(thumbs).not.toBeNull()
    expect(thumbs![0]).toMatch(/srcset="/i)
  })

  it('卡片链路通过 pickVariantSrc 取派生图，默认落在 card 档', () => {
    const media = {
      src: '/api/media/file/office.jpg',
      alt: '',
      variants: [
        { src: '/api/media/file/office-320x213.webp', width: 320 },
        { src: '/api/media/file/office-768x512.webp', width: 768 },
        { src: '/api/media/file/office-1600x1067.webp', width: 1600 },
      ],
    }
    expect(pickVariantSrc(media, 768)).toBe('/api/media/file/office-768x512.webp')
    expect(pickVariantSrc(media, 320)).toBe('/api/media/file/office-320x213.webp')
  })

  it('存量图没有派生时卡片会回落母版——上线前必须先跑派生回填', () => {
    const media = { src: '/api/media/file/legacy.jpg', alt: '', variants: undefined }
    expect(pickVariantSrc(media, 768)).toBe('/api/media/file/legacy.jpg')
  })
})
