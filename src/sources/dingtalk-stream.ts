/** DingTalk Stream transport: registers a robot callback subscription, keeps the WebSocket up, and acknowledges frames. */
import { setTimeout as delay } from 'node:timers/promises'
import { DingtalkError, type DingtalkApp } from './dingtalk-api.ts'

export const ROBOT_TOPIC = '/v1.0/im/bot/messages/get'
export interface StreamFrame { type?: string; headers?: { messageId?: string; topic?: string }; data?: unknown }
/** The callback payload carried by a frame, parsed from the JSON string DingTalk sends. */
export function frameEvent(frame: StreamFrame): unknown {
  return typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data
}
/** The acknowledgement a frame needs; `disconnect` needs none and `undefined` says so. */
export function frameAck(frame: StreamFrame): { code: number; message: string; headers: Record<string, string>; data: string } | undefined {
  const messageId = frame.headers?.messageId ?? ''
  const topic = frame.headers?.topic ?? ''
  if (frame.type === 'SYSTEM') {
    if (topic === 'disconnect') return undefined
    return { code: 200, message: 'OK', headers: { messageId, contentType: 'application/json' },
      data: typeof frame.data === 'string' ? frame.data : '{}' }
  }
  if (frame.type === 'EVENT') return { code: 200, message: 'OK', headers: { messageId, contentType: 'application/json' }, data: '{"status":"SUCCESS"}' }
  if (frame.type === 'CALLBACK' && topic === ROBOT_TOPIC) {
    return { code: 200, message: 'OK', headers: { messageId, contentType: 'application/json' }, data: '{"response":null}' }
  }
  return { code: 404, message: 'topic not supported', headers: { messageId, contentType: 'application/json' }, data: '{}' }
}

export interface StreamOptions {
  app: DingtalkApp
  signal: AbortSignal
  /** Handles one callback payload; a throw leaves the frame unacknowledged so the gateway redelivers it. */
  onEvent(event: unknown): Promise<void> | void
  onReady(): void
  onLine(line: string): void
}

/** Registers a fresh connection and runs it until the socket closes or the signal aborts. */
async function runOnce(options: StreamOptions): Promise<void> {
  const { app, signal, onLine } = options
  const answer = await fetch('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: app.clientId, clientSecret: app.clientSecret,
      subscriptions: [{ type: 'CALLBACK', topic: ROBOT_TOPIC }], ua: 'dsh-superagent' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  const opened = (await answer.json().catch(() => ({}))) as { endpoint?: unknown; ticket?: unknown; message?: unknown }
  if (!answer.ok || typeof opened.endpoint !== 'string' || typeof opened.ticket !== 'string') {
    throw new DingtalkError(`DingTalk refused the Stream connection (${answer.status}): ${
      typeof opened.message === 'string' ? opened.message : answer.statusText}`)
  }
  if (!opened.endpoint.startsWith('wss://')) throw new DingtalkError('DingTalk returned a Stream endpoint that is not wss://')
  const socket = new WebSocket(`${opened.endpoint}?ticket=${encodeURIComponent(opened.ticket)}`)
  let lastFrame = Date.now()
  let chain = Promise.resolve()
  const stop = (): void => { try { socket.close() } catch { /* already closed */ } }
  signal.addEventListener('abort', stop, { once: true })
  const closed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('The DingTalk Stream did not open within 15 seconds')) }, 15_000)
    socket.addEventListener('open', () => { clearTimeout(timer); options.onReady() }, { once: true })
    socket.addEventListener('message', (event: MessageEvent) => {
      lastFrame = Date.now()
      const text = typeof event.data === 'string' ? event.data : ''
      if (!text) return
      chain = chain.then(async () => {
        let frame: StreamFrame
        try { frame = JSON.parse(text) as StreamFrame } catch { onLine('Stream sent a frame that is not JSON'); return }
        const ack = frameAck(frame)
        if (frame.type === 'SYSTEM' && frame.headers?.topic === 'disconnect') { try { socket.close() } catch { /* already closed */ }; return }
        if (frame.type === 'CALLBACK' && frame.headers?.topic === ROBOT_TOPIC) {
          try { await options.onEvent(frameEvent(frame)) } catch (error) {
            onLine(`Stream event failed and stays unacknowledged: ${String(error)}`)
            return
          }
        }
        if (ack) socket.send(JSON.stringify(ack))
      }).catch(error => { onLine(`Stream handling failed: ${String(error)}`) })
    })
    socket.addEventListener('close', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { /* The close event that follows is the one race we act on. */ })
  })
  closed.finally(() => signal.removeEventListener('abort', stop)).catch(() => {})
  // A healthy Stream may send nothing for minutes; this only watches the socket, and reconnects a half-open one.
  const heartbeat = setInterval(() => {
    const close = (): void => { try { socket.close() } catch { /* already closed */ } }
    if (socket.readyState !== WebSocket.OPEN) { close(); return }
    if (Date.now() - lastFrame > 10 * 60_000) { onLine('The DingTalk Stream was silent for ten minutes; reconnecting'); close() }
  }, 30_000)
  try { await closed } finally { clearInterval(heartbeat); await chain }
}

/** Runs the Stream until the signal aborts, re-registering with exponential backoff after a failed or closed connection. */
export async function startDingtalkStream(options: StreamOptions): Promise<void> {
  let attempt = 0
  while (!options.signal.aborted) {
    const began = Date.now()
    try { await runOnce(options) } catch (error) {
      if (!options.signal.aborted) options.onLine(`DingTalk Stream failed: ${String(error)}`)
    }
    if (options.signal.aborted) return
    attempt = Date.now() - began > 60_000 ? 1 : attempt + 1
    const wait = Math.min(1_000 * 2 ** (attempt - 1), 60_000) + Math.random() * 1_000
    await delay(wait, undefined, { signal: options.signal }).catch(() => {})
  }
}
