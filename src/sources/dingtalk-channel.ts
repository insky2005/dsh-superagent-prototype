/** DingTalk outbound Channel: replies through the conversation's sessionWebhook, then the robot send APIs. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OutboundMessage } from '../core/index.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { DingtalkError, dingtalkApp, dingtalkCall, sendWebhook } from './dingtalk-api.ts'
import { dingtalkTriggerId } from './dingtalk-trigger.ts'

const exec = promisify(execFile)
/** Sends a quoted bot reply through the dws atomic command, whose payload and topic guard are known to work. */
async function quoteWithCli(app: { clientId: string; clientSecret: string }, address: Record<string, string>, text: string): Promise<boolean> {
  const conversationId = address.conversationId ?? ''
  if (!conversationId || !address.messageId || !address.senderOpenId) return false
  const program = address.dwsCli || 'dws'
  const args = ['chat', 'message', 'send-by-bot', '--robot-code', app.clientId, '--conversation-id', conversationId,
    '--reply', address.messageId, '--ref-sender', address.senderOpenId, '--text', text, '--format', 'json']
  try {
    await exec(program, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, DWS_CLIENT_ID: app.clientId, DWS_CLIENT_SECRET: app.clientSecret,
        ...address.dwsConfigDir ? { DWS_CONFIG_DIR: address.dwsConfigDir } : {} } })
    console.error(`[dingtalk-channel] quoted reply sent by ${program} for ${address.messageId}`)
    return true
  } catch (error) {
    console.error(`[dingtalk-channel] quoted reply failed by ${program} for ${address.messageId}: ${String(error)}`)
    return false
  }
}

/** A permanent rejection: the conversation or recipient no longer exists, or the bot may not post there. */
const gone = (error: unknown): boolean => error instanceof DingtalkError && (error.status === 404 || error.status === 410
  || (error.code !== undefined && /not\.?exist|invalid\.(?:openConversationId|userId|staffId)|bot\.not|forbidden/i.test(error.code))
  || /not a member|not exist|forbidden/i.test(error.message))
/** The last replies this process sent, so the observer can recognize the bot's own message and learn its openId. */
const recent: { conversationId: string; text: string; at: number }[] = []
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()
const noteSent = (conversationId: string, text: string): void => {
  const now = Date.now()
  recent.push({ conversationId, text: normalize(text), at: now })
  while (recent.length > 50) recent.shift()
  for (let index = recent.length - 1; index >= 0; index -= 1) if (now - recent[index]!.at > 5_000) recent.splice(index, 1)
}
/** Consumes a just-sent reply if this incoming text is that message; a five-second window keeps an echo from a person unlikely. */
export function consumeRecentSent(conversationId: string, text: string): boolean {
  const wanted = normalize(text)
  const now = Date.now()
  const index = recent.findIndex(item => item.conversationId === conversationId && item.text === wanted && now - item.at <= 5_000)
  if (index < 0) return false
  recent.splice(index, 1)
  return true
}
/** The notification summary DingTalk shows in the conversation list. */
function titleOf(text: string): string {
  const line = text.split('\n').map(item => item.trim()).find(Boolean) ?? 'DingTalk'
  const title = line.replace(/^(?:#{1,6}|>|[-+])\s+/, '').replace(/^(\*\*|__|~~|`)(.+)\1$/, '$2').trim()
  return (title || 'DingTalk').slice(0, 32)
}
/**
 * Replies in the conversation the request came from: the sessionWebhook while it is fresh, otherwise a robot message.
 * A webhook failure is not retried through the same URL; the OpenAPI send is the fallback.
 */
export async function sendDingtalk(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const address = message.channel.address
  const conversationId = address.conversationId ?? ''
  const direct = address.direct === 'true'
  const text = checkedImText(message.text)
  const title = titleOf(text)
  const expires = Number(address.webhookExpires)
  // A bot quote reply needs the source openMessageId and its sender's openDingTalkId; Markdown and groups only.
  const quote = !direct && !!address.messageId && !!address.senderOpenId
  if (!quote && address.sessionWebhook && (!Number.isFinite(expires) || expires > Date.now() + 30_000)) {
    try {
      await sendWebhook(address.sessionWebhook, { msgtype: 'markdown', markdown: { title, text } })
      noteSent(conversationId, text)
      return 'sent'
    } catch { /* The webhook is a capability URL that may have expired; the robot send below is the durable path. */ }
  }
  const app = dingtalkApp()
  const body = { robotCode: app.clientId, msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text }) }
  const send = async (): Promise<void> => {
    if (direct) {
      const userId = address.userId ?? ''
      if (!userId) throw new DingtalkError('Missing DingTalk direct-message recipient')
      await dingtalkCall('POST', '/v1.0/robot/oToMessages/batchSend', { ...body, userIds: [userId] })
    } else {
      if (!conversationId) throw new DingtalkError('Missing DingTalk conversation')
      await dingtalkCall('POST', '/v1.0/robot/groupMessages/send', { ...body, openConversationId: conversationId })
    }
  }
  if (quote) {
    // The CLI performs the topic guard and builds the DX payload that the direct API silently drops the quote from.
    if (await quoteWithCli(app, address, text)) {
      noteSent(conversationId, text)
      return 'sent'
    }
  }
  try { await send() } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
  noteSent(conversationId, text)
  return 'sent'
}
/** DingTalk has no message-level web URL, so the panel shows the label and the Ticket's own Trigger. */
export const dingtalkLink = (address: Record<string, string>, _links: ChannelLinks): ChannelLink => ({
  url: '', label: { zh: '钉钉消息', en: 'DingTalk message' },
  ...address.messageId ? { triggerId: dingtalkTriggerId(address.messageId) } : {},
})
