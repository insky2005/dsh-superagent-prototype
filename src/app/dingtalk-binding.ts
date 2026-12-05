/** One-time binding codes shown in the panel; the Source consumes the code from a private message or a group mention. */
import { KV, type Key } from '../kv.ts'
import { newBindState, newGroupBindState, type BindState, type GroupBindTarget } from '../sources/dingtalk-bind.ts'

export interface BindingView { code: string; expiresAt: string }
export interface BindingStatus { status: 'waiting' | 'success' | 'expired'; actor?: { id: string; name?: string } }
export interface GroupBindingView { code: string; expiresAt: string; target: GroupBindTarget }
export interface GroupBindingStatus { status: 'waiting' | 'success' | 'expired'; target?: GroupBindTarget; group?: { conversationId: string; name?: string } }
type StateStore = { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V | undefined): void }
/** Creates a code valid for ten minutes; a new one replaces any pending or completed binding. */
export function startDingtalkBinding(store: StateStore): BindingView {
  const state = newBindState()
  store.set(KV.dingtalk.bind, state)
  return { code: state.code, expiresAt: new Date(state.expiresAt).toISOString() }
}
/** Reports whether someone has sent the pending code in a private message. */
export function dingtalkBindingStatus(store: StateStore): BindingStatus {
  const state = store.get(KV.dingtalk.bind)
  if (!state) return { status: 'expired' }
  if (state.actor) return { status: 'success', actor: state.actor }
  if (Date.now() > state.expiresAt) return { status: 'expired' }
  return { status: 'waiting' }
}
/** Creates a group code for receiving or observing; an allowed person sends it while mentioning the bot in the group. */
export function startGroupBinding(store: StateStore, target: GroupBindTarget): GroupBindingView {
  const state = newGroupBindState(target)
  store.set(KV.dingtalk.groupBind, state)
  return { code: state.code, expiresAt: new Date(state.expiresAt).toISOString(), target }
}
/** Reports whether a group has been added and which one it was. */
export function groupBindingStatus(store: StateStore): GroupBindingStatus {
  const state = store.get(KV.dingtalk.groupBind)
  if (!state) return { status: 'expired' }
  if (state.group) return { status: 'success', target: state.target, group: state.group }
  if (Date.now() > state.expiresAt) return { status: 'expired', target: state.target }
  return { status: 'waiting', target: state.target }
}
