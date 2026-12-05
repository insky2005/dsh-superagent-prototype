import { describe, expect, it } from 'vitest'
import {
  isTopicCommand, parseTopic, replyTopicCommand, STRICT_HINT, strictHintDue, topicLabel, topicListText, topicMapKey, topicThreadId, topicTitle, topicsOf, withTopic,
} from '../src/sources/dingtalk-topic.ts'
import { KV } from '../src/kv.ts'
import type { Trigger } from '../src/core/index.ts'

const trigger = (text: string): Trigger => ({
  id: 't1', source: 'dingtalk', threads: [{ source: 'dingtalk', id: 'group:cidA' }],
  channel: { source: 'dingtalk', thread: 'dingtalk:group:cidA', address: { conversationId: 'cidA' } },
  actor: { source: 'dingtalk', id: 'manager2402' }, text, human: true, at: '2026-01-01T00:00:00.000Z',
  meta: { conversationId: 'cidA', direct: false },
} as Trigger)

describe('DingTalk numbered topics', () => {
  it('reads #N as a normalized number, but not C#1, #0 or #1text', () => {
    expect(parseTopic('@机器人 #1 发布脚本')).toBe('1')
    expect(parseTopic('#01，回滚')).toBe('1')
    expect(parseTopic('issue C#1 is not a topic')).toBeUndefined()
    expect(parseTopic('#0 no')).toBeUndefined()
    expect(parseTopic('#1发布')).toBeUndefined()
    expect(parseTopic('first #2 then #3')).toBeUndefined()
    expect(parseTopic('content mentions #1 but starts elsewhere')).toBeUndefined()
    expect(parseTopic('@DSH SuperAgent\n#1 研究')).toBe('1')
    expect(parseTopic('@机器人 #1 发布')).toBe('1')
    expect(parseTopic('@某人 请处理 #1')).toBe('1')
    expect(parseTopic('@DSH SuperAgent #1 发布')).toBe('1')
    expect(parseTopic('@DSH SuperAgent #1 发布', 'DSH SuperAgent')).toBe('1')
    expect(parseTopic('@DSH SuperAgent\n#1 发布', 'DSH SuperAgent')).toBe('1')
    expect(parseTopic('@某人 请处理 #1', 'DSH SuperAgent')).toBeUndefined()
    expect(parseTopic('@机器人 #1 发布', 'DSH SuperAgent')).toBeUndefined()
  })
  it('titles a topic from the text after its number', () => {
    expect(topicTitle('@机器人 #1 发布脚本', '1')).toBe('发布脚本')
    expect(topicTitle('@DSH SuperAgent\n#1 研究\n钉钉', '1')).toBe('研究 钉钉')
    expect(topicTitle('#2', '2')).toBe('话题 #2')
  })
  it('recognizes /topic and /topic list, with or without a leading mention', () => {
    expect(isTopicCommand('/topic')).toBe(true)
    expect(isTopicCommand('/topics list')).toBe(true)
    expect(isTopicCommand('@机器人 /topic')).toBe(true)
    expect(isTopicCommand('@DSH SuperAgent /topic list')).toBe(true)
    expect(isTopicCommand('/topic list extra')).toBe(true)
    expect(isTopicCommand('/topic rename #1 x')).toBe(true)
    expect(isTopicCommand('please /topic')).toBe(false)
  })
  it('moves a Trigger from the group to the topic Thread and keeps its reply address', () => {
    const routed = withTopic(trigger('@机器人 #1 发布'), '1')
    expect(routed.threads).toEqual([{ source: 'dingtalk', id: topicThreadId('cidA', '1') }])
    expect(routed.channel?.thread).toBe('dingtalk:group:cidA:topic:1')
    expect(routed.channel?.address).toEqual({ conversationId: 'cidA' })
    expect(routed.meta.topic).toBe('1')
  })
  it('lists topics numerically and explains both ways to use them', () => {
    const topics = {
      [topicMapKey('cidA', '2')]: { conversationId: 'cidA', number: '2', title: '回滚', createdBy: 'u', createdAt: '' },
      [topicMapKey('cidA', '1')]: { conversationId: 'cidA', number: '1', title: '发布', createdBy: 'u', createdAt: '' },
      [topicMapKey('cidB', '9')]: { conversationId: 'cidB', number: '9', title: '别的群', createdBy: 'u', createdAt: '' },
    }
    expect(topicsOf(topics, 'cidA').map(topic => topic.number)).toEqual(['1', '2'])
    expect(topicListText(topics, 'cidA')).toContain('#1 发布')
    expect(topicListText({}, 'cidA')).toContain('还没有话题')
    expect(topicLabel('研发群', '1', '发布')).toBe('群聊 · 研发群 · #1 发布')
  })
  it('sends the strict hint at most once per group per ten minutes', () => {
    let hints: Record<string, number> = {}
    const ctx = { state: { get: (key: unknown) => key === KV.dingtalk.strictHint ? hints : undefined,
      set: (_key: unknown, value: Record<string, number>) => { hints = value } }, notify: () => {} }
    expect(strictHintDue(ctx as never, trigger('#1 x'), 1_000)).toBe(true)
    expect(strictHintDue(ctx as never, trigger('#1 x'), 2_000)).toBe(false)
    expect(strictHintDue(ctx as never, trigger('#1 x'), 10 * 60_000 + 1_000)).toBe(true)
  })
  it('answers an unsupported /topic subcommand with usage instead of consuming it as a request', () => {
    const sent: string[] = []
    const ctx = { notify: (message: { text: string }) => { sent.push(message.text) } }
    replyTopicCommand(ctx as never, trigger('@机器人 /topic rename #1 x'), {}, true)
    expect(sent[0]).toContain('用法')
  })
})
