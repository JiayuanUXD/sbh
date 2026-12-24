import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { ServerResponse } from 'node:http'

/**
 * 筛选页并发闸：限制本实例同时处理的筛选页数量，超出的由守卫直接回 429。
 *
 * 单 IP 限速挡不住「每个 IP 只来一两次」的代理池；真正耗尽内存的是同时在渲染的页面数，
 * 所以这里不看来源、只看总量，作为语言规则被绕过（伪装成中文浏览器）时的兜底。
 */

const REQUEST_START_CHANNEL = 'http.server.request.start'

/** 已关闭的响应只留一个标记：过闸时仍须知道「有过响应、但客户端已断开」。 */
type TrackedResponse = ServerResponse | 'closed'

type ResponseTracker = Readonly<{ current(): TrackedResponse | null; stop(): void }>

/**
 * 让 proxy 拿到本次请求的真实 Node 响应。
 *
 * proxy 只看得到 NextRequest，既不知道页面何时渲染完，`request.signal` 也只在客户端
 * 提前断开时触发。Node 在派发每个请求前会同步发布 `http.server.request.start`，
 * 在这里把响应放进 AsyncLocalStorage，同一请求后续的异步链路都能取到。
 */
export function trackCurrentResponse(): ResponseTracker {
  const storage = new AsyncLocalStorage<{ response: TrackedResponse }>()
  const onStart = (message: unknown): void => {
    const { response } = message as { response: ServerResponse }
    const holder: { response: TrackedResponse } = { response }
    storage.enterWith(holder)
    // 由本请求派生出的长寿命异步资源会一直引用 holder，关闭后放手以免拖住响应对象
    response.once('close', () => {
      holder.response = 'closed'
    })
  }
  subscribe(REQUEST_START_CHANNEL, onStart)
  return {
    current: () => storage.getStore()?.response ?? null,
    stop: () => void unsubscribe(REQUEST_START_CHANNEL, onStart),
  }
}

export type FilterGate = Readonly<{ tryEnter(): boolean; inFlight(): number }>

export function createFilterGate(
  deps: Readonly<{
    max: number
    currentResponse(): TrackedResponse | null
    /** 客户端提前断开后名额继续占用的时长。 */
    abandonedHoldMs: number
  }>,
): FilterGate {
  let active = 0

  return {
    inFlight: () => active,
    /** 拿到名额返回 true；名额随响应结束自动归还，调用方不用管。 */
    tryEnter() {
      const response = deps.currentResponse()
      // 关联不到响应就没有归还时机，计数会永久泄漏，宁可放行
      if (response === null) return true
      if (active >= deps.max) return false

      active += 1
      const release = (): void => {
        active -= 1
      }
      // 客户端先走了，但查询与渲染不会随之取消。立刻归还的话，
      // 「发完就断」的流量（故障期间 7.7 万次 499）等于没有上限。
      const releaseLater = (): void => void setTimeout(release, deps.abandonedHoldMs).unref()
      if (response === 'closed') {
        // 过闸前（如等待搜索引擎验真时）就已断开，放行后页面照样会渲染
        releaseLater()
        return true
      }
      response.once('close', () => (response.writableFinished ? release() : releaseLater()))
      return true
    },
  }
}
