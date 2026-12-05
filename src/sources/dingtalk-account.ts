/** The account facts the DingTalk card shows: the observer's dws enterprise, the app's enterprise, and dws token health. */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const DAY = 24 * 60 * 60_000
export interface DwsProfile { corpId?: string; corpName?: string; userId?: string; userName?: string }
export interface DwsAuth { tokenValid: boolean; refreshValid: boolean; expiresAt?: string; refreshExpiresAt?: string }
interface ProfilesFile { currentProfile?: string; profiles?: { corpId?: string; corpName?: string; userId?: string; userName?: string }[] }
/** Reads the active dws profile without spawning the CLI; a missing or malformed file simply leaves the enterprise unknown. */
export function readDwsProfile(configDir: string, preferred?: string): DwsProfile | undefined {
  try {
    const data = JSON.parse(readFileSync(join(configDir, 'profiles.json'), 'utf8')) as ProfilesFile
    const profiles = Array.isArray(data.profiles) ? data.profiles : []
    const wanted = preferred?.trim()
    const profile = (wanted ? profiles.find(item => `${item.corpId ?? ''}:${item.userId ?? ''}` === wanted) : undefined)
      ?? profiles.find(item => `${item.corpId ?? ''}:${item.userId ?? ''}` === data.currentProfile)
      ?? profiles[0]
    if (!profile) return undefined
    return { ...profile.corpId ? { corpId: profile.corpId } : {}, ...profile.corpName ? { corpName: profile.corpName } : {},
      ...profile.userId ? { userId: profile.userId } : {}, ...profile.userName ? { userName: profile.userName } : {} }
  } catch { return undefined }
}
/** Reads dws token validity through `dws auth status`; absent CLI/login leaves the token state unknown rather than failing the Source. */
export async function readDwsAuth(program: string, configDir: string, preferred?: string): Promise<DwsAuth | undefined> {
  try {
    const args = ['auth', 'status', '--format', 'json', ...preferred?.trim() ? ['--profile', preferred.trim()] : []]
    const { stdout } = await exec(program, args, { timeout: 15_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, DWS_CONFIG_DIR: configDir } })
    const data = JSON.parse(stdout) as { success?: boolean; token_valid?: unknown; refresh_token_valid?: unknown; expires_at?: unknown; refresh_expires_at?: unknown }
    if (data.success === false) return undefined
    return { tokenValid: data.token_valid === true, refreshValid: data.refresh_token_valid === true,
      ...typeof data.expires_at === 'string' ? { expiresAt: data.expires_at } : {},
      ...typeof data.refresh_expires_at === 'string' ? { refreshExpiresAt: data.refresh_expires_at } : {} }
  } catch { return undefined }
}
const day = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : value
}
/**
 * A matching or pending account is ready; two known and different enterprises are an error, as is an invalid refresh token.
 * An expired access token with a valid refresh token is expected and will renew on the next CLI call.
 */
export function accountHealth(dws: DwsProfile | undefined, app: { id: string } | undefined, auth?: DwsAuth): { state: 'ready' | 'error'; detail: string } {
  const dwsLabel = dws?.corpName ?? dws?.corpId
  let base: string
  let state: 'ready' | 'error' = 'ready'
  if (!dws && !app) base = '企业待确认：dws 未登录，app 尚未收到机器人消息'
  else if (!dws) base = `app 企业（回调）${app!.id}；dws 未登录`
  else if (!app) base = `dws 企业 ${dwsLabel ?? '未知'}；app 企业待首条机器人消息确认`
  else if (dws.corpId && dws.corpId === app.id) base = `dws / app 企业：${dwsLabel ?? app.id}`
  else { base = `企业错位：app 企业（回调）${app.id} ≠ dws 企业 ${dwsLabel ?? '未知'}${dws.corpId ? `（${dws.corpId}）` : ''}`; state = 'error' }
  if (!dws || !auth) return { state, detail: base }
  const refreshUntil = day(auth.refreshExpiresAt)
  if (!auth.refreshValid) return { state: 'error', detail: `${base}；dws 登录已失效，请重新登录` }
  if (!auth.tokenValid) return { state, detail: `${base}；access token 已过期，将自动续期` }
  const remaining = auth.refreshExpiresAt ? Date.parse(auth.refreshExpiresAt) - Date.now() : Number.NaN
  if (Number.isFinite(remaining) && remaining < 3 * DAY) return { state, detail: `${base}；refresh 将于 ${refreshUntil ?? '近期'} 过期，请重新登录` }
  return { state, detail: `${base}；登录有效${refreshUntil ? `（refresh 至 ${refreshUntil}）` : ''}` }
}
