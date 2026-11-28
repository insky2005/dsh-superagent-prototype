import { describe, expect, it } from 'vitest'
import { activityTrigger, cnbChannel, cnbPage, cnbThread, cnbThreadId, mentions } from '../src/sources/cnb-trigger.ts'
import { cnbKind } from '../src/sources/cnb.ts'

const agent = { repository: 'group/sub/repo', cli: 'cnb-agent', agentUsername: 'hongqing.liu' }
const issue = { number: '1', title: 'Welcome' }
const commented = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'commented', actor: { username: 'hongqing.liu', nickname: '刘洪青', is_npc: false },
  payload: { comment_id: id, body }, submitted_at: '2026-11-28T06:17:29Z', ...extra,
})

describe('CNB mention rule', () => {
  it('accepts the decorations CNB writes and ignores longer usernames', () => {
    expect(mentions('@hongqing.liu(刘洪青) 你好', 'hongqing.liu')).toBe(true)
    expect(mentions('@hongqing.liu 请改 README', 'hongqing.liu')).toBe(true)
    expect(mentions('@HongQing.Liu 大小写', 'hongqing.liu')).toBe(true)
    expect(mentions('@hongqing.liux 更长的名字', 'hongqing.liu')).toBe(false)
    expect(mentions('@hongqing 更短的名字', 'hongqing.liu')).toBe(false)
    expect(mentions('没有提到任何人', 'hongqing.liu')).toBe(false)
  })
  it('finds a mention among several', () => {
    expect(mentions('@other.name(别人) 和 @hongqing.liu(刘洪青) 一起', 'hongqing.liu')).toBe(true)
  })
})

describe('CNB triggers', () => {
  it('turns a commented activity into an addressed Trigger on the Issue thread', () => {
    const trigger = activityTrigger(commented('2126542629994364928', '@hongqing.liu(刘洪青) 改 README'), issue, agent)!
    expect(trigger.source).toBe('cnb')
    expect(trigger.threads).toEqual([cnbThread('1')])
    expect(trigger.addressed).toBe('mention')
    expect(trigger.human).toBe(true)
    expect(trigger.actor.id).toBe('hongqing.liu')
    expect(trigger.text).toContain('改 README')
    expect(trigger.channel?.address).toEqual({ repository: 'group/sub/repo', number: '1', cli: 'cnb-agent' })
    expect(trigger.url).toBe(cnbPage('group/sub/repo', '1'))
    expect(trigger.meta.number).toBe('1')
  })
  it('drops the agent own reply, which the Channel marks', () => {
    const reply = '已经改好了\n\n<!-- dsh-superagent:abc123 -->'
    expect(activityTrigger(commented('9', reply), issue, agent)).toBeUndefined()
  })
  it('keeps a comment that lacks a mention as an unaddressed Trigger', () => {
    const trigger = activityTrigger(commented('10', '顺便问一下'), issue, agent)!
    expect(trigger.addressed).toBeUndefined()
  })
  it('ignores activity types that are not comments yet', () => {
    expect(activityTrigger({ id: '1', type: 'opened', actor: { username: 'hongqing.liu' }, payload: '', submitted_at: '2026-11-28T05:03:56Z' }, issue, agent))
      .toBeUndefined()
    expect(activityTrigger(commented('11', '   '), issue, agent)).toBeUndefined()
  })
  it('replaces the zero timestamp CNB writes with a real one', () => {
    const trigger = activityTrigger(commented('12', '@hongqing.liu hi', { submitted_at: '0001-01-01T00:00:00Z' }), issue, agent)!
    expect(Date.parse(trigger.at)).toBeGreaterThan(Date.parse('2020-01-01'))
  })
  it('marks a bot comment as not human', () => {
    const trigger = activityTrigger(commented('13', '@hongqing.liu hi', { actor: { username: 'cnb-bot', is_npc: true } }), issue, agent)!
    expect(trigger.human).toBe(false)
  })
})

describe('CNB source kind', () => {
  it('exposes the configuration the panel edits and the single receiving row', () => {
    const config = cnbKind.schema.parse({})
    expect(config.pollSeconds).toBe(60)
    expect(config.pageSize).toBe(100)
    expect(cnbKind.kind).toBe('cnb')
    expect(cnbKind.health).toEqual(['cnb'])
    expect(cnbKind.scope!({ meta: {} }, config)).toEqual({ listened: true, observed: false, row: 'issue-comment' })
  })
  it('names the Thread and the Channel the way records already store them', () => {
    expect(cnbThreadId('7')).toBe('issue:7')
    expect(cnbChannel('group/sub/repo', '7', 'cli').thread).toBe('cnb:issue:7')
  })
})
