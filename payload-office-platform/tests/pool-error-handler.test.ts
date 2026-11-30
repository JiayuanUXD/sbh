/**
 * `lib/runtime/pool-error-handler` 单测
 *
 * 守护不变量：
 *   - 池子上确实挂上了 `error` 监听者（没有监听者 = EventEmitter 直接 throw = 容器崩）
 *   - 触发 error 时只记日志、不再抛出
 *   - 日志里带 pgCode，便于把 25P03（空载事务超时）与其它连接错误分开对账
 *   - 重复调用不重复挂（getPayload 是单例，热重载可能多次 init）
 *   - db 没有 pool（或 pool 不是 EventEmitter）时安全跳过，不炸启动
 *
 * 纯函数式验证，不连库。
 */

import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

import { attachPoolErrorHandler } from '@/lib/runtime/pool-error-handler'

type FakePayload = {
  db: { pool?: unknown }
  logger: { error: ReturnType<typeof vi.fn> }
}

function makePayload(pool?: unknown): FakePayload {
  return { db: { pool }, logger: { error: vi.fn() } }
}

describe('attachPoolErrorHandler', () => {
  it('给池子挂上 error 监听者', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    expect(pool.listenerCount('error')).toBe(0)
    attachPoolErrorHandler(payload as never)
    expect(pool.listenerCount('error')).toBe(1)
  })

  it('触发 error 时只记日志、不向外抛', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)

    const err = Object.assign(new Error('由于空载事务超时而终止连接'), { code: '25P03' })
    // 没有监听者时这一行会 throw；有监听者才不会。
    expect(() => pool.emit('error', err)).not.toThrow()
    expect(payload.logger.error).toHaveBeenCalledTimes(1)

    const [payloadArg, msg] = payload.logger.error.mock.calls[0]
    expect(msg).toBe('pg_pool_client_error')
    expect(payloadArg).toMatchObject({
      errorCode: 'pg_pool_client_error',
      scope: 'pool',
      pgCode: '25P03',
      message: '由于空载事务超时而终止连接',
    })
  })

  it('没有 pgCode 的普通连接错误也记得下来', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)
    pool.emit('error', new Error('connection terminated unexpectedly'))
    expect(payload.logger.error.mock.calls[0][0]).toMatchObject({ pgCode: null })
  })

  it('给池子新建的 client 也挂上 error 监听者（被遗弃的借出连接走这条）', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)

    const client = new EventEmitter()
    pool.emit('connect', client)
    expect(client.listenerCount('error')).toBe(1)

    // 没有监听者时这一行会 throw —— 那正是 2026-08-24 三个复现进程崩溃的原因
    const err = Object.assign(new Error('由于空载事务超时而终止连接'), { code: '25P03' })
    expect(() => client.emit('error', err)).not.toThrow()
    expect(payload.logger.error).toHaveBeenCalledTimes(1)
    expect(payload.logger.error.mock.calls[0][0]).toMatchObject({ scope: 'client', pgCode: '25P03' })
  })

  it('借出 client 触发 error 后在微任务中调用 client.release(err) 销毁死连接，且容忍已归还的 double-release', async () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)

    const releaseSpy = vi.fn()
    const client = Object.assign(new EventEmitter(), { release: releaseSpy })
    pool.emit('connect', client)

    const err = Object.assign(new Error('idle-in-transaction timeout'), { code: '25P03' })
    client.emit('error', err)
    await Promise.resolve()
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(releaseSpy).toHaveBeenCalledWith(err)

    // 模拟借用方已同步归还后 pg-pool 的 throwOnDoubleRelease
    releaseSpy.mockImplementationOnce(() => {
      throw new Error('Release called on client which has already been released to the pool.')
    })
    expect(() => client.emit('error', err)).not.toThrow()
    await Promise.resolve()
    expect(releaseSpy).toHaveBeenCalledTimes(2)
  })

  it('补齐 pool.options 的 keepAlive / connectionTimeoutMillis 并为初始化期已建立的 _clients 挂载处理器', () => {
    const setKeepAlive = vi.fn()
    const existingClient = Object.assign(new EventEmitter(), {
      connection: { stream: { setKeepAlive } },
    })
    const pool = Object.assign(new EventEmitter(), {
      options: {} as Record<string, unknown>,
      _clients: [existingClient],
    })
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)

    expect(pool.options).toMatchObject({
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    })
    expect(existingClient.listenerCount('error')).toBe(1)
    expect(setKeepAlive).toHaveBeenCalledWith(true, 10_000)
  })

  it('Web 进程配置 DB_STATEMENT_TIMEOUT_MS 时自动补齐 pool 与已建 client 的 query_timeout，迁移进程保持未设置', () => {
    const prevStmt = process.env.DB_STATEMENT_TIMEOUT_MS
    const prevQuery = process.env.DB_QUERY_TIMEOUT_MS
    try {
      delete process.env.DB_QUERY_TIMEOUT_MS
      process.env.DB_STATEMENT_TIMEOUT_MS = '30000'

      const existingClient = Object.assign(new EventEmitter(), {
        connectionParameters: { query_timeout: false as number | false },
      })
      const pool = Object.assign(new EventEmitter(), {
        options: {} as Record<string, unknown>,
        _clients: [existingClient],
      })
      attachPoolErrorHandler(makePayload(pool) as never)

      expect(pool.options.query_timeout).toBe(35_000)
      expect(existingClient.connectionParameters.query_timeout).toBe(35_000)

      delete process.env.DB_STATEMENT_TIMEOUT_MS
      const migratePool = Object.assign(new EventEmitter(), {
        options: {} as Record<string, unknown>,
        _clients: [],
      })
      attachPoolErrorHandler(makePayload(migratePool) as never)
      expect(migratePool.options.query_timeout).toBeUndefined()
    } finally {
      if (prevStmt === undefined) delete process.env.DB_STATEMENT_TIMEOUT_MS
      else process.env.DB_STATEMENT_TIMEOUT_MS = prevStmt
      if (prevQuery === undefined) delete process.env.DB_QUERY_TIMEOUT_MS
      else process.env.DB_QUERY_TIMEOUT_MS = prevQuery
    }
  })

  it('同一个 client 重复 connect 不重复挂', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)
    const client = new EventEmitter()
    pool.emit('connect', client)
    pool.emit('connect', client)
    expect(client.listenerCount('error')).toBe(1)
  })

  it('connect 事件带上非 client 对象时不炸', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)
    expect(() => pool.emit('connect', undefined)).not.toThrow()
    expect(() => pool.emit('connect', { noOn: true })).not.toThrow()
  })

  it('重复调用不重复挂监听者', () => {
    const pool = new EventEmitter()
    const payload = makePayload(pool)
    attachPoolErrorHandler(payload as never)
    attachPoolErrorHandler(payload as never)
    attachPoolErrorHandler(payload as never)
    expect(pool.listenerCount('error')).toBe(1)
  })

  it('db 上没有 pool 时安全跳过', () => {
    const payload = makePayload(undefined)
    expect(() => attachPoolErrorHandler(payload as never)).not.toThrow()
  })

  it('pool 不是 EventEmitter（没有 on 方法）时安全跳过', () => {
    const payload = makePayload({ query: () => undefined })
    expect(() => attachPoolErrorHandler(payload as never)).not.toThrow()
  })
})

