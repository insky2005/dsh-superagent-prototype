/** Panel-driven `dws auth login --device`: starts the device flow, parses its code and URL, and reports the outcome. */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renderQr } from '../sources/dingtalk-register.ts'

export interface LoginView { loginId: string; url?: string; code?: string }
export interface LoginStatus { status: 'waiting' | 'success' | 'failed'; url?: string; code?: string; qr?: string | null; error?: string }
interface Login { child: ChildProcess; url?: string; code?: string; output: string; done: boolean; error?: string; startedAt: number; kicked?: boolean }
const logins = new Map<string, Login>()
const MAX_AGE_MS = 15 * 60_000
/** Reads the device-flow lines the CLI prints: the one-time code and the verification URL. */
export function parseLoginOutput(text: string): { url?: string; code?: string } {
  const url = /https:\/\/[^\s"']*oauth2\/device\/verify[^\s"']*/i.exec(text)?.[0]
  const explicit = /(?:授权码|user[_ ]?code)[:：]?\s*([A-Z0-9-]{4,32})/i.exec(text)?.[1]
  const fromUrl = url ? /[?&]user_code=([A-Z0-9-]+)/i.exec(url)?.[1] : undefined
  const code = explicit ?? fromUrl
  return { ...url ? { url } : {}, ...code ? { code: code.toUpperCase() } : {} }
}
function prune(): void {
  for (const [id, login] of logins) {
    if (Date.now() - login.startedAt < MAX_AGE_MS) continue
    if (!login.done) login.child.kill('SIGTERM')
    logins.delete(id)
  }
}
/** Starts the flow; the returned URL and code may appear a moment later, so the caller polls the status. */
export function startDingtalkLogin(options: { program: string; configDir: string; profile?: string }): LoginView {
  prune()
  for (const [id, login] of logins) if (!login.done) { login.child.kill('SIGTERM'); logins.delete(id) }
  const loginId = randomUUID()
  const args = ['auth', 'login', '--device', '--no-browser', ...options.profile ? ['--profile', options.profile] : []]
  const child = spawn(options.program, args, { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DWS_CONFIG_DIR: options.configDir } })
  const login: Login = { child, output: '', done: false, startedAt: Date.now() }
  const collect = (chunk: Buffer): void => {
    login.output = `${login.output}${chunk.toString()}`.slice(-8000)
    const parsed = parseLoginOutput(login.output)
    login.url ??= parsed.url
    login.code ??= parsed.code
  }
  child.stdout?.on('data', collect); child.stderr?.on('data', collect)
  child.on('error', error => { login.done = true; login.error = String(error) })
  child.on('close', code => {
    login.done = true
    if (code !== 0) login.error ??= login.output.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? `dws exited with ${code}`
  })
  logins.set(loginId, login)
  return { loginId, ...login.url ? { url: login.url } : {}, ...login.code ? { code: login.code } : {} }
}
/** True once for a finished login, so the API can ask the observer to retry exactly once. */
export function takeLoginKick(loginId: string): boolean {
  const login = logins.get(loginId)
  if (!login || !login.done || login.error || login.kicked) return false
  login.kicked = true
  return true
}
/** Reads the flow once; a finished login stays readable so the panel can show its outcome after a reload. */
export async function dingtalkLoginStatus(loginId: string): Promise<LoginStatus> {
  const login = logins.get(loginId)
  if (!login) return { status: 'failed', error: 'Login not found or expired; start again' }
  const base = { ...login.url ? { url: login.url } : {}, ...login.code ? { code: login.code } : {} }
  const qr = login.url ? (await renderQr(login.url))?.replace(/\x1b\[[0-9;]*m/g, '') : undefined
  if (!login.done) return { status: 'waiting', ...base, ...qr ? { qr } : {} }
  if (login.error) return { status: 'failed', ...base, error: login.error }
  return { status: 'success', ...base, ...qr ? { qr } : {} }
}
