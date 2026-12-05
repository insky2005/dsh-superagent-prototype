/** In-flight DingTalk scan registrations started from the panel, and the credentials they write on success. */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { credentialsPath } from '../sources/dingtalk-api.ts'
import { beginRegistration, pollRegistration, renderQr, type RegistrationBegin } from '../sources/dingtalk-register.ts'

export interface RegistrationView {
  registrationId: string
  verificationUriComplete: string
  userCode?: string
  /** Terminal-block QR ready for a `<pre>`, or null when the renderer is unavailable. */
  qr: string | null
  expiresAt: string
}
export interface RegistrationStatus {
  status: 'waiting' | 'success' | 'failed' | 'expired'
  error?: string
  credentialsFile?: string
}
interface Pending { source: string; begin: RegistrationBegin; startedAt: number; partial: number; unknown: number }
const pending = new Map<string, Pending>()
const MAX_AGE_MS = 2 * 60 * 60 * 1000
function prune(): void {
  for (const [id, item] of pending) if (Date.now() - item.startedAt > MAX_AGE_MS) pending.delete(id)
}
/** Starts a scan; a source has one pending registration, and a new one replaces it. */
export async function startDingtalkRegistration(source: string): Promise<RegistrationView> {
  prune()
  for (const [id, item] of pending) if (item.source === source) pending.delete(id)
  const begin = await beginRegistration()
  const registrationId = randomUUID()
  pending.set(registrationId, { source, begin, startedAt: Date.now(), partial: 0, unknown: 0 })
  const qr = await renderQr(begin.verificationUriComplete)
  return { registrationId, verificationUriComplete: begin.verificationUriComplete,
    ...begin.userCode ? { userCode: begin.userCode } : {},
    qr: qr ? qr.replace(/\x1b\[[0-9;]*m/g, '') : null,
    expiresAt: new Date(Date.now() + begin.expiresInSeconds * 1000).toISOString() }
}
async function writeCredentials(file: string, clientId: string, clientSecret: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify({ clientId, clientSecret }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(file, 0o600).catch(() => { /* Windows may not support it. */ })
}
/** Writes credentials copied from the DingTalk console, for a registration whose poll cannot finish. */
export async function saveDingtalkCredentials(configuredFile: string, clientId: string, clientSecret: string): Promise<{ credentialsFile: string }> {
  const id = clientId.trim(); const secret = clientSecret.trim()
  if (!id || !secret) throw new Error('Client ID and Client Secret are required')
  const file = credentialsPath(configuredFile)
  try { await writeCredentials(file, id, secret) } catch (error) {
    throw new Error(`Cannot write ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { credentialsFile: file }
}
/** Polls one scan once; success writes the credentials file the Source reads and ends the registration. */
export async function pollDingtalkRegistration(source: string, registrationId: string, configuredFile: string): Promise<RegistrationStatus> {
  const item = pending.get(registrationId)
  if (!item || item.source !== source) return { status: 'expired' }
  if (Date.now() - item.startedAt > item.begin.expiresInSeconds * 1000) {
    pending.delete(registrationId)
    return { status: 'expired' }
  }
  let answer
  try { answer = await pollRegistration(item.begin.deviceCode) } catch (error) {
    // A transient poll failure keeps the registration alive; the next poll may succeed.
    return { status: 'waiting', error: String(error) }
  }
  if (answer.status === 'WAITING') return { status: 'waiting' }
  if (answer.status === 'SUCCESS') {
    if (!answer.clientId || !answer.clientSecret) {
      // Some answers report success a beat before the credentials; keep polling a few times before failing.
      item.partial += 1
      const fields = answer.fields?.join(', ') ?? ''
      console.error(`[dingtalk-registration] success without credentials (fields: ${fields})`)
      if (item.partial < 3) return { status: 'waiting', error: 'DingTalk reported success without app credentials yet' }
      pending.delete(registrationId)
      return { status: 'failed', error: `DingTalk reported success without app credentials (fields: ${fields})` }
    }
    const file = credentialsPath(configuredFile)
    try { await writeCredentials(file, answer.clientId, answer.clientSecret) } catch (error) {
      console.error(`[dingtalk-registration] cannot write ${file}: ${String(error)}`)
      pending.delete(registrationId)
      return { status: 'failed', error: `Cannot write ${file}: ${error instanceof Error ? error.message : String(error)}` }
    }
    pending.delete(registrationId)
    return { status: 'success', credentialsFile: file }
  }
  if (answer.status === 'FAIL' || answer.status === 'EXPIRED') {
    pending.delete(registrationId)
    console.error(`[dingtalk-registration] ${answer.status}: ${answer.failReason ?? ''}`)
    return answer.status === 'EXPIRED'
      ? { status: 'expired' }
      : { status: 'failed', ...answer.failReason ? { error: answer.failReason } : {} }
  }
  // An unexpected status is reported but not terminal; the QR stays valid until it expires.
  item.unknown += 1
  console.error(`[dingtalk-registration] unexpected status ${JSON.stringify(answer.status)} (fields: ${answer.fields?.join(', ') ?? ''})`)
  return { status: 'waiting', error: `DingTalk returned status ${answer.status || '(empty)'}` }
}
