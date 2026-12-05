import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/sources/dingtalk-register.ts', () => ({
  beginRegistration: vi.fn(async () => ({ deviceCode: 'device', verificationUriComplete: 'https://open-dev/x?user_code=CODE',
    userCode: 'CODE', expiresInSeconds: 60, intervalSeconds: 1 })),
  pollRegistration: vi.fn(async () => ({ status: 'SUCCESS', clientId: 'ding_app', clientSecret: 'secret' })),
  renderQr: vi.fn(async () => 'QR-BLOCKS'),
}))

import { pollDingtalkRegistration, saveDingtalkCredentials, startDingtalkRegistration } from '../src/app/dingtalk-registration.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe('panel DingTalk registration', () => {
  it('starts a scan, then writes the credentials the Source reads and ends the registration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dingtalk-registration-')); directories.push(directory)
    const file = join(directory, 'app.json')
    const view = await startDingtalkRegistration('dingtalk')
    expect(view).toMatchObject({ verificationUriComplete: 'https://open-dev/x?user_code=CODE', userCode: 'CODE', qr: 'QR-BLOCKS' })
    expect(await pollDingtalkRegistration('dingtalk', view.registrationId, file)).toEqual({ status: 'success', credentialsFile: file })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ clientId: 'ding_app', clientSecret: 'secret' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // A finished registration is gone; the next poll reports it as expired.
    expect(await pollDingtalkRegistration('dingtalk', view.registrationId, file)).toEqual({ status: 'expired' })
  })
  it('writes credentials copied from the console, for a scan whose poll cannot finish', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dingtalk-manual-')); directories.push(directory)
    const file = join(directory, 'app.json')
    await expect(saveDingtalkCredentials(file, 'ding_app', 'secret')).resolves.toEqual({ credentialsFile: file })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ clientId: 'ding_app', clientSecret: 'secret' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    await expect(saveDingtalkCredentials(file, ' ', 'secret')).rejects.toThrow(/required/)
  })
})
