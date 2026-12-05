import { describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { bindCodeOf, newBindState } from '../src/sources/dingtalk-bind.ts'
import { dingtalkBindingStatus, groupBindingStatus, startDingtalkBinding, startGroupBinding } from '../src/app/dingtalk-binding.ts'

function memory() {
  const map = new Map<string, unknown>()
  return { map, store: { get: (key: string) => map.get(key), set: (key: string, value: unknown) => {
    if (value === undefined) map.delete(key); else map.set(key, value)
  } } as never }
}

describe('DingTalk user binding', () => {
  it('reads /bind CODE or a bare eight-digit code, and nothing else', () => {
    expect(bindCodeOf('/bind ABCD1234')).toBe('ABCD1234')
    expect(bindCodeOf('abcd1234')).toBe('ABCD1234')
    expect(bindCodeOf('你好')).toBeUndefined()
    expect(bindCodeOf('1234')).toBeUndefined()
  })
  it('starts a code, reports it waiting, then reports the bound sender', () => {
    const { map, store } = memory()
    const view = startDingtalkBinding(store)
    expect(view.code).toMatch(/^[A-F0-9]{8}$/)
    expect(dingtalkBindingStatus(store)).toEqual({ status: 'waiting' })
    const state = map.get(KV.dingtalk.bind) as ReturnType<typeof newBindState>
    map.set(KV.dingtalk.bind, { ...state, actor: { id: 'manager2402', name: '刘洪青' } })
    expect(dingtalkBindingStatus(store)).toEqual({ status: 'success', actor: { id: 'manager2402', name: '刘洪青' } })
  })
  it('starts a group code for receiving or observing and reports the bound group', () => {
    const { map, store } = memory()
    const view = startGroupBinding(store, 'observe')
    expect(view).toMatchObject({ target: 'observe' })
    expect(groupBindingStatus(store)).toEqual({ status: 'waiting', target: 'observe' })
    const state = map.get(KV.dingtalk.groupBind) as ReturnType<typeof startGroupBinding> & { code: string; expiresAt: number }
    map.set(KV.dingtalk.groupBind, { ...state, group: { conversationId: 'cid_team', name: 'Team' } })
    expect(groupBindingStatus(store)).toEqual({ status: 'success', target: 'observe', group: { conversationId: 'cid_team', name: 'Team' } })
  })
  it('expires a code that was never used', () => {
    const { map, store } = memory()
    startDingtalkBinding(store)
    const state = map.get(KV.dingtalk.bind) as ReturnType<typeof newBindState>
    map.set(KV.dingtalk.bind, { ...state, expiresAt: Date.now() - 1 })
    expect(dingtalkBindingStatus(store)).toEqual({ status: 'expired' })
  })
})
