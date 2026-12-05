/**
 * Scan-to-create onboarding: DingTalk's device-code app registration.
 * The flow is the one DingTalk's own DSH connector uses (MIT, DingTalk-Real-AI/dsh-dingtalk):
 * init -> begin -> show the QR -> poll until the scan created an in-org app, which returns its AppKey/AppSecret.
 */
const BASE = (): string => process.env.DINGTALK_REGISTRATION_BASE_URL?.trim() || 'https://oapi.dingtalk.com'
const SOURCE = (): string => process.env.DINGTALK_REGISTRATION_SOURCE?.trim() || 'DING_DSH'
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
})

interface ApiBody extends Record<string, unknown> { errcode: number; errmsg?: string }
async function post<T extends ApiBody>(path: string, body: unknown, action: string): Promise<T> {
  const response = await fetch(`${BASE()}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`[${action}] HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
  const data = await response.json() as T
  if (!data || data.errcode !== 0) throw new Error(`[${action}] ${data?.errmsg || 'unknown error'} (errcode=${data?.errcode ?? 'N/A'})`)
  return data
}
function withSource(uri: string, source: string): string {
  const url = new URL(uri)
  url.searchParams.set('source', source)
  return url.toString()
}
export interface RegistrationBegin {
  deviceCode: string
  verificationUriComplete: string
  userCode?: string
  expiresInSeconds: number
  intervalSeconds: number
}
/** Starts a registration and returns what the person scans; the QR URL is complete, the code is for typing. */
export async function beginRegistration(source = SOURCE()): Promise<RegistrationBegin> {
  const init = await post<ApiBody & { nonce?: string }>('/app/registration/init', { source }, 'init')
  const nonce = String(init.nonce ?? '').trim()
  if (!nonce) throw new Error('[init] missing nonce')
  const begin = await post<ApiBody & { device_code?: string; verification_uri_complete?: string; user_code?: string; expires_in?: number; interval?: number }>(
    '/app/registration/begin', { nonce }, 'begin')
  const deviceCode = String(begin.device_code ?? '').trim()
  const verificationUri = String(begin.verification_uri_complete ?? '').trim()
  if (!deviceCode || !verificationUri) throw new Error('[begin] missing device_code / verification_uri_complete')
  const expires = Number(begin.expires_in ?? 7200)
  const interval = Number(begin.interval ?? 5)
  return { deviceCode, verificationUriComplete: withSource(verificationUri, source),
    ...begin.user_code ? { userCode: String(begin.user_code) } : {},
    expiresInSeconds: Number.isFinite(expires) && expires > 0 ? expires : 7200,
    intervalSeconds: Number.isFinite(interval) && interval > 0 ? interval : 5 }
}
export interface PollAnswer { status: string; clientId?: string; clientSecret?: string; failReason?: string; fields?: string[] }
/** One poll; exported so a test can stand in for the network. */
export async function pollRegistration(deviceCode: string): Promise<PollAnswer> {
  const polled = await post<ApiBody & Record<string, unknown>>('/app/registration/poll', { device_code: deviceCode }, 'poll')
  // The success answer has been seen both flat and under data/result; accept either, and both credential spellings.
  const nested = [polled.data, polled.result].filter((value): value is Record<string, unknown> => !!value && typeof value === 'object')
  const record = Object.assign({}, ...nested, polled) as Record<string, unknown>
  const text = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
  const clientId = text(record.client_id ?? record.clientId ?? record.app_key ?? record.appKey)
  const clientSecret = text(record.client_secret ?? record.clientSecret ?? record.app_secret ?? record.appSecret)
  const status = (text(record.status) || (clientId && clientSecret ? 'SUCCESS' : '')).toUpperCase()
  const failReason = text(record.fail_reason ?? record.failReason)
  return { status, ...clientId ? { clientId } : {}, ...clientSecret ? { clientSecret } : {}, ...failReason ? { failReason } : {},
    // Names only, never values, so a surprising success can be diagnosed without leaking the secret.
    fields: Object.keys(record).filter(key => !/secret|token/i.test(key)) }
}
/** Polls until the scan creates the app; transient failures get a two-minute retry window, as the connector allows. */
export async function waitForCredentials(begin: RegistrationBegin, options: { poll?: typeof pollRegistration; signal?: AbortSignal } = {}): Promise<{ clientId: string; clientSecret: string }> {
  const poll = options.poll ?? pollRegistration
  const started = Date.now()
  let retryStart = 0
  while (Date.now() - started < begin.expiresInSeconds * 1000) {
    await sleep(begin.intervalSeconds * 1000, options.signal)
    let answer
    try { answer = await poll(begin.deviceCode) } catch (error) {
      if (!retryStart) retryStart = Date.now()
      if (Date.now() - retryStart < 2 * 60_000) continue
      throw error
    }
    if (answer.status === 'WAITING') { retryStart = 0; continue }
    if (answer.status === 'SUCCESS') {
      if (!answer.clientId || !answer.clientSecret) throw new Error('authorization succeeded but credentials are missing')
      return { clientId: answer.clientId, clientSecret: answer.clientSecret }
    }
    // Terminal statuses fail at once; an unknown one gets the same two-minute grace as a transient poll error.
    if (answer.status === 'FAIL') throw new Error(answer.failReason || 'authorization failed')
    if (answer.status === 'EXPIRED') throw new Error('authorization expired, please retry')
    if (!retryStart) retryStart = Date.now()
    if (Date.now() - retryStart < 2 * 60_000) continue
    throw new Error('authorization returned unknown status')
  }
  throw new Error('authorization timeout, please retry')
}
/** Renders the scan URL as a terminal QR when `qrcode-terminal` is installed, and reports when it is not. */
export async function renderQr(content: string): Promise<string | null> {
  try {
    // The package is CommonJS: a loader may expose `generate` as a named export or only under `default`.
    const mod = await import('qrcode-terminal') as { generate?: (text: string, options: { small?: boolean }, done: (out: string) => void) => void;
      default?: { generate?: (text: string, options: { small?: boolean }, done: (out: string) => void) => void } }
    const qr = mod.generate ? mod : mod.default
    if (!qr || typeof qr.generate !== 'function') return null
    return await new Promise<string>(resolve => qr.generate!(content, { small: true }, out => resolve(out)))
  } catch { return null }
}
