import { describe, expect, it } from 'vitest'
import { activityTrigger, cnbChannel, cnbPage, cnbThread, cnbThreadId, issueTrigger, mentions } from '../src/sources/cnb-trigger.ts'
import { cnbKind } from '../src/sources/cnb.ts'
import { cnbThreadContext, pollRound } from '../src/sources/cnb-read.ts'
import { agentPull, cnbPullPage, cnbPullThread, cnbPullThreadId, pullCommentTrigger } from '../src/sources/cnb-pull.ts'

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
    expect(trigger.channel?.address).toEqual({ repository: 'group/sub/repo', number: '1', cli: 'cnb-agent', kind: 'issue' })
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
    expect(config.tokenFile).toBe('')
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

describe('CNB thread context', () => {
  const config = { repository: 'group/sub/repo', cli: 'cnb-agent', agentUsername: 'hongqing.liu', observeIssues: false, tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const trigger = {
    id: 'trigger-1', source: 'cnb', threads: [cnbThread('1')], actor: { source: 'cnb', id: 'hongqing.liu' }, human: true,
    at: '2026-11-28T06:17:29.000Z', text: '改一下标题', meta: { number: '1', commentId: '42' },
  } as never
  const commands = (answer: unknown) => ({ run: async () => JSON.stringify(answer) }) as never

  it('reads the Issue itself as the topic root', async () => {
    const part = await cnbThreadContext.read(commands({ number: '1', title: '[test] 联调', body: '这是正文', author: { username: 'hongqing.liu' } }),
      trigger, 'root', undefined, config)
    expect(part.status).toBe('issue')
    expect(part.messages).toHaveLength(1)
    expect(part.messages[0]!.text).toContain('[test] 联调')
    expect(part.messages[0]!.text).toContain('这是正文')
    expect(part.messages[0]!.from).toBe('hongqing.liu')
  })

  it('maps comments to messages and marks bots', async () => {
    const part = await cnbThreadContext.read(commands([
      { id: '1', body: '第一条', created_at: '2026-11-28T05:04:06Z', author: { username: 'hongqing.liu', is_npc: false } },
      { id: '2', body: '机器人说的', created_at: '2026-11-28T05:05:06Z', author: { username: 'cnb-bot', is_npc: true } },
    ]), trigger, 'thread', undefined, config)
    expect(part.messages).toHaveLength(2)
    expect(part.messages[0]).toMatchObject({ id: '1', from: 'hongqing.liu', text: '第一条' })
    expect(part.messages[1]!.bot).toBe(true)
    expect(part.next).toBeUndefined()
  })

  it('offers the next cursor only when a page is full', async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({ id: String(index), body: 'x', author: { username: 'a' } }))
    expect((await cnbThreadContext.read(commands(full), trigger, 'thread', undefined, config)).next).toBe('2')
    expect((await cnbThreadContext.read(commands([]), trigger, 'thread', '3', config)).next).toBeUndefined()
  })

  it('points the assessment at the comment that triggered it', () => {
    expect(cnbThreadContext.messageId(trigger)).toBe('42')
  })
})

describe('CNB pull requests', () => {
  const agent = { repository: 'group/sub/repo', cli: 'cnb-agent', agentUsername: 'hongqing.liu' }
  const pull = { number: '2', title: '把标题改成 CNB', head: { ref: 'agent/readme-title-cnb' },
    author: { username: 'hongqing.liu' }, state: 'open' }
  const comment = (id: string, body: string, extra: Record<string, unknown> = {}) => ({ id, body,
    created_at: '2026-11-28T08:20:00Z', author: { username: 'hongqing.liu', is_npc: false }, ...extra })

  it('recognises the pull requests the agent opened by their branch', () => {
    expect(agentPull(pull)).toBe(true)
    expect(agentPull(pull, 'readme-title-cnb')).toBe(true)
    expect(agentPull({ ...pull, head: { ref: 'refs/heads/agent/readme-title-cnb' } })).toBe(true)
    expect(agentPull({ ...pull, head: { ref: 'refs/heads/agent/readme-title-cnb' } }, 'readme-title-cnb')).toBe(true)
    expect(agentPull(pull, 'someone-else')).toBe(false)
    expect(agentPull({ ...pull, head: { ref: 'feature/x' } })).toBe(false)
    expect(agentPull({ ...pull, head: undefined })).toBe(false)
  })

  it('turns a review comment into an addressed Trigger on the pull thread', () => {
    const trigger = pullCommentTrigger(comment('7', '@hongqing.liu(刘洪青) 这里再改一下'), pull, agent)!
    expect(trigger.threads).toEqual([cnbPullThread('2')])
    expect(trigger.addressed).toBe('mention')
    expect(trigger.human).toBe(true)
    expect(trigger.channel?.thread).toBe('cnb:pull:2')
    expect(trigger.channel?.address).toEqual({ repository: 'group/sub/repo', number: '2', cli: 'cnb-agent', kind: 'pull' })
    expect(trigger.meta.kind).toBe('pull-comment')
    expect(trigger.url).toBe(cnbPullPage('group/sub/repo', '2'))
  })

  it('drops the agent own marked reply and unmapped comments', () => {
    expect(pullCommentTrigger(comment('8', '已改好\n\n<!-- dsh-superagent:abc -->'), pull, agent)).toBeUndefined()
    expect(pullCommentTrigger(comment('9', '   '), pull, agent)).toBeUndefined()
  })

  it('keeps a review remark without a mention as an unaddressed Trigger', () => {
    expect(pullCommentTrigger(comment('10', '这里缩进不对'), pull, agent)!.addressed).toBeUndefined()
  })

  it('names the pull thread and page', () => {
    expect(cnbPullThreadId('2')).toBe('pull:2')
    expect(cnbPullThread('2')).toEqual({ source: 'cnb', id: 'pull:2' })
    expect(cnbPullPage('group/sub/repo', '2')).toBe('https://cnb.cool/group/sub/repo/-/pull/2')
  })
})

describe('CNB new Issues', () => {
  const agent = { repository: 'group/sub/repo', cli: 'cnb-agent', agentUsername: 'hongqing.liu' }
  const opened = (username: string, at = '2026-11-28T12:13:31Z') => ({ id: '9' + username, type: 'opened',
    actor: { username, is_npc: false }, submitted_at: at })
  const detail = { number: '3', title: '[测试] 新需求', body: '正文第一段', created_at: '2026-11-28T12:13:31Z' }

  it('turns a new Issue into a Trigger carrying the title and the body', () => {
    const trigger = issueTrigger(opened('hongqing.liu'), detail, agent)!
    expect(trigger.threads).toEqual([{ source: 'cnb', id: 'issue:3' }])
    expect(trigger.text).toContain('[测试] 新需求')
    expect(trigger.text).toContain('正文第一段')
    expect(trigger.meta.kind).toBe('issue')
    expect(trigger.at).toBe('2026-11-28T12:13:31Z')
    expect(trigger.addressed).toBeUndefined()
  })

  it('addresses the agent only when the body mentions it', () => {
    const mentioning = { ...detail, body: '@hongqing.liu(刘洪青) 帮我改个标题' }
    expect(issueTrigger(opened('hongqing.liu'), mentioning, agent)!.addressed).toBe('mention')
  })

  it('ignores an Issue the agent wrote, and other activity types', () => {
    // Single-account deployments share the CNB account, so the marker, not the name, marks the agent's own text.
    const own = { ...detail, body: '自动生成 <!-- dsh-superagent:abc -->' }
    expect(issueTrigger(opened('hongqing.liu'), own, agent)).toBeUndefined()
    expect(issueTrigger({ ...opened('hongqing.liu'), type: 'commented' }, detail, agent)).toBeUndefined()
  })

  it('admits a new Issue only on a mention unless observeIssues is on', () => {
    const meta = { kind: 'issue' }
    expect(cnbKind.scope!({ meta }, { ...agent, observeIssues: false } as never)).toEqual({ listened: true, observed: false, row: 'issue' })
    expect(cnbKind.scope!({ meta }, { ...agent, observeIssues: true } as never)).toEqual({ listened: true, observed: true, row: 'issue' })
  })

  it('shows the new-Issue row in the admission table', () => {
    const rows = cnbKind.policy!.rows!({ observeIssues: true })
    const issue = rows.find(row => row.id === 'issue')!
    expect(issue.cells.unlistedAddressed).toBe(true)
    expect(issue.cells.unlistedUnaddressed).toBe(true)
    expect(rows.find(row => row.id === 'issue')!.note).toEqual({ zh: '全部', en: 'All' })
  })
})

describe('CNB first sight of an Issue', () => {
  const config = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const openedActivity = { id: '11', type: 'opened', actor: { username: 'hongqing.liu', is_npc: false }, submitted_at: '2026-11-28T16:25:15Z' }

  /** A SourceContext stub that answers the poll's reads in call order: issues, activities, detail, pulls. */
  const context = (answers: unknown[], received: unknown[], since?: string) => {
    const stored = new Map<string, string>()
    if (since !== undefined) stored.set('cnb-since', since)
    return {
      state: { get: (key: string) => stored.get(key), set: (key: string, value: string) => stored.set(key, value) },
      commands: { run: async () => JSON.stringify(answers.shift() ?? []) },
      threads: { describe: () => {} },
      receive: async (trigger: unknown) => { received.push(trigger) },
      config: () => config,
      configured: () => true,
    }
  }

  it('delivers the opened activity of an Issue created after the watermark', async () => {
    const received: Array<{ meta: Record<string, unknown>; addressed?: string }> = []
    const ctx = context([
      [{ number: '5', title: '新需求', created_at: '2026-11-28T16:25:15Z', last_acted_at: '2026-11-28T16:25:15Z' }],
      [openedActivity],
      { number: '5', title: '新需求', body: '@hongqing.liu(刘洪青) 改标题', created_at: '2026-11-28T16:25:15Z' },
      [],
    ], received as unknown[], '2026-11-28T16:24:00Z')
    const round = await pollRound(ctx as never, config as never, new AbortController().signal)
    expect(round.triggers).toBe(1)
    expect(received[0]!.meta.kind).toBe('issue')
    expect(received[0]!.addressed).toBe('mention')
  })

  it('drops an older Issue whose cursor is first seen', async () => {
    const received: unknown[] = []
    const ctx = context([
      [{ number: '4', title: '老 issue', created_at: '2026-11-01T00:00:00Z', last_acted_at: '2026-11-28T16:25:00Z' }],
      [{ ...openedActivity, id: '10' }],
      [],
    ], received, '2026-11-28T16:24:00Z')
    const round = await pollRound(ctx as never, config as never, new AbortController().signal)
    expect(round.triggers).toBe(0)
    expect(received).toHaveLength(0)
  })
})
