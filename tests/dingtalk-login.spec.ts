import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { parseLoginOutput } from '../src/app/dingtalk-login.ts'
import { observerConfigDir } from '../src/sources/dingtalk-observer.ts'

describe('panel dws login', () => {
  it('reads the device-flow code and URL from the CLI output', () => {
    const output = [
      '● Step 1: 请求设备授权码...',
      '  授权码: LKZT-SHDG',
      '  授权链接（已填入授权码）：',
      'https://login.dingtalk.com/oauth2/device/verify.htm?user_code=LKZT-SHDG',
      '● Step 2: 等待用户授权...',
    ].join('\n')
    expect(parseLoginOutput(output)).toEqual({ url: 'https://login.dingtalk.com/oauth2/device/verify.htm?user_code=LKZT-SHDG', code: 'LKZT-SHDG' })
    expect(parseLoginOutput('https://login.dingtalk.com/oauth2/device/verify.htm?user_code=ABCD-1234').code).toBe('ABCD-1234')
    expect(parseLoginOutput('nothing here')).toEqual({})
  })
  it('uses an explicit dws config directory, the environment, or the state directory', () => {
    const state = '/srv/superagent'
    const saved = process.env.DWS_CONFIG_DIR
    delete process.env.DWS_CONFIG_DIR
    try {
      expect(observerConfigDir({ observerConfigDir: '/run/dws' }, state)).toBe('/run/dws')
      expect(observerConfigDir({}, state)).toBe(join(state, 'dws'))
      process.env.DWS_CONFIG_DIR = '/env/dws'
      expect(observerConfigDir({}, state)).toBe('/env/dws')
    } finally {
      if (saved === undefined) delete process.env.DWS_CONFIG_DIR
      else process.env.DWS_CONFIG_DIR = saved
    }
  })
})
