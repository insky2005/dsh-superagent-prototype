/** Numbered group topics: `#1` creates a Thread on the first mention and carries later messages to it. */
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { SourceContext } from './host.ts'

// A topic is the message's leading token: `#1 ...`, `@bot #1 ...`, or a mention line followed by `#1 ...`.
// Once the bot's display name is known, only that exact mention is accepted; before that, a single-token mention or
// a same-line `@... #1` is the fallback, so `@DSH SuperAgent #1` works even before the name is learned.
const NUMBER = '(\\d{1,6})(?=$|\\s|[，。！？,.!?])'
const BARE = new RegExp(`^\\s*#${NUMBER}`)
const SINGLE = new RegExp(`^\\s*@[^\\s#]+\\s+#${NUMBER}`)
const LINE = new RegExp(`^\\s*@[^\\n#]+\\n\\s*#${NUMBER}`)
const LOOSE = new RegExp(`^\\s*@[^\\n#]*?\\s+#${NUMBER}`)
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export interface Topic { conversationId: string; number: string; title: string; createdBy: string; createdAt: string }
export type TopicMap = Record<string, Topic>
/** Stable map key; numbers are normalized so `#01` and `#1` are the same topic. */
export const topicMapKey = (conversationId: string, number: string): string => `${conversationId}|${number}`
/** Reads the leading `#N`; the optional mention must be the bot's exact display name once it is known. */
export function parseTopic(text: string, botName?: string): string | undefined {
  const clean = text.trim()
  const read = (match: RegExpExecArray | null): string | undefined => {
    if (!match) return undefined
    const value = Number(match[1])
    return Number.isInteger(value) && value > 0 ? String(value) : undefined
  }
  const bare = read(BARE.exec(clean))
  if (bare) return bare
  if (botName?.trim()) return read(new RegExp(`^\\s*@${escape(botName.trim())}\\s+#${NUMBER}`).exec(clean))
  return read(SINGLE.exec(clean)) ?? read(LINE.exec(clean)) ?? read(LOOSE.exec(clean))
}
/** The topic's display title: the message after its `#N`, capped for the Thread list. */
export function topicTitle(text: string, number: string): string {
  // Drop everything through the number: an @mention may contain spaces, so a leading `@\S+` strip is not enough.
  const match = new RegExp(`#${number}(?=$|\\s|[，。！？,.!?])`).exec(text)
  const after = match ? text.slice(match.index + match[0].length) : text
  return (after.trim() || `话题 #${number}`).replace(/\s+/g, ' ').slice(0, 60)
}
/** Any /topic command is consumed; unsupported subcommands get the short usage instead of becoming Triggers. */
export const isTopicCommand = (text: string): boolean => /^(?:\s*@[^\n]*?\s+)?\/topics?\b/i.test(text.trim())
/** Thread id of a numbered topic in a conversation; the conversation Thread remains separate. */
export const topicThreadId = (conversationId: string, number: string): string => `group:${conversationId}:topic:${number}`
/** Moves a Trigger from its group Thread to the topic Thread, keeping its message and reply address. */
export function withTopic(trigger: Trigger, number: string): Trigger {
  const conversationId = String(trigger.meta.conversationId ?? '')
  const thread = topicThreadId(conversationId, number)
  return { ...trigger, threads: [{ source: trigger.source, id: thread }],
    channel: trigger.channel ? { ...trigger.channel, thread: `${trigger.source}:${thread}` } as ChannelRef : undefined,
    meta: { ...trigger.meta, topic: number } }
}
/** Topics of one group, numeric order. */
export const topicsOf = (topics: TopicMap, conversationId: string): Topic[] => Object.values(topics)
  .filter(topic => topic.conversationId === conversationId)
  .sort((left, right) => Number(left.number) - Number(right.number))
/** The reply a /topic command gives; it lists at most 20 topics and names the two ways to use them. */
export function topicListText(topics: TopicMap, conversationId: string): string {
  const listed = topicsOf(topics, conversationId).slice(0, 20)
  if (!listed.length) return '本群还没有话题。发送「@机器人 #1 需求」创建第一个。'
  return [`本群话题（${listed.length}）：`, ...listed.map(topic => `#${topic.number} ${topic.title}`),
    '继续某个话题：发送「#编号 你的消息」；新建：发送「@机器人 #编号 需求」。'].join('\n')
}
/** Replies to /topic without creating a Trigger; a disabled feature or a direct message says where topics live. */
export function replyTopicCommand(ctx: SourceContext, trigger: Trigger, topics: TopicMap, enabled: boolean): void {
  if (!trigger.channel) return
  const command = trigger.text.trim().replace(/^@[^\n]*?(?=\/topic\b)/i, '')
  const list = /^\/topics?(\s+list)?\s*$/i.test(command)
  const text = !enabled ? '话题编号未开启。请在来源设置里打开“话题编号”后，在群里发送「@机器人 #1 需求」。'
    : trigger.meta.direct === true ? '话题按群维护，请在群里发送 /topic。'
      : !list ? '用法：/topic 查看本群话题列表。'
        : topicListText(topics, String(trigger.meta.conversationId ?? ''))
  ctx.notify({ id: key('dingtalk', `topic:${trigger.id}`), channel: trigger.channel, text, kind: 'notice' })
}
/** The Thread title of a numbered topic. */
export const topicLabel = (groupName: string, number: string, title: string): string => `群聊 · ${groupName} · #${number} ${title}`
/** A short strict-mode hint, sent at most once per group per ten minutes. */
export const STRICT_HINT = '严格话题模式：请发送「@机器人 #编号 需求」；发送 /topic 查看已有话题。'
export function strictHintDue(ctx: SourceContext, trigger: Trigger, now = Date.now()): boolean {
  const conversationId = String(trigger.meta.conversationId ?? '')
  const hints = { ...ctx.state.get(KV.dingtalk.strictHint) }
  const last = hints[conversationId]
  if (last !== undefined && now - last < 10 * 60_000) return false
  hints[conversationId] = now
  ctx.state.set(KV.dingtalk.strictHint, hints)
  return true
}
