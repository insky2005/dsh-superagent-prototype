/** DingTalk Source kind: robot messages through Stream, optional group observation through `dws event consume`. */
import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { credentialsPath, configureDingtalk, loadDingtalkApp, type DingtalkApp } from './dingtalk-api.ts'
import { dingtalkLink, sendDingtalk } from './dingtalk-channel.ts'
import { observerConfigDir, runObserver } from './dingtalk-observer.ts'
import { accountHealth, readDwsAuth, readDwsProfile } from './dingtalk-account.ts'
import { startDingtalkStream } from './dingtalk-stream.ts'
import { bindCodeOf } from './dingtalk-bind.ts'
import { dingtalkFingerprint, dingtalkTrigger, dingtalkTriggerId, SOURCE } from './dingtalk-trigger.ts'
import { isTopicCommand, parseTopic, replyTopicCommand, STRICT_HINT, strictHintDue, topicLabel, topicMapKey, topicThreadId, topicTitle, withTopic, type Topic } from './dingtalk-topic.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, Localized, SourceKind } from './kind.ts'

export { SOURCE, dingtalkChannel, dingtalkThreadId, dingtalkTriggerId } from './dingtalk-trigger.ts'
const Conversation = /^cid[A-Za-z0-9+/=_.-]+$/
const ChatSchema = z.object({ conversationId: z.string().regex(Conversation), name: z.string().trim().max(60).optional() }).strict()
/** Configuration: where the app credentials are, which groups the bot serves, and whether to observe unmentioned group messages. */
export const DingtalkConfigSchema = z.object({
  /** Absolute path of a 600 file holding `clientId` and `clientSecret`; empty means `$DSH_HOME/.dingtalk.json`. */
  credentials: z.string().trim().default(''),
  /** Groups listed for display and admission rows; empty receives every group the bot is in, mentions only. */
  chats: z.array(ChatSchema).default([]),
  otherChats: z.enum(['none', 'mentions']).default('mentions'),
  directMessages: z.boolean().default(true),
  /** Observe unmentioned group messages through `dws event consume`, as the logged-in person. */
  observe: z.boolean().default(false),
  /** Numbered topics: an @mention with `#N` creates one; later messages with the same number share its Thread. */
  topics: z.boolean().default(false),
  /** Groups only: drop every message that does not resolve to a topic Thread; unnumbered messages are ignored. */
  strictTopics: z.boolean().default(false),
  /** Groups the observer covers; empty follows `chats`, then every group the logged-in account is in. */
  observeGroups: z.array(ChatSchema).default([]),
  /** The bot's own `openDingTalkId`, so the observer ignores replies the bot posted. */
  botOpenId: z.string().trim().default(''),
  observerCli: z.string().trim().default('dws'),
  observerProfile: z.string().trim().default(''),
  /** dws config directory; empty uses $DWS_CONFIG_DIR or `<stateDir>/dws`, shared with the panel login. */
  observerConfigDir: z.string().trim().default(''),
  /** Messages per page when an assessment reads the stored Thread. */
  readPageSize: z.number().int().min(1).max(50).default(20),
}).strict()
export type DingtalkConfig = z.infer<typeof DingtalkConfigSchema>
const configOf = (stored: Record<string, unknown>): DingtalkConfig => {
  const parsed = DingtalkConfigSchema.safeParse(stored)
  return parsed.success ? parsed.data : DingtalkConfigSchema.parse({})
}
/** The admission row of a Trigger: its conversation, `other` for an unlisted group, or `direct`. */
function rowOf(meta: Record<string, unknown>, config: DingtalkConfig): { row: string; listened: boolean; observed: boolean; reason?: string } {
  if (meta.direct === true) return config.directMessages
    ? { row: 'direct', listened: true, observed: false } : { row: 'direct', listened: false, observed: false, reason: 'direct_messages_not_allowed' }
  const conversationId = String(meta.conversationId ?? '')
  const observed = config.observe && meta.origin === 'observer'
  const listed = config.chats.find(chat => chat.conversationId === conversationId)
  if (listed) return { row: conversationId, listened: true, observed }
  if (config.otherChats === 'mentions') return { row: 'other', listened: true, observed }
  return { row: 'other', listened: false, observed: false, reason: 'chat_not_allowed' }
}
export const dingtalkKind: SourceKind<DingtalkConfig> = {
  kind: SOURCE,
  title: { zh: '钉钉', en: 'DingTalk' },
  description: { zh: '接收机器人所在的群里 @ 机器人的消息和私聊，在原会话回话；打开群观察后，未 @ 的群消息也会收到，由策略的接收表决定是否成为候选。',
    en: 'Receives messages that mention the bot in its groups and its direct messages, and replies there; with group observation on, unmentioned group messages are received too, and the Policy table decides whether they become candidates.' },
  schema: DingtalkConfigSchema,
  fields: [
    { key: 'credentials', type: 'text', advanced: true, label: { zh: '应用凭据文件', en: 'App credentials file' },
      hint: { zh: '通常留空：扫码或手动填写会自动写到 $DSH_HOME/.dingtalk.json。只有要把凭据放在别处时才填绝对路径；文件权限应为 600，不要把密钥发到聊天里。',
        en: 'Usually empty: scanning or entering credentials writes $DSH_HOME/.dingtalk.json. Set an absolute path only to keep the file elsewhere; keep it 600 and never paste the secret into a chat.' } },
    { key: 'chats', type: 'rows', label: { zh: '接收的群', en: 'Groups' },
      hint: { zh: '留空则接收机器人所在的所有群（只收 @ 机器人的消息）。列出群后，未列出的群由下面的“其他群”决定。',
        en: 'Empty receives every group the bot is in, mentions only. Once groups are listed, the other groups follow the setting below.' },
      columns: [
        { key: 'conversationId', type: 'text', label: { zh: '群 openConversationId', en: 'Group openConversationId' }, pattern: 'cid[A-Za-z0-9+/=_.-]+', choose: { zh: '选择机器人已收到的群', en: 'Choose a group the bot has seen' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
      ] },
    { key: 'otherChats', type: 'select', label: { zh: '其他群', en: 'Other groups' },
      options: [{ value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'none', label: { zh: '不接收', en: 'Not received' } }],
      hint: { zh: '机器人已加入、但没列在上面的群。群消息只有 @ 机器人时才会推送，所以这里不能选“全部消息”。',
        en: 'Groups the bot joined that are not listed above. DingTalk only pushes group messages that mention the bot, so there is no "all messages" choice here.' } },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
    { key: 'topics', type: 'switch', label: { zh: '话题编号', en: 'Numbered topics' },
      hint: { zh: '开启后，群里 @机器人 发送「#1 需求」会创建话题；后续带 #1 的消息归到同一 Thread；发送 /topic 查看列表。未带编号的消息仍在群 Thread。',
        en: 'When on, an @mention with “#1 request” creates a topic; later messages carrying #1 share its Thread; send /topic to list them. Unnumbered messages stay on the group Thread.' } },
    { key: 'strictTopics', type: 'switch', label: { zh: '严格话题模式', en: 'Strict topic mode' },
      hint: { zh: '仅对群消息生效，且需要打开“话题编号”。只处理能归入话题的 #N 消息；未编号的群消息、以及带编号但话题不存在的消息直接忽略。私聊、/topic、绑定命令不受影响。',
        en: 'Applies to groups only and needs Numbered topics. Only #N messages that resolve to a topic Thread are processed; unnumbered messages and numbered messages without a topic are ignored. Direct messages, /topic and binding commands are unaffected.' } },
    { key: 'observe', type: 'switch', label: { zh: '观察群消息（未 @ 也收）', en: 'Observe group messages (also unmentioned)' },
      hint: { zh: '用本机登录的钉钉账号（dws）旁路监听群消息，补上机器人收不到的未 @ 消息。需要先 dws auth login，且账号与群同组织；这是个人身份，默认关闭。',
        en: 'Uses the locally logged-in DingTalk account (dws) to observe group messages the bot cannot receive. Run dws auth login first; the account must be in the same organization as the groups. This is a personal identity, off by default.' } },
    { key: 'observeGroups', type: 'rows', label: { zh: '观察的群', en: 'Observed groups' },
      hint: { zh: '留空则跟随上面的“接收的群”；两者都空时观察账号所在的所有群。只观察列出的群更安全。',
        en: 'Empty follows the groups above; when both are empty, every group the account is in is observed. Listing groups is safer.' },
      columns: [
        { key: 'conversationId', type: 'text', label: { zh: '群 openConversationId', en: 'Group openConversationId' }, pattern: 'cid[A-Za-z0-9+/=_.-]+', choose: { zh: '选择机器人已收到的群', en: 'Choose a group the bot has seen' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
      ] },
    { key: 'botOpenId', type: 'text', advanced: true, label: { zh: '机器人的 openDingTalkId', en: "Bot's openDingTalkId" },
      hint: { zh: '可选。填上后，观察通道会丢掉机器人自己发的消息，避免自激；留空时会从刚发出的回复自动学习。',
        en: 'Optional. When set, the observer drops the bot\'s own messages and cannot wake itself; empty relies on the admission table alone.' } },
    { key: 'observerCli', type: 'text', advanced: true, label: { zh: 'dws 命令', en: 'dws command' }, hint: { zh: '命令名或绝对路径，默认 dws。', en: 'A command name or absolute path; dws by default.' } },
    { key: 'observerProfile', type: 'text', advanced: true, label: { zh: 'dws profile', en: 'dws profile' }, hint: { zh: '多组织时指定观察账号所在的 profile，留空用默认。', en: 'The profile of the observing account for a multi-organization setup; empty uses the default.' } },
    { key: 'observerConfigDir', type: 'text', advanced: true, label: { zh: 'dws 配置目录', en: 'dws config directory' },
      hint: { zh: '面板里的 dws 登录和观察进程共用这个目录；留空用 $DWS_CONFIG_DIR，否则用 <stateDir>/dws。', en: 'The panel login and the observer share this directory; empty uses $DWS_CONFIG_DIR, otherwise <stateDir>/dws.' } },
    { key: 'readPageSize', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '每页消息数', en: 'Messages per page' }, hint: { zh: '评估读取 Thread 上下文时每页的条数。', en: 'Messages per page when an assessment reads the Thread.' } },
  ],
  // Labels learned from group callbacks feed the group pickers; no network read is needed.
  refreshLabels: async host => sourceContext(host, dingtalkKind).state.get(KV.sources.labels(SOURCE)) ?? {},
  health: ['dingtalk', 'observer', 'account'],
  scope({ meta }, config) {
    const row = rowOf(meta, config)
    return row.listened ? { listened: true, observed: row.observed, row: row.row } : { listened: false, reason: row.reason ?? 'chat_not_allowed' }
  },
  channel: {
    allowed: (address, config) => rowOf({ conversationId: address.conversationId ?? '', direct: address.direct === 'true' }, config).listened,
    send: sendDingtalk, link: dingtalkLink,
  },
  // DingTalk keeps no readable history, so assessments read this Source's stored Triggers.
  threadContext: {
    messageId: trigger => trigger.id,
    // Only the registry's stored-history path is used; this read names why the remote one cannot serve.
    read: async () => { throw new Error('DingTalk keeps no readable message history; read the stored Thread instead') },
    async local(trigger, part, cursor, config, history) {
      const thread = trigger.threads[0]
      if (!thread) return { messages: [], body: { messages: [] }, status: 'no_thread' }
      const name = threadKey(thread)
      const view = (item: { id: string; actor: { id: string }; at: string; text: string; human: boolean }): ContextMessage => ({
        id: item.id, from: item.actor.id, at: item.at, text: item.text, ...item.human ? {} : { bot: true } })
      const place = (value: string): { at: string; id: string } | undefined => {
        const index = value.lastIndexOf('|')
        return index > 0 ? { at: value.slice(0, index), id: value.slice(index + 1) } : undefined
      }
      const first = history.first(name)
      if (part === 'root') {
        return first ? { messages: [view(first)], body: { messages: [view(first)] }, status: 'available' }
          : { messages: [], body: { messages: [] }, status: 'empty' }
      }
      const through = { at: trigger.at, id: trigger.id }
      if (part === 'parent') {
        const quoted = trigger.meta.quotedId
        if (typeof quoted !== 'string') return { messages: [], body: { messages: [] }, status: 'no_parent' }
        const target = dingtalkTriggerId(quoted)
        const parent = history.read(name, 50, through, true).find(item => item.id === target)
        return parent ? { messages: [view(parent)], body: { messages: [view(parent)] }, status: 'available' }
          : { messages: [], body: { messages: [] }, status: 'no_parent' }
      }
      const before = cursor ? place(cursor) : undefined
      const rows = history.read(name, Math.max(1, config.readPageSize), before ?? through, before === undefined)
      const messages = rows.map(view)
      const oldest = rows[0]
      return { messages, ...rows.length >= config.readPageSize && oldest ? { next: `${oldest.at}|${oldest.id}` } : {},
        body: { messages }, status: 'available' }
    },
  },
  find: query => {
    const ids = [...new Set(query.match(/cid[A-Za-z0-9+/=_.-]+/g) ?? [])]
    return { threads: ids.flatMap(id => [`${SOURCE}:group:${id}`, `${SOURCE}:direct:${id}`]), terms: [] }
  },
  policy: {
    unnamed: { person: { zh: '钉钉用户', en: 'DingTalk user' }, bot: { zh: '钉钉机器人', en: 'DingTalk bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict())
        .refine(list => new Set(list.map(entry => entry.id)).size === list.length, 'Duplicate user ids').default([]),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: 'userId（senderStaffId）', en: 'userId (senderStaffId)' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的人 @ 机器人或私聊机器人，是明确的请求；观察到的群消息没有点名，最多成为推断的候选。',
      en: 'Someone on the list who mentions the bot or messages it directly makes an explicit request; an observed group message names nobody and can only become an inferred candidate.' },
    rows: stored => {
      const config = configOf(stored)
      const note = (all: boolean): Localized => all ? { zh: '全部消息', en: 'All messages' } : { zh: '仅 @', en: '@ only' }
      const group = (id: string, label: Localized | string) => ({ id, label, note: note(config.observe),
        cells: { listedUnaddressed: config.observe, unlistedAddressed: true, unlistedUnaddressed: config.observe } })
      return [
        ...config.chats.map(chat => group(chat.conversationId, chat.name || chat.conversationId)),
        { id: 'other', label: { zh: '其他群', en: 'Other groups' },
          note: config.chats.length === 0 ? ({ zh: '机器人所在的群，仅 @', en: 'Groups the bot is in, @ only' } as Localized)
            : note(config.observe && config.otherChats === 'mentions'),
          cells: { listedUnaddressed: config.observe, unlistedAddressed: config.otherChats === 'mentions',
            unlistedUnaddressed: config.observe && config.otherChats === 'mentions' } },
        { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false } },
      ]
    },
  },
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_DINGTALK_CONVERSATION', description: { zh: '接下工单的钉钉会话 openConversationId；工单不是从钉钉来的时为空',
      en: 'openConversationId of the DingTalk conversation that started the ticket; empty when the ticket did not start on DingTalk' } }],
    values: ({ trigger }) => ({ DSH_SUPERAGENT_DINGTALK_CONVERSATION: trigger?.source === SOURCE ? String(trigger.meta.conversationId ?? '') : '' }),
  },
}
/** Handles a private message carrying the panel's one-time code; returns true when it consumed the message. */
async function bind(ctx: SourceContext, trigger: Trigger): Promise<boolean> {
  if (trigger.meta.direct !== true) return false
  const code = bindCodeOf(trigger.text)
  if (!code) return false
  const reply = (text: string): void => {
    if (!trigger.channel) return
    ctx.notify({ id: key('dingtalk', `bind:${trigger.id}`), channel: trigger.channel, text, kind: 'notice' })
  }
  const state = ctx.state.get(KV.dingtalk.bind)
  if (state?.actor) { reply(`已绑定 ${state.actor.name ?? state.actor.id}。`); return true }
  if (!state || Date.now() > state.expiresAt || code !== state.code) {
    reply('绑定码无效或已过期，请在 dsh-superagent 面板重新生成。'); return true
  }
  if (!ctx.grant) { reply('当前版本不支持绑定，请在策略里手动添加。'); return true }
  const name = typeof trigger.meta.senderNick === 'string' ? trigger.meta.senderNick : undefined
  try { await ctx.grant({ id: trigger.actor.id, ...name ? { name } : {} }) } catch (error) {
    reply(`绑定失败：${error instanceof Error ? error.message : String(error)}`); return true
  }
  ctx.state.set(KV.dingtalk.bind, { ...state, actor: { id: trigger.actor.id, ...name ? { name } : {} }, boundAt: new Date().toISOString() })
  reply(`已绑定 ${name ?? trigger.actor.id}。把 Eval 模式设为“自动接单”后即可创建工单。`)
  return true
}
/** Gives every known group Thread the same `群聊 · 名称` title, including Threads stored before a name was known. */
/** Creates the topic an @mention carries; later messages can only join one that exists. */
function ensureTopic(ctx: SourceContext, trigger: Trigger, number: string): Topic {
  const conversationId = String(trigger.meta.conversationId ?? '')
  const key = topicMapKey(conversationId, number)
  const topics = { ...ctx.state.get(KV.dingtalk.topics) }
  if (!topics[key]) {
    topics[key] = { conversationId, number, title: topicTitle(trigger.text, number), createdBy: trigger.actor.id, createdAt: trigger.at }
    ctx.state.set(KV.dingtalk.topics, topics)
  }
  return topics[key]
}
/** Restores the title of every topic Thread, including one stored before its group name was known. */
function describeTopics(ctx: SourceContext, config: DingtalkConfig): void {
  const topics = ctx.state.get(KV.dingtalk.topics) ?? {}
  const labels = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
  for (const topic of Object.values(topics)) {
    const name = config.chats.find(chat => chat.conversationId === topic.conversationId)?.name
      ?? labels[topic.conversationId] ?? topic.conversationId
    const label = topicLabel(name, topic.number, topic.title)
    ctx.threads.describe(threadKey({ source: SOURCE, id: topicThreadId(topic.conversationId, topic.number) }),
      { label, facts: { chat: { value: label }, conversation: { value: topic.conversationId }, topic: { value: `#${topic.number} ${topic.title}` } } })
  }
}
function describeGroups(ctx: SourceContext, config: DingtalkConfig): void {
  const known = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
  const groups = new Map<string, string | undefined>()
  for (const chat of config.chats) groups.set(chat.conversationId, chat.name ?? known[chat.conversationId])
  for (const [conversationId, name] of Object.entries(known)) if (!groups.has(conversationId)) groups.set(conversationId, name)
  for (const [conversationId, name] of groups) {
    const label = `群聊 · ${name || conversationId}`
    ctx.threads.describe(threadKey({ source: SOURCE, id: `group:${conversationId}` }), { label,
      facts: { chat: { value: label }, conversation: { value: conversationId } } })
  }
}
/** Handles a group mention carrying the panel's one-time group code; returns true when it consumed the message. */
async function bindGroup(ctx: SourceContext, trigger: Trigger): Promise<boolean> {
  if (trigger.meta.direct === true) return false
  const code = bindCodeOf(trigger.text)
  if (!code) return false
  const reply = (text: string): void => {
    if (!trigger.channel) return
    ctx.notify({ id: key('dingtalk', `group-bind:${trigger.id}`), channel: trigger.channel, text, kind: 'notice' })
  }
  const state = ctx.state.get(KV.dingtalk.groupBind)
  const target = state?.target === 'observe' ? '观察' : '接收'
  if (state?.group) { reply(`本群已加入${target}的群。`); return true }
  if (!state || Date.now() > state.expiresAt || code !== state.code) {
    reply('群绑定码无效或已过期，请在 dsh-superagent 面板重新生成。'); return true
  }
  if (!ctx.bindGroup) { reply('当前版本不支持群绑定，请在来源设置里手动填写群 ID。'); return true }
  const conversationId = String(trigger.meta.conversationId ?? '')
  const name = typeof trigger.meta.title === 'string' ? trigger.meta.title : undefined
  try {
    await ctx.bindGroup({ id: trigger.actor.id }, { conversationId, ...name ? { name } : {} }, state.target)
  } catch (error) {
    reply(`群绑定失败：${error instanceof Error ? error.message : String(error)}`); return true
  }
  ctx.state.set(KV.dingtalk.groupBind, { ...state, group: { conversationId, ...name ? { name } : {} }, boundAt: new Date().toISOString() })
  reply(`已把本群加入${target}的群。`)
  return true
}
/** Remembers the bot path's message so the observer does not take the same message again under another ID. */
function remember(ctx: SourceContext, trigger: { meta: Record<string, unknown>; at: string; text: string }): void {
  const seen = { ...ctx.state.get(KV.dingtalk.seen) }
  seen[dingtalkFingerprint([String(trigger.meta.conversationId ?? ''), String(trigger.meta.messageId ?? ''), trigger.at, trigger.text])] = Date.now()
  for (const [name, at] of Object.entries(seen)) if (Date.now() - at > 30 * 60_000) delete seen[name]
  ctx.state.set(KV.dingtalk.seen, seen)
}
/** Runs the bot Stream and the optional observer until the configuration is turned off or the plugin stops. */
export async function runDingtalk(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    const config = ctx.config<DingtalkConfig>(SOURCE)
    if (!config) {
      ctx.report('dingtalk', health('paused', 'sourceOff'))
      ctx.report('observer', health('paused', 'sourceOff'))
      await delay(5_000, undefined, { signal }).catch(() => {})
      continue
    }
    const file = credentialsPath(config.credentials)
    if (!existsSync(file)) {
      ctx.report('dingtalk', { state: 'paused', detail: 'Setup needed: scan the QR on the DingTalk card in the panel' })
      ctx.report('observer', health('paused', 'sourceOff'))
      await delay(5_000, undefined, { signal }).catch(() => {})
      continue
    }
    let app: DingtalkApp
    try { app = await loadDingtalkApp(file) } catch (error) {
      ctx.report('dingtalk', { state: 'error', detail: String(error) })
      ctx.report('observer', health('paused', 'sourceOff'))
      await delay(30_000, undefined, { signal }).catch(() => {})
      continue
    }
    configureDingtalk(app)
    const configDir = observerConfigDir(config, ctx.deployment.stateDir)
    let accountBusy = false
    const refreshAccount = async (): Promise<void> => {
      if (accountBusy) return
      accountBusy = true
      try {
        const auth = await readDwsAuth(config.observerCli || 'dws', configDir, config.observerProfile)
        ctx.report('account', accountHealth(readDwsProfile(configDir, config.observerProfile), ctx.state.get(KV.dingtalk.appCorp), auth))
      } finally { accountBusy = false }
    }
    void refreshAccount()
    const accountTimer = setInterval(() => void refreshAccount(), 5 * 60_000)
    describeGroups(ctx, config)
    describeTopics(ctx, config)
    const running = new AbortController()
    const stop = (): void => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const fingerprint = JSON.stringify(config)
    const kick = ctx.state.get(KV.dingtalk.observerKick)
    // A settings save (a bound group, observe switched on) or a finished dws login restarts the loop so the observer follows it.
    const check = setInterval(() => {
      const next = ctx.config<DingtalkConfig>(SOURCE)
      if (!next || JSON.stringify(next) !== fingerprint || ctx.state.get(KV.dingtalk.observerKick) !== kick) running.abort()
    }, 5_000)
    try {
      await Promise.all([startDingtalkStream({ app, signal: running.signal,
        onReady: () => ctx.report('dingtalk', { state: 'ready', detail: 'Listening for bot messages', at: new Date().toISOString() }),
        onLine: line => { if (/failed/i.test(line)) ctx.report('dingtalk', { state: 'error', detail: line }) },
        onEvent: async raw => {
          let trigger = dingtalkTrigger(raw)
          if (!trigger) return
          const corp = String(trigger.meta.senderCorpId ?? '')
          if (corp) {
            const previous = ctx.state.get(KV.dingtalk.appCorp)
            if (previous?.id !== corp) { ctx.state.set(KV.dingtalk.appCorp, { id: corp, at: trigger.at }); void refreshAccount() }
          }
          if (isTopicCommand(trigger.text)) {
            const fingerprint = dingtalkFingerprint([String(trigger.meta.conversationId ?? ''), String(trigger.meta.messageId ?? ''), trigger.at, trigger.text])
            if (!ctx.state.get(KV.dingtalk.seen)?.[fingerprint]) {
              replyTopicCommand(ctx, trigger, ctx.state.get(KV.dingtalk.topics) ?? {}, config.topics)
              remember(ctx, trigger)
            }
            return
          }
          if (await bind(ctx, trigger)) return
          if (await bindGroup(ctx, trigger)) return
          // The reverse mapping comes from earlier observer messages; without it the reply is just not quoted.
          const senderOpenId = Object.entries(ctx.state.get(KV.dingtalk.openIds) ?? {}).find(([, userId]) => userId === trigger!.actor.id)?.[0]
          if (senderOpenId && trigger.channel) trigger.channel.address.senderOpenId = senderOpenId
          if (trigger.channel) {
            trigger.channel.address.dwsConfigDir = configDir
            trigger.channel.address.dwsCli = config.observerCli || 'dws'
          }
          let topic: Topic | undefined
          if (config.topics && trigger.meta.direct !== true) {
            const number = parseTopic(trigger.text, ctx.state.get(KV.dingtalk.botName))
            if (number) {
              const conversationId = String(trigger.meta.conversationId ?? '')
              topic = (ctx.state.get(KV.dingtalk.topics) ?? {})[topicMapKey(conversationId, number)]
              // Only an @mention creates a topic; an unmentioned #N joins one that already exists.
              if (!topic && trigger.addressed === 'mention' && rowOf(trigger.meta, config).listened) topic = ensureTopic(ctx, trigger, number)
              if (topic) trigger = withTopic(trigger, number)
            }
          }
          // Strict groups only process messages that landed on a topic Thread; commands and binding already returned above.
          if (config.topics && config.strictTopics && trigger.meta.direct !== true && !topic) {
            // Answer a mis-addressed @mention once per group; unmentioned observer messages stay silent.
            if (trigger.addressed === 'mention' && trigger.channel && strictHintDue(ctx, trigger)) {
              ctx.notify({ id: key('dingtalk', `strict:${trigger.id}`), channel: trigger.channel, text: STRICT_HINT, kind: 'notice' })
            }
            return
          }
          await ctx.receive(trigger)
          remember(ctx, trigger)
          const conversationId = String(trigger.meta.conversationId ?? '')
          const direct = trigger.meta.direct === true
          const title = String(trigger.meta.title ?? '')
          const knownName = config.chats.find(chat => chat.conversationId === conversationId)?.name
            ?? ctx.state.get(KV.sources.labels(SOURCE))?.[conversationId]
          const label = direct ? `私聊 · ${String(trigger.meta.senderNick ?? trigger.actor.id)}`
            : topic ? topicLabel(knownName || title || conversationId, topic.number, topic.title)
              : `群聊 · ${title || knownName || conversationId}`
          if (!direct && title) {
            const labels = { ...ctx.state.get(KV.sources.labels(SOURCE)) }
            if (labels[conversationId] !== title) ctx.state.set(KV.sources.labels(SOURCE), { ...labels, [conversationId]: title })
          }
          const thread = trigger.threads[0]
          if (thread) ctx.threads.describe(threadKey(thread), { label,
            facts: { chat: { value: label }, conversation: { value: conversationId }, ...topic ? { topic: { value: `#${topic.number} ${topic.title}` } } : {} } })
        } }), runObserver(ctx, running.signal)])
    } finally {
      clearInterval(check); clearInterval(accountTimer); signal.removeEventListener('abort', stop); configureDingtalk(undefined)
    }
    await delay(5_000, undefined, { signal }).catch(() => {})
  }
}

export const name = 'dsh-superagent-dingtalk'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(dingtalkKind), 'dingtalk: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, dingtalkKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = runDingtalk(source, controller.signal)
      .catch((error: unknown) => { source.report('dingtalk', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
