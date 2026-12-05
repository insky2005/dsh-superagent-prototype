import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { configureDingtalk, loadDingtalkApp } from '../src/sources/dingtalk-api.ts'
import { sendDingtalk } from '../src/sources/dingtalk-channel.ts'
import { observerCommands, observerEvent, userIdOf } from '../src/sources/dingtalk-observer.ts'
import { frameAck, frameEvent } from '../src/sources/dingtalk-stream.ts'
import { DingtalkConfigSchema, dingtalkKind } from '../src/sources/dingtalk.ts'
import { dingtalkObserverTrigger, dingtalkText, dingtalkThreadId, dingtalkTrigger } from '../src/sources/dingtalk-trigger.ts'

const directories: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  configureDingtalk(undefined)
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const config = (value: Record<string, unknown> = {}) => DingtalkConfigSchema.parse(value)
const event = (value: Record<string, unknown> = {}) => ({ msgId: 'm1', conversationId: 'cid_team', conversationType: '2',
  senderId: '$user', senderStaffId: 'u1', senderNick: 'Alice', chatbotUserId: '$bot', isInAtList: true,
  msgtype: 'text', text: { content: ' 请修一下 ' }, createAt: 1_757_376_000_000, ...value })
const outbound = (address: Record<string, string>, text = '**done**') => ({ id: 'o1', kind: 'reply' as const,
  channel: { source: 'dingtalk', thread: `dingtalk:${dingtalkThreadId(address.conversationId ?? '', address.direct === 'true')}`, address },
  text, ticketId: 't1' })
function stubFetch(route: (url: string, body: unknown) => { status: number; body?: unknown }) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body?: string }) => {
    const body = init.body ? JSON.parse(init.body) as unknown : undefined
    calls.push({ url, body })
    if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 }), { status: 200 })
    const answer = route(url, body)
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }))
  return calls
}

describe('dingtalk trigger', () => {
  it('maps a group mention and a direct message, with the reply address each needs', () => {
    const mention = dingtalkTrigger(event())!
    expect(mention).toMatchObject({ id: key('dingtalk', 'm1'), source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'group:cid_team' }],
      actor: { source: 'dingtalk', id: 'u1' }, human: true, addressed: 'mention', text: '请修一下' })
    expect(mention.channel).toMatchObject({ source: 'dingtalk', thread: 'dingtalk:group:cid_team',
      address: { conversationId: 'cid_team', messageId: 'm1', userId: 'u1' } })
    expect(mention.meta).toMatchObject({ origin: 'bot', conversationId: 'cid_team', direct: false, mentioned: true })
    const direct = dingtalkTrigger(event({ conversationType: '1', msgId: 'm2' }))!
    expect(direct.addressed).toBe('direct')
    expect(direct.channel!.address).toMatchObject({ conversationId: 'cid_team', messageId: 'm2', direct: 'true' })
  })
  it('drops the bot\'s own message and never addresses an unmentioned group message', () => {
    expect(dingtalkTrigger(event({ senderId: '$bot' }))).toBeUndefined()
    const quiet = dingtalkTrigger(event({ isInAtList: false }))!
    expect(quiet).not.toHaveProperty('addressed')
    expect(quiet.meta).toMatchObject({ mentioned: false })
  })
  it('reads rich text in order and marks a picture with a localized placeholder', () => {
    expect(dingtalkText({ msgtype: 'richText', content: { richText: [{ text: 'a' }, { downloadCode: 'x' }, { text: 'b' }] } })).toBe('a\nb')
    expect(dingtalkText({ msgtype: 'picture', content: { downloadCode: 'x' } })).toBe('[image]')
  })
  it('turns an observed group message into an inferred trigger with its quote, and drops the bot\'s own', () => {
    const observed = dingtalkObserverTrigger({ message_id: 'm3', conversation_id: 'cid_team', sender: 'Alice',
      sender_open_dingtalk_id: 'od_1', content: '这一版可以发了吗', create_time: '2026-11-30T10:00:00Z',
      quoted_message: { message_id: 'm0' } })!
    expect(observed).toMatchObject({ id: key('dingtalk', 'm3'), threads: [{ source: 'dingtalk', id: 'group:cid_team' }],
      actor: { source: 'dingtalk', id: 'od_1' }, text: '这一版可以发了吗' })
    expect(observed).not.toHaveProperty('addressed')
    expect(observed.meta).toMatchObject({ origin: 'observer', quotedId: 'm0' })
    expect(dingtalkObserverTrigger({ message_id: 'm4', conversation_id: 'cid_team', sender_open_dingtalk_id: 'od_bot',
      content: 'done' }, 'od_bot')).toBeUndefined()
  })
})

describe('dingtalk scope and policy', () => {
  it('listens to listed, other and direct conversations, and observes only what the observer saw', () => {
    const value = config({ chats: [{ conversationId: 'cid_team' }], observe: true, otherChats: 'mentions' })
    expect(dingtalkKind.scope!({ meta: { conversationId: 'cid_team', direct: false, origin: 'observer' } }, value))
      .toEqual({ listened: true, observed: true, row: 'cid_team' })
    expect(dingtalkKind.scope!({ meta: { conversationId: 'cid_team', direct: false, origin: 'bot' } }, value))
      .toEqual({ listened: true, observed: false, row: 'cid_team' })
    expect(dingtalkKind.scope!({ meta: { conversationId: 'cid_other', direct: false, origin: 'bot' } }, value))
      .toEqual({ listened: true, observed: false, row: 'other' })
    expect(dingtalkKind.scope!({ meta: { conversationId: 'cid_team', direct: true } }, value))
      .toEqual({ listened: true, observed: false, row: 'direct' })
    expect(dingtalkKind.scope!({ meta: { conversationId: 'cid_other', direct: false } }, config({ otherChats: 'none' })))
      .toEqual({ listened: false, reason: 'chat_not_allowed' })
    expect(dingtalkKind.scope!({ meta: { direct: true } }, config({ directMessages: false })))
      .toEqual({ listened: false, reason: 'direct_messages_not_allowed' })
  })
  it('offers an admission row per listed group, one for other groups and one for direct messages', () => {
    const rows = dingtalkKind.policy!.rows!({ chats: [{ conversationId: 'cid_team', name: 'Team' }], observe: true })
    expect(rows.map(row => row.id)).toEqual(['cid_team', 'other', 'direct'])
    expect(rows[0]).toMatchObject({ label: 'Team', note: { zh: '全部消息', en: 'All messages' },
      cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } })
    expect(rows[1]!.cells).toMatchObject({ listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true })
    expect(rows[2]!.cells).toMatchObject({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
  })
  it('reads its stored Thread, since DingTalk keeps no readable history', async () => {
    const trigger = dingtalkTrigger(event())!
    const earlier = dingtalkTrigger(event({ msgId: 'm0', createAt: 1_757_375_000_000, text: { content: '先做这个' } }))!
    const history = {
      read: vi.fn((_thread: string, _limit: number, _before?: { at: string; id: string }, through?: boolean) => through ? [earlier, trigger] : [earlier]),
      first: vi.fn(() => earlier),
    }
    const page = await dingtalkKind.threadContext!.local!(trigger, 'thread', undefined, config({ readPageSize: 2 }), history as never)
    expect(page.messages.map(message => message.id)).toEqual([key('dingtalk', 'm0'), key('dingtalk', 'm1')])
    expect(page.next).toBe(`${earlier.at}|${earlier.id}`)
    const root = await dingtalkKind.threadContext!.local!(trigger, 'root', undefined, config(), history as never)
    expect(root.messages.map(message => message.text)).toEqual(['先做这个'])
  })
  it('sends replies to any conversation it still listens to', () => {
    const allowed = dingtalkKind.channel!.allowed!
    expect(allowed({ conversationId: 'cid_team', direct: 'false' }, config({ chats: [{ conversationId: 'cid_team' }] }))).toBe(true)
    expect(allowed({ conversationId: 'cid_other', direct: 'false' }, config({ chats: [{ conversationId: 'cid_team' }], otherChats: 'none' }))).toBe(false)
    expect(allowed({ conversationId: 'cid_team', direct: 'true' }, config({ directMessages: false }))).toBe(false)
  })
})

describe('dingtalk channel', () => {
  it('sends a fresh sessionWebhook reply without a robot send', async () => {
    configureDingtalk({ clientId: 'ding_app', clientSecret: 'secret' })
    const calls = stubFetch(() => ({ status: 200 }))
    expect(await sendDingtalk({} as never, outbound({ conversationId: 'cid_team', messageId: 'm1',
      sessionWebhook: 'https://hook.example/sendBySession?session=x', webhookExpires: String(Date.now() + 3_600_000) }))).toBe('sent')
    expect(calls.map(call => call.url)).toEqual(['https://api.dingtalk.com/v1.0/oauth2/accessToken', 'https://hook.example/sendBySession?session=x'])
    expect(calls[1]!.body).toMatchObject({ msgtype: 'markdown', markdown: { title: '**done**'.replace(/[*]/g, '') } })
  })
  it('falls back to the robot group send when the webhook has expired, naming the app as the robot code', async () => {
    configureDingtalk({ clientId: 'ding_app', clientSecret: 'secret' })
    const calls = stubFetch(() => ({ status: 200 }))
    expect(await sendDingtalk({} as never, outbound({ conversationId: 'cid_team', messageId: 'm1',
      sessionWebhook: 'https://hook.example/x', webhookExpires: '1' }))).toBe('sent')
    expect(calls[1]!.url).toBe('https://api.dingtalk.com/v1.0/robot/groupMessages/send')
    expect(calls[1]!.body).toMatchObject({ robotCode: 'ding_app', openConversationId: 'cid_team', msgKey: 'sampleMarkdown' })
  })
  it('sends a direct reply to its recipient, and reports a removed conversation as gone', async () => {
    configureDingtalk({ clientId: 'ding_app', clientSecret: 'secret' })
    const direct = stubFetch(() => ({ status: 200 }))
    expect(await sendDingtalk({} as never, outbound({ conversationId: 'cid_team', direct: 'true', userId: 'u1', messageId: 'm1' }))).toBe('sent')
    expect(direct[1]!.url).toBe('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend')
    expect(direct[1]!.body).toMatchObject({ userIds: ['u1'] })
    stubFetch(() => ({ status: 404, body: { code: 'invalid.openConversationId', message: 'missing' } }))
    expect(await sendDingtalk({} as never, outbound({ conversationId: 'cid_team', messageId: 'm1' }))).toBe('gone')
  })
  it('throws on a retryable failure so the Outbox backs off', async () => {
    configureDingtalk({ clientId: 'ding_app', clientSecret: 'secret' })
    stubFetch(() => ({ status: 429, body: { code: 'send.too.fast', message: 'slow down' } }))
    await expect(sendDingtalk({} as never, outbound({ conversationId: 'cid_team', messageId: 'm1' }))).rejects.toThrow(/slow down/)
  })
})

describe('dingtalk stream frames', () => {
  it('acknowledges a ping by echoing its data, and a callback with an empty response', () => {
    expect(frameAck({ type: 'SYSTEM', headers: { messageId: 'a' }, data: '{"opaque":1}' }))
      .toMatchObject({ code: 200, data: '{"opaque":1}' })
    expect(frameAck({ type: 'CALLBACK', headers: { messageId: 'b', topic: '/v1.0/im/bot/messages/get' } }))
      .toMatchObject({ code: 200, data: '{"response":null}' })
    expect(frameAck({ type: 'SYSTEM', headers: { topic: 'disconnect' } })).toBeUndefined()
    expect(frameEvent({ data: '{"msgId":"m1"}' })).toEqual({ msgId: 'm1' })
  })
})

describe('dingtalk observer input', () => {
  it('reads the staff userId from the openDingTalkId lookup', () => {
    expect(userIdOf('{"success":true,"user_id":"manager2402"}')).toBe('manager2402')
    expect(userIdOf('{"result":{"user_id":"manager2402"}}')).toBe('manager2402')
    expect(userIdOf('not json')).toBeUndefined()
  })
  it('reads a flattened event and the older envelope around payload.body', () => {
    expect(observerEvent('{"message_id":"m1","conversation_id":"cid_team","content":"hi"}'))
      .toMatchObject({ message_id: 'm1', conversation_id: 'cid_team', content: 'hi' })
    const envelope = JSON.stringify({ data: JSON.stringify({ payload: { body: { message_id: 'm2', conversation_id: 'cid_team',
      content: 'hey', sender: 'Alice', sender_open_dingtalk_id: 'od_1', createTime: 1_757_376_000_000 } } }) })
    expect(observerEvent(envelope)).toMatchObject({ message_id: 'm2', conversation_id: 'cid_team', content: 'hey',
      sender_open_dingtalk_id: 'od_1', create_time: 1_757_376_000_000 })
  })
  it('subscribes one group per process, or all groups when none is configured', () => {
    const one = observerCommands({ observeGroups: [], chats: [{ conversationId: 'cid_team' }], observerCli: 'dws', observerProfile: '' })
    expect(one[0]!.args).toEqual(['event', 'consume', 'user_im_message_receive_group', '--group', 'cid_team',
      '--flatten', '-f', 'ndjson', '--ttl', '0', '--ephemeral'])
    const all = observerCommands({ observeGroups: [], chats: [], observerCli: 'dws', observerProfile: 'work' })
    expect(all[0]!.args).toEqual(['event', 'consume', 'user_im_message_receive_group_all',
      '--flatten', '-f', 'ndjson', '--ttl', '0', '--ephemeral', '--profile', 'work'])
  })
})

describe('dingtalk credentials', () => {
  it('reads clientId/clientSecret or appKey/appSecret, and refuses an incomplete file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dingtalk-')); directories.push(directory)
    const path = join(directory, 'app.json')
    writeFileSync(path, JSON.stringify({ appKey: 'ding_app', appSecret: 'secret' }))
    expect(await loadDingtalkApp(path)).toEqual({ clientId: 'ding_app', clientSecret: 'secret' })
    writeFileSync(path, JSON.stringify({ clientId: 'ding_app' }))
    await expect(loadDingtalkApp(path)).rejects.toThrow(/clientId and clientSecret/)
    await expect(loadDingtalkApp(join(directory, 'missing.json'))).rejects.toThrow(/Cannot read/)
  })
})
