/** Optional group observation through `dws event consume`: messages the bot was not mentioned in. */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { threadKey } from '../core/index.ts'
import { KV } from '../kv.ts'
import { health, type SourceContext } from './host.ts'
import type { DingtalkConfig } from './dingtalk.ts'
import { dingtalkFingerprint, dingtalkObserverTrigger, SOURCE } from './dingtalk-trigger.ts'
import { isTopicCommand, parseTopic, replyTopicCommand, topicLabel, topicMapKey, withTopic, type Topic } from './dingtalk-topic.ts'
import { consumeRecentSent } from './dingtalk-channel.ts'

const exec = promisify(execFile)
const READY = /\[event\] ready|connected bus/
/** The dws configuration directory the observer and the panel login share; inside the state directory by default. */
export const observerConfigDir = (config: { observerConfigDir?: string }, stateDir: string): string =>
  config.observerConfigDir || process.env.DWS_CONFIG_DIR || join(stateDir, 'dws')
const FAILURE = /error|failed|invalid|denied|forbidden|expired/i
const SEEN_TTL_MS = 30 * 60 * 1000
/** The `dws event consume` calls that cover the configured groups, or every group the account is in. */
export function observerCommands(config: Pick<DingtalkConfig, 'observeGroups' | 'chats' | 'observerCli' | 'observerProfile'>):
  { program: string; args: string[] }[] {
  const program = config.observerCli || 'dws'
  const groups = config.observeGroups.length ? config.observeGroups.map(group => group.conversationId)
    : config.chats.map(chat => chat.conversationId)
  const common = ['--flatten', '-f', 'ndjson', '--ttl', '0', '--ephemeral',
    ...config.observerProfile ? ['--profile', config.observerProfile] : []]
  return groups.length
    ? groups.map(group => ({ program, args: ['event', 'consume', 'user_im_message_receive_group', '--group', group, ...common] }))
    : [{ program, args: ['event', 'consume', 'user_im_message_receive_group_all', ...common] }]
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}
/** Reads one output line: the flattened event of `--flatten`, or the envelope's `payload.body` when flattening is off. */
export function observerEvent(line: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return undefined }
  const outer = record(parsed)
  if (!outer) return undefined
  const data = typeof outer.data === 'string' ? (() => { try { return JSON.parse(outer.data as string) } catch { return undefined } })()
    : outer.data ?? outer
  const value = record(data)
  if (!value) return undefined
  const body = record(record(value.payload)?.body)
  if (!body) return value
  return { message_id: body.message_id ?? body.msgId ?? value.message_id,
    conversation_id: body.conversation_id ?? body.conversationId ?? value.conversation_id,
    sender: body.sender, sender_open_dingtalk_id: body.sender_open_dingtalk_id,
    content: body.content, create_time: body.create_time ?? body.createTime, event_time: value.event_time }
}
/** Reads the userId out of \`dws contact user get-by-open-dingtalk-id\`. */
export function userIdOf(output: string): string | undefined {
  try {
    const parsed = JSON.parse(output) as { user_id?: unknown; result?: { user_id?: unknown } }
    const id = parsed.user_id ?? parsed.result?.user_id
    return typeof id === 'string' && id ? id : undefined
  } catch { return undefined }
}
/** Resolves an observer sender's openDingTalkId to the staff userId the bot path and Policy use. */
export async function resolveOpenId(config: DingtalkConfig, stateDir: string, openId: string): Promise<string | undefined> {
  const args = ['contact', 'user', 'get-by-open-dingtalk-id', '--id', openId, '--format', 'json',
    ...config.observerProfile ? ['--profile', config.observerProfile] : []]
  try {
    const { stdout } = await exec(config.observerCli || 'dws', args, { timeout: 15_000,
      env: { ...process.env, DWS_CONFIG_DIR: observerConfigDir(config, stateDir) } })
    return userIdOf(stdout)
  } catch (error) {
    console.error(`[dingtalk-observer] cannot resolve ${openId}: ${String(error)}`)
    return undefined
  }
}
/** Takes one observer Trigger once: the gateway redelivers, and the bot path may already have stored the same message. */
async function take(ctx: SourceContext, trigger: NonNullable<ReturnType<typeof dingtalkObserverTrigger>>, config: DingtalkConfig, signal: AbortSignal): Promise<void> {
  // If the manual field is empty, learn the bot's own openId from a message we just sent, then drop that message.
  if (!config.botOpenId && !ctx.state.get(KV.dingtalk.botOpenId) && consumeRecentSent(String(trigger.meta.conversationId ?? ''), trigger.text)) {
    ctx.state.set(KV.dingtalk.botOpenId, trigger.actor.id)
    if (trigger.meta.senderName) ctx.state.set(KV.dingtalk.botName, String(trigger.meta.senderName))
    console.error(`[dingtalk-observer] learned bot openId ${trigger.actor.id}`)
    return
  }
  if (trigger.meta.origin === 'observer') {
    const openId = String(trigger.actor.id)
    const known = ctx.state.get(KV.dingtalk.openIds) ?? {}
    let userId = known[openId]
    if (!userId) {
      userId = await resolveOpenId(config, ctx.deployment.stateDir, openId)
      if (userId) ctx.state.set(KV.dingtalk.openIds, { ...known, [openId]: userId })
    }
    // One person is named by staff userId in group mentions, direct messages, and the Policy; keep the openId for quoting.
    if (trigger.channel) {
      trigger.channel.address.senderOpenId = openId
      trigger.channel.address.dwsConfigDir = observerConfigDir(config, ctx.deployment.stateDir)
      trigger.channel.address.dwsCli = config.observerCli || 'dws'
    }
    if (userId && userId !== openId) trigger = { ...trigger, actor: { ...trigger.actor, id: userId }, meta: { ...trigger.meta, openId } }
  }
  if (ctx.triggers.get(trigger.id)) return
  const fingerprint = dingtalkFingerprint([String(trigger.meta.conversationId ?? ''), String(trigger.meta.messageId ?? ''), trigger.at, trigger.text])
  const seen = { ...ctx.state.get(KV.dingtalk.seen) }
  if (seen[fingerprint]) return
  seen[fingerprint] = Date.now()
  for (const [name, at] of Object.entries(seen)) if (Date.now() - at > SEEN_TTL_MS) delete seen[name]
  ctx.state.set(KV.dingtalk.seen, seen)
  if (isTopicCommand(trigger.text)) {
    replyTopicCommand(ctx, trigger, ctx.state.get(KV.dingtalk.topics) ?? {}, config.topics)
    return
  }
  let topic: Topic | undefined
  if (config.topics && trigger.meta.direct !== true) {
    const number = parseTopic(trigger.text, ctx.state.get(KV.dingtalk.botName))
    if (number) {
      const conversationId = String(trigger.meta.conversationId ?? '')
      const topics = () => ctx.state.get(KV.dingtalk.topics) ?? {}
      topic = topics()[topicMapKey(conversationId, number)]
      // The bot path creates topics; an observer copy waits briefly so it joins the topic rather than the group Thread.
      if (!topic && !signal.aborted) {
        await delay(1_500, undefined, { signal }).catch(() => {})
        topic = topics()[topicMapKey(conversationId, number)]
      }
      if (topic) trigger = withTopic(trigger, number)
    }
  }
  if (config.topics && config.strictTopics && trigger.meta.direct !== true && !topic) return
  await ctx.receive(trigger)
  const thread = trigger.threads[0]
  const conversationId = String(trigger.meta.conversationId ?? '')
  const name = config.chats.find(chat => chat.conversationId === conversationId)?.name
    ?? ctx.state.get(KV.sources.labels(SOURCE))?.[conversationId]
  const label = topic ? topicLabel(name || conversationId, topic.number, topic.title) : `群聊 · ${name || conversationId}`
  if (thread) ctx.threads.describe(threadKey(thread), { label,
    facts: { chat: { value: label }, conversation: { value: conversationId }, ...topic ? { topic: { value: `#${topic.number} ${topic.title}` } } : {} } })
}
/** Runs one `dws event consume` until it exits; returns the elapsed time so the caller can back off. */
async function consume(ctx: SourceContext, command: { program: string; args: string[] }, config: DingtalkConfig,
  signal: AbortSignal): Promise<number> {
  const began = Date.now()
  const configDir = observerConfigDir(config, ctx.deployment.stateDir)
  console.error(`[dingtalk-observer] starting ${command.program} ${command.args.join(' ')} (DWS_CONFIG_DIR=${configDir})`)
  const child = spawn(command.program, command.args, { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DWS_CONFIG_DIR: configDir } })
  const stdout = createInterface({ input: child.stdout }); const stderr = createInterface({ input: child.stderr })
  let ready = false; let diagnostic = ''
  let chain = Promise.resolve()
  const stop = (): void => { child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => {
    diagnostic = `dws event did not become ready within 90 seconds; last output: ${diagnostic || '(none)'}`
    console.error(`[dingtalk-observer] ${diagnostic}`)
    child.kill('SIGTERM')
  }, 90_000)
  stderr.on('line', (line: string) => {
    diagnostic = `${diagnostic}\n${line}`.slice(-4000)
    if (READY.test(line)) {
      ready = true; clearTimeout(timeout)
      console.error('[dingtalk-observer] ready')
      ctx.report('observer', { state: 'ready', detail: 'Listening for group messages', at: new Date().toISOString() })
      return
    }
    if (FAILURE.test(line)) ctx.report('observer', { state: 'error', detail: line.slice(0, 2000) })
  })
  stdout.on('line', (line: string) => {
    if (READY.test(line)) {
      ready = true; clearTimeout(timeout)
      console.error('[dingtalk-observer] ready')
      ctx.report('observer', { state: 'ready', detail: 'Listening for group messages', at: new Date().toISOString() })
      return
    }
    chain = chain.then(async () => {
      if (line.length > 1_048_576) throw new Error('DingTalk event exceeds 1 MiB')
      const event = observerEvent(line)
      if (!event) return
      const botOpenId = config.botOpenId || ctx.state.get(KV.dingtalk.botOpenId)
      if (botOpenId && event.sender_open_dingtalk_id === botOpenId && event.sender && ctx.state.get(KV.dingtalk.botName) !== event.sender) {
        ctx.state.set(KV.dingtalk.botName, event.sender)
      }
      const trigger = dingtalkObserverTrigger(event, botOpenId)
      if (!trigger) return
      await take(ctx, trigger, config, signal)
    }).catch(error => { ctx.report('observer', { state: 'error', detail: String(error) }) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        if (!signal.aborted && !ready) ctx.report('observer', { state: 'error', detail: `dws event exited (${code}): ${diagnostic || '(no output)'}` })
        resolve()
      })
    })
  } finally {
    clearTimeout(timeout); signal.removeEventListener('abort', stop); stdout.close(); stderr.close(); await chain
  }
  return Date.now() - began
}

/** Observes the configured groups while the Source is on, restarting a failed subscription with backoff. */
export async function runObserver(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  let attempt = 0
  while (!signal.aborted) {
    const config = ctx.config<DingtalkConfig>(SOURCE)
    if (!config || !config.observe) {
      ctx.report('observer', health('paused', 'sourceOff'))
      await delay(5_000, undefined, { signal }).catch(() => {})
      continue
    }
    const commands = observerCommands(config)
    const began = Date.now()
    const results = await Promise.allSettled(commands.map(command => consume(ctx, command, config, signal)))
    if (signal.aborted) return
    for (const result of results) if (result.status === 'rejected') ctx.report('observer', { state: 'error', detail: String(result.reason) })
    attempt = Date.now() - began > 60_000 ? 1 : attempt + 1
    await delay(Math.min(1_000 * 2 ** (attempt - 1), 60_000), undefined, { signal }).catch(() => {})
  }
}
