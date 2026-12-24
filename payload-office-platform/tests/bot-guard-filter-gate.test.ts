/**
 * 筛选页并发闸：用真实 http 服务器与真实响应对象验证名额的占用和归还，
 * 不 mock ServerResponse——故障的关键就在「客户端断开」与「响应结束」的差别上。
 */
import { createServer, get, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createFilterGate, trackCurrentResponse } from '../src/lib/bot-guard/filter-gate'

const HOLD_MS = 150

const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise((resolve) => s.close(resolve))
  }
})

/** 起一个服务器：每个请求先过闸，过闸后挂起，等测试手动结束响应。 */
async function start(max: number) {
  const tracker = trackCurrentResponse()
  const gate = createFilterGate({ max, currentResponse: tracker.current, abandonedHoldMs: HOLD_MS })
  const pending: ServerResponse[] = []
  const server = createServer(async (_req, res) => {
    await Promise.resolve() // proxy 是异步的，关联必须能跨 await
    if (!gate.tryEnter()) {
      res.statusCode = 429
      res.end()
      return
    }
    pending.push(res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const request = () => {
    const req = get({ host: '127.0.0.1', port, agent: false })
    const status = new Promise<number | 'aborted'>((resolve) => {
      req.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', () => resolve('aborted'))
    })
    return { abort: () => req.destroy(), status }
  }
  return { gate, pending, request, stop: tracker.stop }
}

describe('createFilterGate', () => {
  it('同时处理数达到上限后拒绝，正常响应结束后立即归还名额', async () => {
    const s = await start(2)
    const a = s.request()
    const b = s.request()
    await vi.waitFor(() => expect(s.pending).toHaveLength(2))
    expect(await s.request().status).toBe(429)

    s.pending[0].end('ok')
    s.pending[1].end('ok')
    expect([await a.status, await b.status]).toEqual([200, 200])
    await vi.waitFor(() => expect(s.gate.inFlight()).toBe(0))

    const again = s.request()
    await vi.waitFor(() => expect(s.pending).toHaveLength(3))
    s.pending[2].end('ok')
    expect(await again.status).toBe(200)
    s.stop()
  })

  it('客户端提前断开时名额再占用一段时间：服务端仍在渲染，不能立刻放新请求进来', async () => {
    const s = await start(1)
    const a = s.request()
    await vi.waitFor(() => expect(s.pending).toHaveLength(1))
    const closed = new Promise((resolve) => s.pending[0].once('close', resolve))
    a.abort()
    await closed

    expect(s.gate.inFlight()).toBe(1)
    expect(await s.request().status).toBe(429)
    await vi.waitFor(() => expect(s.gate.inFlight()).toBe(0), { timeout: HOLD_MS * 10 })
    s.stop()
  })

  it('被拒绝的请求不占名额', async () => {
    const s = await start(1)
    s.request()
    await vi.waitFor(() => expect(s.pending).toHaveLength(1))
    for (let i = 0; i < 5; i++) expect(await s.request().status).toBe(429)
    expect(s.gate.inFlight()).toBe(1)
    s.pending[0].end('ok')
    await vi.waitFor(() => expect(s.gate.inFlight()).toBe(0))
    s.stop()
  })

  it('关联不到响应时放行且不计数（没有归还时机，计了就永久泄漏）', () => {
    const gate = createFilterGate({ max: 1, currentResponse: () => null, abandonedHoldMs: HOLD_MS })
    for (let i = 0; i < 3; i++) expect(gate.tryEnter()).toBe(true)
    expect(gate.inFlight()).toBe(0)
  })

  it('过闸前（如等待搜索引擎验真时）客户端就已断开：仍占名额，到时归还', async () => {
    const tracker = trackCurrentResponse()
    const gate = createFilterGate({ max: 1, currentResponse: tracker.current, abandonedHoldMs: HOLD_MS })
    let arrived = (): void => undefined
    const arrival = new Promise<void>((resolve) => (arrived = resolve))
    const entered = new Promise<boolean>((resolve) => {
      const server = createServer(async (_req, res) => {
        const closed = new Promise((done) => res.once('close', done))
        arrived()
        await closed
        resolve(gate.tryEnter())
      })
      servers.push(server)
      server.listen(0, '127.0.0.1', () => {
        const req = get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, agent: false })
        req.on('error', () => undefined)
        void arrival.then(() => req.destroy())
      })
    })

    expect(await entered).toBe(true)
    expect(gate.inFlight()).toBe(1)
    await vi.waitFor(() => expect(gate.inFlight()).toBe(0), { timeout: HOLD_MS * 10 })
    tracker.stop()
  })
})
