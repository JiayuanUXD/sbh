import { describe, expect, it } from 'vitest'

import { Brokers } from '@/collections/Brokers'
import { Buildings } from '@/collections/Buildings'
import { Listings } from '@/collections/Listings'
import { Merchants } from '@/collections/Merchants'

/**
 * OPT-130：供给类集合只有后台账号能经 REST / GraphQL 读。
 *
 * 前台与小程序都走 Local API，不需要这条路。
 * 返回 Where 也不行——那仍是「可读，只是行少一点」。
 */
describe.each([Listings, Buildings, Merchants, Brokers].map((c) => [c.slug, c] as const))('%s 的读权限', (_slug, collection) => {
  const read = (user: unknown) => collection.access!.read!({ req: { user } } as never)

  it.each([
    ['匿名', null],
    ['没有 user', undefined],
    ['前台会员', { id: 1, collection: 'members' }],
  ])('%s → 整体拒绝，不是收窄', async (_name, user) => {
    expect(await read(user)).toBe(false)
  })

  it('后台账号 → 全量可读', async () => {
    expect(await read({ id: 1, collection: 'users' })).toBe(true)
  })
})
