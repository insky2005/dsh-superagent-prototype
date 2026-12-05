/** DingTalk app credentials, the cached app access token, and the OpenAPI calls the Source makes as its robot. */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The internal application the Source acts as: its AppKey is the robot code, and its AppSecret signs the token request. */
export interface DingtalkApp { clientId: string; clientSecret: string }

/** A DingTalk OpenAPI failure, carrying the HTTP status and the service's stable error code when it sent one. */
export class DingtalkError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message) }
}

/** The credentials file setup reads: `$DSH_HOME/.dingtalk.json`, holding `{ "clientId": ..., "clientSecret": ... }`. */
export const defaultCredentialsPath = (): string => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), '.dingtalk.json')
export const credentialsPath = (configured: string): string => configured || defaultCredentialsPath()

/** Reads and validates the credentials file; both `clientId/clientSecret` and DingTalk's `appKey/appSecret` names are accepted. */
export async function loadDingtalkApp(path: string): Promise<DingtalkApp> {
  const text = await readFile(path, 'utf8').catch((error: unknown) => {
    throw new DingtalkError(`Cannot read the DingTalk credentials file ${path}: ${String(error)}`)
  })
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new DingtalkError(`The DingTalk credentials file ${path} is not JSON`) }
  const record = (value ?? {}) as Record<string, unknown>
  const clientId = typeof record.clientId === 'string' ? record.clientId : typeof record.appKey === 'string' ? record.appKey : ''
  const clientSecret = typeof record.clientSecret === 'string' ? record.clientSecret
    : typeof record.appSecret === 'string' ? record.appSecret : ''
  if (!clientId.trim() || !clientSecret.trim()) throw new DingtalkError(`The DingTalk credentials file ${path} needs clientId and clientSecret`)
  return { clientId: clientId.trim(), clientSecret: clientSecret.trim() }
}

let current: DingtalkApp | undefined
let token: { value: string; expiresAt: number } | undefined
/** Binds the app the Channel and Stream act as; called whenever the Source starts or its configuration changes. */
export function configureDingtalk(app: DingtalkApp | undefined): void {
  current = app
  token = undefined
}
export const dingtalkApp = (): DingtalkApp => {
  if (!current) throw new DingtalkError('The DingTalk Source has no app credentials')
  return current
}

/** Exchanges the app credentials for an access token, cached until five minutes before it expires. */
export async function dingtalkToken(signal?: AbortSignal): Promise<string> {
  if (token && Date.now() < token.expiresAt - 300_000) return token.value
  const app = dingtalkApp()
  const value = await request<{ accessToken?: string; expireIn?: number }>('POST', 'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    { appKey: app.clientId, appSecret: app.clientSecret }, signal, false)
  if (!value.accessToken) throw new DingtalkError('DingTalk did not return an access token')
  token = { value: value.accessToken, expiresAt: Date.now() + (value.expireIn ?? 7200) * 1000 }
  return token.value
}

const timeout = (signal?: AbortSignal): AbortSignal => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)

/** Calls an OpenAPI endpoint with the app token; a non-2xx answer becomes a DingtalkError with its code. */
export async function dingtalkCall<T>(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>(method, `https://api.dingtalk.com${path}`, body, signal, true)
}

async function request<T>(method: string, url: string, body: unknown, signal: AbortSignal | undefined, authorized: boolean): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (authorized) headers['x-acs-dingtalk-access-token'] = await dingtalkToken(signal)
  const response = await fetch(url, { method, headers, body: JSON.stringify(body), signal: timeout(signal) })
  const text = await response.text()
  let parsed: unknown = undefined
  try { parsed = text ? JSON.parse(text) : undefined } catch { /* A non-JSON error body is kept as text below. */ }
  if (!response.ok) {
    const record = (parsed ?? {}) as { code?: unknown; message?: unknown }
    const code = typeof record.code === 'string' ? record.code : undefined
    const message = typeof record.message === 'string' ? record.message : text.slice(0, 400) || response.statusText
    throw new DingtalkError(`DingTalk ${method} ${new URL(url).pathname} failed (${response.status}): ${message}`, response.status, code)
  }
  return (parsed ?? {}) as T
}

/** Posts to a conversation's `sessionWebhook`, which replying within the callback's lifetime needs no robot send. */
export async function sendWebhook(url: string, payload: unknown, signal?: AbortSignal): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  try { headers['x-acs-dingtalk-access-token'] = await dingtalkToken(signal) } catch { /* The webhook URL is itself the credential. */ }
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: timeout(signal) })
  if (!response.ok) throw new DingtalkError(`DingTalk sessionWebhook failed (${response.status})`, response.status)
}
