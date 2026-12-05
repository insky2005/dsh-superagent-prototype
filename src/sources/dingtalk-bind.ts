/** One-time codes that bind a person who privately messages the bot to the Source's allowed list. */
import { randomBytes } from 'node:crypto'

export interface BindState { code: string; expiresAt: number; actor?: { id: string; name?: string }; boundAt?: string }
export type GroupBindTarget = 'receive' | 'observe'
export interface GroupBindState { code: string; expiresAt: number; target: GroupBindTarget;
  group?: { conversationId: string; name?: string }; boundAt?: string }
/** A new 8-digit code, valid for ten minutes; short enough to type in a chat, one use. */
export const newBindState = (): BindState => ({ code: randomBytes(4).toString('hex').toUpperCase(), expiresAt: Date.now() + 10 * 60_000 })
export const newGroupBindState = (target: GroupBindTarget): GroupBindState => ({ ...newBindState(), target })
/** Reads a code from `/bind CODE` or a bare 8-hex-digit message; anything else is ordinary chat. */
export function bindCodeOf(text: string): string | undefined {
  const value = text.trim()
  const explicit = /^\/?bind\s+([A-Za-z0-9-]{4,32})$/i.exec(value)
  if (explicit) return explicit[1]!.toUpperCase()
  return /^[A-Fa-f0-9]{8}$/.test(value) ? value.toUpperCase() : undefined
}
export const bindExpired = (state: Pick<BindState, 'expiresAt'>): boolean => Date.now() > state.expiresAt
