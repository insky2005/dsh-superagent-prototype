import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/dingtalk-setup.ts'
import { beginRegistration, waitForCredentials, type RegistrationBegin } from '../src/sources/dingtalk-register.ts'

afterEach(() => { vi.unstubAllGlobals() })

const begin = (overrides: Partial<RegistrationBegin> = {}): RegistrationBegin => ({ deviceCode: 'device',
  verificationUriComplete: 'https://open-dev.dingtalk.com/x?user_code=ABCD', intervalSeconds: 0.001,
  expiresInSeconds: 2, ...overrides })

describe('dingtalk setup command', () => {
  it('starts a registration and puts the source on the scan URL', async () => {
    const answers = [
      { errcode: 0, errmsg: 'ok', nonce: 'n1' },
      { errcode: 0, errmsg: 'ok', device_code: 'd1', user_code: 'ABCD', expires_in: 60, interval: 1,
        verification_uri_complete: 'https://open-dev.dingtalk.com/x?user_code=ABCD' },
    ]
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      return new Response(JSON.stringify(answers.shift()), { status: 200 })
    }))
    const begin = await beginRegistration('DSH')
    expect(begin).toMatchObject({ deviceCode: 'd1', userCode: 'ABCD', intervalSeconds: 1,
      verificationUriComplete: 'https://open-dev.dingtalk.com/x?user_code=ABCD&source=DSH' })
    expect(calls).toEqual(['https://oapi.dingtalk.com/app/registration/init', 'https://oapi.dingtalk.com/app/registration/begin'])
  })
  it('reads the file, source and output flags, and refuses an unknown one', () => {
    expect(parseArgs([])).toEqual({ file: '', json: false, source: undefined, qr: true, help: false })
    expect(parseArgs(['--file', '/tmp/app.json', '--source', 'DSH', '--json', '--no-qr']))
      .toEqual({ file: '/tmp/app.json', json: true, source: 'DSH', qr: false, help: false })
    expect(parseArgs(['--file=/tmp/app.json']).file).toBe('/tmp/app.json')
    expect(() => parseArgs(['--wat'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--file'])).toThrow(/needs a value/)
  })
  it('polls until the scan returns credentials, and tolerates a transient failure', async () => {
    const answers = [{ status: 'WAITING' }, { status: 'SUCCESS', clientId: 'ding_app', clientSecret: 'secret' }]
    let calls = 0
    const poll = vi.fn(async () => {
      calls += 1
      if (calls === 1) throw new Error('network')
      return answers.shift()!
    })
    await expect(waitForCredentials(begin(), { poll })).resolves.toEqual({ clientId: 'ding_app', clientSecret: 'secret' })
    expect(calls).toBe(3)
  })
  it('reports an expired or failed registration', async () => {
    await expect(waitForCredentials(begin(), { poll: async () => ({ status: 'EXPIRED' }) })).rejects.toThrow(/expired/)
    await expect(waitForCredentials(begin(), { poll: async () => ({ status: 'FAIL', failReason: 'denied' }) })).rejects.toThrow(/denied/)
  })
})
