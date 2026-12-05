import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountHealth, readDwsProfile } from '../src/sources/dingtalk-account.ts'

describe('DingTalk account health', () => {
  it('reports a pending enterprise until both sides are known', () => {
    expect(accountHealth(undefined, undefined).detail).toContain('待确认')
    expect(accountHealth({ corpId: 'a', corpName: 'A' }, undefined).state).toBe('ready')
    expect(accountHealth(undefined, { id: 'a' }).state).toBe('ready')
  })
  it('matches the app and dws enterprises by corp id and flags a mismatch', () => {
    expect(accountHealth({ corpId: 'a', corpName: 'A' }, { id: 'a' })).toEqual({ state: 'ready', detail: 'dws / app 企业：A' })
    const mismatch = accountHealth({ corpId: 'a', corpName: 'A' }, { id: 'b' })
    expect(mismatch.state).toBe('error')
    expect(mismatch.detail).toContain('企业错位')
  })
  it('shows token validity, automatic renewal and an invalid refresh token', () => {
    const dws = { corpId: 'a', corpName: 'A' }
    const app = { id: 'a' }
    const valid = accountHealth(dws, app, { tokenValid: true, refreshValid: true, refreshExpiresAt: '2099-01-01T00:00:00.000Z' })
    expect(valid.state).toBe('ready')
    expect(valid.detail).toContain('登录有效')
    expect(accountHealth(dws, app, { tokenValid: false, refreshValid: true }).detail).toContain('自动续期')
    const expired = accountHealth(dws, app, { tokenValid: false, refreshValid: false })
    expect(expired.state).toBe('error')
    expect(expired.detail).toContain('重新登录')
    expect(accountHealth(dws, app, { tokenValid: true, refreshValid: true,
      refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() }).detail).toContain('请重新登录')
  })
  it('reads the current dws profile without the CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dws-'))
    writeFileSync(join(dir, 'profiles.json'), JSON.stringify({ currentProfile: 'a:u1',
      profiles: [{ corpId: 'a', corpName: 'A', userId: 'u1', userName: 'U' }, { corpId: 'b', corpName: 'B', userId: 'u2' }] }))
    expect(readDwsProfile(dir)).toEqual({ corpId: 'a', corpName: 'A', userId: 'u1', userName: 'U' })
    expect(readDwsProfile(dir, 'b:u2')?.corpName).toBe('B')
    expect(readDwsProfile('/does/not/exist')).toBeUndefined()
  })
})
