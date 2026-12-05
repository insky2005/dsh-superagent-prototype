/** Normalizes DingTalk robot callbacks and group events into domain Triggers. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'

export const SOURCE = 'dingtalk'
/** A group is one Thread; DingTalk has no topics, so every message of a conversation shares it. */
export const dingtalkThreadId = (conversationId: string, direct: boolean): string =>
  `${direct ? 'direct' : 'group'}:${conversationId}`
/** Constructs the reply address; a group reply needs only the conversation, a direct reply also its recipient. */
export const dingtalkChannel = (conversationId: string, messageId: string, direct: boolean, userId?: string,
  webhook?: { url: string; expiresAt?: number }): ChannelRef => ({
  source: SOURCE, thread: `${SOURCE}:${dingtalkThreadId(conversationId, direct)}`,
  address: { conversationId, messageId, ...direct ? { direct: 'true' } : {}, ...userId ? { userId } : {},
    ...webhook?.url ? { sessionWebhook: webhook.url } : {}, ...webhook?.expiresAt ? { webhookExpires: String(webhook.expiresAt) } : {} },
})
/** Deterministic Trigger ID for a bot callback; the gateway may redeliver a message under a new delivery ID, not a new msgId. */
export const dingtalkTriggerId = (messageId: string): string => key(SOURCE, messageId)
/** The content fingerprint both ingests share, so a message seen through the gateway and the observer is taken once. */
export const dingtalkFingerprint = (values: readonly (string | number | undefined)[]): string =>
  createHash('sha256').update(values.map(value => String(value ?? '')).join('\u0000')).digest('hex')

const ContentSchema = z.union([z.string(), z.record(z.string(), z.unknown())]).optional()
/** A robot callback as DingTalk sends it; fields that a deployment does not return stay optional. */
const EventSchema = z.looseObject({
  msgId: z.string().min(1), conversationId: z.string().min(1),
  conversationType: z.union([z.string(), z.number()]).default('2'),
  senderId: z.string().default(''), senderStaffId: z.string().optional(), senderNick: z.string().optional(), senderCorpId: z.string().optional(),
  chatbotUserId: z.string().optional(), isInAtList: z.boolean().optional(),
  msgtype: z.string().default('text'), text: z.object({ content: z.string().default('') }).optional(),
  content: ContentSchema, createAt: z.union([z.number(), z.string()]).optional(),
  conversationTitle: z.string().optional(),
  sessionWebhook: z.string().optional(), sessionWebhookExpiredTime: z.union([z.number(), z.string()]).optional(),
})
type DingtalkEvent = z.infer<typeof EventSchema>
/** A flattened `dws event consume user_im_message_receive_group` line. */
const ObserverSchema = z.looseObject({
  message_id: z.string().min(1), conversation_id: z.string().min(1),
  sender: z.string().optional(), sender_open_dingtalk_id: z.string().optional(),
  content: z.string().optional(), create_time: z.union([z.number(), z.string()]).optional(),
  event_time: z.union([z.number(), z.string()]).optional(),
  quoted_message: z.looseObject({ message_id: z.string().optional(), content: z.string().optional() }).optional(),
})
export type DingtalkObserverEvent = z.infer<typeof ObserverSchema>

/** Parses a DingTalk timestamp: epoch milliseconds as a number or string, or an ISO/local time the observer sends. */
export function dingtalkTime(value: string | number | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && /^\d+$/.test(value)) return new Date(Number(value)).toISOString()
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}
function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {} }
    catch { return {} }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}
/** Reads a callback's text: `text`, the text parts of `richText`, or a marker for a type with no text. */
export function dingtalkText(event: Pick<DingtalkEvent, 'msgtype' | 'text' | 'content'>): string {
  if (event.msgtype === 'text') return (event.text?.content ?? '').trim()
  const content = objectOf(event.content)
  if (event.msgtype === 'richText') {
    const parts = Array.isArray(content.richText) ? content.richText : []
    return parts.flatMap(part => {
      const item = objectOf(part)
      return typeof item.text === 'string' && item.text.trim() ? [item.text.trim()] : []
    }).join('\n')
  }
  if (event.msgtype === 'picture') return '[image]'
  return (event.text?.content ?? '').trim() || `[${event.msgtype}]`
}
/** One robot callback as a Trigger; the agent's own messages and messages outside a conversation produce none. */
export function dingtalkTrigger(input: unknown): Trigger | undefined {
  const event = EventSchema.parse(input)
  if (event.senderId && event.senderId === event.chatbotUserId) return undefined
  const direct = String(event.conversationType) === '1'
  // A group callback exists because the bot was mentioned; a deployment that omits the flag still means a mention.
  const mentioned = event.isInAtList !== false
  const actor = event.senderStaffId || event.senderId
  const text = dingtalkText(event)
  if (!actor) return undefined
  const at = dingtalkTime(event.createAt)
  const expires = event.sessionWebhookExpiredTime === undefined ? undefined : Number(event.sessionWebhookExpiredTime)
  return {
    id: dingtalkTriggerId(event.msgId), source: SOURCE,
    threads: [{ source: SOURCE, id: dingtalkThreadId(event.conversationId, direct) }],
    actor: { source: SOURCE, id: actor }, human: true,
    ...direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {},
    at, text,
    channel: dingtalkChannel(event.conversationId, event.msgId, direct, event.senderStaffId,
      event.sessionWebhook ? { url: event.sessionWebhook, ...Number.isFinite(expires) ? { expiresAt: expires! } : {} } : undefined),
    meta: { conversationId: event.conversationId, messageId: event.msgId, direct, mentioned, msgtype: event.msgtype, origin: 'bot',
      ...event.conversationTitle ? { title: event.conversationTitle } : {},
      ...event.senderNick ? { senderNick: event.senderNick } : {},
      // A staff sender proves the callback's enterprise; an external guest's corp may differ from the app's.
      ...event.senderCorpId && event.senderStaffId ? { senderCorpId: event.senderCorpId } : {} },
  }
}
/** A group event from `dws event consume`: never addressed to the agent, so at most an inferred candidate. */
export function dingtalkObserverTrigger(input: unknown, botOpenId?: string): Trigger | undefined {
  const event = ObserverSchema.parse(input)
  const actor = event.sender_open_dingtalk_id || event.sender
  if (!actor || (botOpenId && event.sender_open_dingtalk_id === botOpenId)) return undefined
  const text = (event.content ?? '').trim()
  if (!text) return undefined
  const quoted = event.quoted_message?.message_id
  return {
    id: dingtalkTriggerId(event.message_id), source: SOURCE,
    threads: [{ source: SOURCE, id: dingtalkThreadId(event.conversation_id, false) }],
    actor: { source: SOURCE, id: actor }, human: true,
    at: dingtalkTime(event.create_time ?? event.event_time), text,
    channel: dingtalkChannel(event.conversation_id, event.message_id, false),
    meta: { conversationId: event.conversation_id, messageId: event.message_id, direct: false, mentioned: false, origin: 'observer',
      ...event.sender ? { senderName: event.sender } : {}, ...quoted ? { quotedId: quoted } : {} },
  }
}
