import { describe, expect, it } from 'vitest'

import { classifyPath, readIsPrefetch, type GuardClass } from '@/lib/bot-guard/path-class'

const cases: ReadonlyArray<[string, string, GuardClass, boolean?]> = [
  ['GET', '/sitemap.xml', 'sitemap'],
  ['GET', '/sitemaps/shanghai/listings/1.xml', 'sitemap'],
  ['GET', '/api/media/file/a.jpg', 'media'],
  ['GET', '/api/mini/v1/listings', 'mini-read'],
  ['GET', '/api/mini/v1/buildings/xxx', 'mini-read'],
  ['GET', '/api/mini/v1/home', 'mini-read'],
  ['GET', '/api/mini/v1/session', 'exempt'],
  ['GET', '/api/mini/v1/favorites', 'exempt'],
  ['GET', '/api/health', 'exempt'],
  ['GET', '/api/inquiries', 'exempt'],
  ['GET', '/admin', 'exempt'],
  ['GET', '/admin/collections/listings', 'exempt'],
  ['GET', '/_next/static/a.js', 'exempt'],
  ['GET', '/robots.txt', 'exempt'],
  ['GET', '/favicon.ico', 'exempt'],
  ['GET', '/logo.png', 'exempt'],
  ['GET', '/', 'page'],
  ['GET', '/listings', 'page'],
  ['GET', '/shanghai/listings/abc', 'page'],
  ['GET', '/news/x', 'page'],
  ['GET', '/search', 'page'],
  ['POST', '/listings', 'exempt'],
  ['HEAD', '/listings', 'page'],
  ['OPTIONS', '/listings', 'exempt'],
  ['GET', '/listings', 'page-prefetch', true],
  ['HEAD', '/listings', 'page-prefetch', true],
  ['POST', '/listings', 'exempt', true],
  ['GET', '/api/health', 'exempt', true],
  ['GET', '/_next/static/a.js', 'exempt', true],
  ['GET', '/sitemap.xml', 'sitemap', true],
  ['GET', '/api/media/file/a.jpg', 'media', true],
]

describe('classifyPath', () => {
  it.each(cases)('%s %s -> %s', (method, pathname, expected, isPrefetch = false) => {
    expect(classifyPath({ method, pathname, isPrefetch })).toBe(expected)
  })

  it('带筛选组合参数的页面归入 page-filter（独立严控桶），不含 _rsc 与纯 page 参数', () => {
    expect(
      classifyPath({
        method: 'GET',
        pathname: '/shanghai/buildings/foo-123',
        search: '?areaMin=100&availableBefore=2026-12-04&sort=area-asc',
        isPrefetch: false,
      }),
    ).toBe('page-filter')
    expect(
      classifyPath({
        method: 'GET',
        pathname: '/shanghai/listings',
        search: '?district=jingan&priceMax=8',
        isPrefetch: false,
      }),
    ).toBe('page-filter')
    // 预取头优先走 page-prefetch
    expect(
      classifyPath({
        method: 'GET',
        pathname: '/shanghai/listings',
        search: '?sort=newest',
        isPrefetch: true,
      }),
    ).toBe('page-prefetch')
    // Next SPA 正常导航的 _rsc 参数或纯分页仍在 page
    expect(
      classifyPath({
        method: 'GET',
        pathname: '/shanghai/buildings/foo-123',
        search: '?_rsc=abc123',
        isPrefetch: false,
      }),
    ).toBe('page')
    expect(
      classifyPath({
        method: 'GET',
        pathname: '/shanghai/listings',
        search: '?page=2',
        isPrefetch: false,
      }),
    ).toBe('page')
  })
})

describe('readIsPrefetch', () => {
  const make = (h: Record<string, string>) => (name: string) => h[name] ?? null
  it('任一预取头为真', () => {
    expect(readIsPrefetch(make({ 'next-router-prefetch': '1' }))).toBe(true)
    expect(readIsPrefetch(make({ purpose: 'prefetch' }))).toBe(true)
    expect(readIsPrefetch(make({ 'sec-purpose': 'prefetch' }))).toBe(true)
    expect(readIsPrefetch(make({ 'sec-purpose': 'prefetch;prerender' }))).toBe(true)
  })
  it('其余为假', () => {
    expect(readIsPrefetch(make({}))).toBe(false)
    expect(readIsPrefetch(make({ purpose: 'navigate' }))).toBe(false)
    expect(readIsPrefetch(make({ 'next-router-prefetch': '0' }))).toBe(false)
  })
})
