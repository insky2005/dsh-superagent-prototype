import { describe, expect, it } from 'vitest'
import { activityTrigger, cnbChannel, cnbPage, cnbThread, cnbThreadId, issueTrigger, mentions } from '../src/sources/cnb-trigger.ts'
import { cnbKind } from '../src/sources/cnb.ts'
import { cnbThreadContext, pollRound, retryDelay } from '../src/sources/cnb-read.ts'
import { agentPull, cnbPullPage, cnbPullThread, cnbPullThreadId, pullCommentTrigger, pullTrigger } from '../src/sources/cnb-pull.ts'
import { ciCounts, ciFailures, ciSummary, pullCiTrigger, snapshotOf, type CiSnapshot } from '../src/sources/cnb-ci.ts'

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

describe('CNB merge requests', () => {
  const openedBy = (username: string, extra: Record<string, unknown> = {}) => ({ number: '8', title: '新的README', body: '说明', state: 'open',
    created_at: '2026-11-28T17:02:00Z', last_acted_at: '2026-11-28T17:02:00Z',
    author: { username, is_npc: false }, head: { ref: 'refs/heads/feature/readme' }, ...extra })

  it('turns a merge request someone else opened into a Trigger carrying the title and the body', () => {
    const trigger = pullTrigger(openedBy('someone.else'), agent)!
    expect(trigger.threads).toEqual([{ source: 'cnb', id: 'pull:8' }])
    expect(trigger.text).toContain('新的README')
    expect(trigger.text).toContain('说明')
    expect(trigger.meta).toMatchObject({ number: '8', kind: 'pull' })
    expect(trigger.channel?.address).toEqual({ repository: 'group/sub/repo', number: '8', cli: 'cnb-agent', kind: 'pull' })
    expect(trigger.addressed).toBeUndefined()
  })

  it('addresses the agent only when the body mentions it', () => {
    expect(pullTrigger(openedBy('someone.else', { body: '@hongqing.liu(刘洪青) 帮忙看看' }), agent)!.addressed).toBe('mention')
  })

  it('is silent about the merge requests the agent opened itself', () => {
    expect(pullTrigger(openedBy('someone.else', { head: { ref: 'refs/heads/agent/readme-title' } }), agent)).toBeUndefined()
  })

  it('receives merge requests and comments only with their switches on', () => {
    const config = { ...agent, observeIssues: false, observePulls: false, observeComments: false } as never
    expect(cnbKind.scope!({ meta: { kind: 'pull' } }, config)).toEqual({ listened: true, observed: false, row: 'pull' })
    expect(cnbKind.scope!({ meta: { kind: 'pull' } }, { ...config, observePulls: true } as never))
      .toEqual({ listened: true, observed: true, row: 'pull' })
    expect(cnbKind.scope!({ meta: { kind: 'issue-comment' } }, config)).toEqual({ listened: true, observed: false, row: 'issue-comment' })
    expect(cnbKind.scope!({ meta: { kind: 'pull-comment' } }, { ...config, observeComments: true } as never))
      .toEqual({ listened: true, observed: true, row: 'pull-comment' })
  })

  it('shows a row for every receiving scope, and configurable cells only where the Source receives', () => {
    const off = cnbKind.policy!.rows!({})
    expect(off.map(row => row.id)).toEqual(['issue', 'pull', 'issue-comment', 'pull-comment', 'ci'])
    // Every comment and Issue row takes a mention even when closed; the CI row has no sender at all.
    expect(off.slice(0, 4).every(row => !row.cells.listedUnaddressed && !row.cells.unlistedUnaddressed && row.cells.unlistedAddressed)).toBe(true)
    const on = cnbKind.policy!.rows!({ observePulls: true, observeComments: true })
    expect(on.find(row => row.id === 'pull')!.cells).toEqual({ listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true })
    expect(on.find(row => row.id === 'pull-comment')!.note).toEqual({ zh: '全部', en: 'All' })
    // CI has no sender: only the cell of a sender off the list applies, and it is configurable once the switch is on.
    expect(off.find(row => row.id === 'ci')).toEqual({ id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' },
      note: { zh: '不接收', en: 'Not received' }, cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false } })
    expect(cnbKind.policy!.rows!({ observeCi: true }).find(row => row.id === 'ci')!.cells.unlistedUnaddressed).toBe(true)
  })

  it('finds an Issue or a merge request Thread by its number', () => {
    expect(cnbKind.find!('#7').threads).toEqual(['cnb:issue:7', 'cnb:pull:7'])
    expect(cnbKind.find!('https://cnb.cool/group/sub/repo/-/pull/7').threads).toEqual(['cnb:issue:7', 'cnb:pull:7'])
    expect(cnbKind.find!('README').threads).toEqual([])
  })
})

describe('CNB new merge requests', () => {
  const base = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const pull = { number: '8', title: '新的README', body: '说明', state: 'open', created_at: '2026-11-28T17:02:00Z',
    last_acted_at: '2026-11-28T17:02:00Z', author: { username: 'someone.else', is_npc: false }, head: { ref: 'refs/heads/feature/readme' } }
  /** Runs one round over the poll's reads in call order: Issues, then the pull requests and the comments of each. */
  const round = async (answers: unknown[], received: unknown[], since: string | undefined, config: Record<string, unknown>) => {
    const stored = new Map<string, string>()
    if (since !== undefined) stored.set('cnb-since', since)
    const ctx = {
      state: { get: (key: string) => stored.get(key), set: (key: string, value: string) => stored.set(key, value) },
      commands: { run: async () => JSON.stringify(answers.shift() ?? []) },
      threads: { describe: () => {} },
      receive: async (trigger: unknown) => { received.push(trigger) },
      tickets: { open: () => [], bindThread: () => {}, threadClosed: () => {} },
      config: () => config,
      configured: () => true,
    }
    return pollRound(ctx as never, config as never, new AbortController().signal)
  }

  it('delivers a merge request opened since the previous round once the switch is on', async () => {
    const received: Array<{ meta: Record<string, unknown>; text: string }> = []
    const done = await round([[], [pull], []], received as unknown[], '2026-11-28T17:01:00Z', { ...base, observePulls: true })
    expect(done.triggers).toBe(1)
    expect(received[0]!.meta.kind).toBe('pull')
    expect(received[0]!.text).toContain('新的README')
  })

  it('reads no history on a first run and stays off without the switch', async () => {
    const first: unknown[] = []
    expect((await round([[], [pull], []], first, undefined, { ...base, observePulls: true })).triggers).toBe(0)
    expect(first).toHaveLength(0)
    const off: unknown[] = []
    expect((await round([[], [pull], []], off, '2026-11-28T17:01:00Z', base)).triggers).toBe(0)
    expect(off).toHaveLength(0)
  })

  it('reads the comments of a merge request someone else opened when comments are received', async () => {
    const received: Array<{ meta: Record<string, unknown>; text: string }> = []
    const comment = { id: 'c1', body: '这里缩进不对', created_at: '2026-11-28T17:03:00Z', author: { username: 'someone.else', is_npc: false } }
    const done = await round([[], [pull], [comment], { sha: pull.head.ref, statuses: [] }], received as unknown[], '2026-11-28T17:01:00Z', { ...base, observeComments: true })
    expect(done.triggers).toBe(1)
    expect(received[0]!.meta.kind).toBe('pull-comment')
    expect(received[0]!.text).toBe('这里缩进不对')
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
      tickets: { open: () => [], bindThread: () => {}, threadClosed: () => {} },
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

  it('delivers the new comment on an Issue that was closed, which the open listing no longer returns', async () => {
    const received: Array<{ meta: Record<string, unknown>; text: string; addressed?: string }> = []
    const ctx = context([
      [],
      [],
      [{ number: '5', title: '关掉的', created_at: '2026-11-20T00:00:00Z', last_acted_at: '2026-11-28T16:30:00Z' }],
      [{ ...commented('21', '@hongqing.liu(刘洪青) 已经关了还问一句'), submitted_at: '2026-11-28T16:30:00Z' }],
    ], received as unknown[], '2026-11-28T16:24:00Z')
    const round = await pollRound(ctx as never, config as never, new AbortController().signal)
    expect(round.triggers).toBe(1)
    expect(received[0]!.meta).toMatchObject({ number: '5', kind: 'issue-comment' })
    expect(received[0]!.addressed).toBe('mention')
  })

  it('delivers a comment that arrived after the watermark on an Issue first seen with an old history', async () => {
    const received: Array<{ text: string }> = []
    const ctx = context([
      [{ number: '4', title: '老 issue', created_at: '2026-11-01T00:00:00Z', last_acted_at: '2026-11-28T16:25:00Z' }],
      [{ ...commented('22', '刚刚又说了一句'), submitted_at: '2026-11-28T16:25:00Z' }],
      [],
      [],
    ], received as unknown[], '2026-11-28T16:24:00Z')
    const round = await pollRound(ctx as never, config as never, new AbortController().signal)
    expect(round.triggers).toBe(1)
    expect(received[0]!.text).toBe('刚刚又说了一句')
  })

  it('drops an older Issue whose cursor is first seen, because nothing on it happened since the watermark', async () => {
    const received: unknown[] = []
    const ctx = context([
      [{ number: '4', title: '老 issue', created_at: '2026-11-01T00:00:00Z', last_acted_at: '2026-11-28T16:25:00Z' }],
      [{ ...openedActivity, id: '10', submitted_at: '2026-11-01T00:00:00Z' }],
      [],
    ], received, '2026-11-28T16:24:00Z')
    const round = await pollRound(ctx as never, config as never, new AbortController().signal)
    expect(round.triggers).toBe(0)
    expect(received).toHaveLength(0)
  })
})

describe('CNB merge request lifecycle', () => {
  const base = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const own = (extra: Record<string, unknown> = {}) => ({ number: '9', title: 'MR', body: '', state: 'open',
    created_at: '2026-11-28T18:00:00Z', last_acted_at: '2026-11-28T18:00:00Z',
    author: { username: 'hongqing.liu', is_npc: false }, head: { ref: 'refs/heads/agent/readme-title' }, ...extra })
  /** Runs one round with the merge requests that were open before it, and records what the Source told the tickets. */
  const round = async (answers: unknown[], known?: string[], tickets: unknown[] = []) => {
    const stored = new Map<string, unknown>()
    stored.set('cnb-since', '2026-11-28T17:59:00Z')
    if (known) stored.set('cnb-open-pulls', known)
    const bound: Array<{ id: string; thread: unknown; own: boolean }> = []
    const closed: Array<{ thread: unknown; outcome: string; at: string }> = []
    const ctx = {
      state: { get: (key: string) => stored.get(key), set: (key: string, value: unknown) => stored.set(key, value) },
      commands: { run: async () => JSON.stringify(answers.shift() ?? []) },
      threads: { describe: () => {} },
      receive: async () => {},
      tickets: { open: () => tickets, bindThread: (id: string, thread: unknown, isOwn: boolean) => { bound.push({ id, thread, own: isOwn }) },
        threadClosed: (thread: unknown, outcome: string, at: string) => { closed.push({ thread, outcome, at }) } },
      config: () => base,
      configured: () => true,
    }
    const done = await pollRound(ctx as never, base as never, new AbortController().signal)
    return { done, bound, closed, stored }
  }

  it('binds a merge request the deployment opened to the ticket whose branch carries its name', async () => {
    const ticket = { id: 't1', execution: { name: 'readme-title' }, follows: [] }
    const { bound, stored } = await round([[], [own()], []], undefined, [ticket])
    expect(bound).toEqual([{ id: 't1', thread: { source: 'cnb', id: 'pull:9' }, own: true }])
    expect(stored.get('cnb-open-pulls')).toEqual(['9'])
  })

  it('leaves a ticket that follows another open merge request alone, and binds nothing when two tickets share the name', async () => {
    const busy = { id: 't1', execution: { name: 'readme-title' }, follows: [{ thread: 'cnb:pull:8', own: true }] }
    expect((await round([[], [own()], []], undefined, [busy])).bound).toEqual([])
    const twins = [{ id: 'a', execution: { name: 'readme-title' }, follows: [] }, { id: 'b', execution: { name: 'readme-title' }, follows: [] }]
    expect((await round([[], [own()], []], undefined, twins)).bound).toEqual([])
  })

  it('ends the thread of a merge request merged since the previous round', async () => {
    const merged = own({ state: 'closed', is_merged: true, merged_at: '2026-11-28T18:10:00Z' })
    const { closed, stored } = await round([[], [], merged], ['9'])
    expect(closed).toEqual([{ thread: { source: 'cnb', id: 'pull:9' }, outcome: 'merged', at: '2026-11-28T18:10:00Z' }])
    // The request is no longer open, so it drops out of the tracked list.
    expect(stored.get('cnb-open-pulls')).toEqual([])
  })

  it('ends a merge request closed without merging as closed, and never twice', async () => {
    const shut = own({ state: 'closed', closed_at: '2026-11-28T18:12:00Z' })
    const { closed } = await round([[], [], shut, []], ['9'])
    expect(closed).toEqual([{ thread: { source: 'cnb', id: 'pull:9' }, outcome: 'closed', at: '2026-11-28T18:12:00Z' }])
    // Nothing was open before this round, so the same read reports nothing.
    const again = await round([[], [], []])
    expect(again.closed).toEqual([])
  })

  it('keeps a merge request that is still open known, and a reopened one ends nothing', async () => {
    // The list request answered without it, so its own read decides: it is open, so it stays tracked for a later round.
    const kept = await round([[], [], own({ state: 'open' })], ['9'])
    expect(kept.closed).toEqual([])
    expect(kept.stored.get('cnb-open-pulls')).toEqual(['9'])
  })
})

describe('CNB default branch CI', () => {
  const base = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    observePulls: false, observeComments: false, observeCi: true, ciBranch: 'main', tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const snapshot = (states: Array<[string, string]>): CiSnapshot =>
    ({ head: '3851ef4ebb39116a1fe1d50a470f74217142c619', statuses: states.map(([name, state]) => ({ name, state })) })

  it('tells a failure from a pass and from a check still running', () => {
    const runs = snapshot([['build', 'success'], ['lint', 'failure'], ['deploy', 'pending']])
    expect(ciFailures(runs)).toEqual(['lint'])
    expect(ciCounts(runs)).toEqual({ failed: 1, running: 1 })
    expect(ciSummary(runs, 'main', '/read')).toContain('CI failed 1/3 on main at 3851ef4: lint; 1 still running')
    expect(ciSummary(snapshot([['build', 'success']]), 'main', '/read')).toContain('CI passed 1/1')
    // A state CNB adds later counts as running rather than as a pass.
    expect(ciCounts(snapshot([['build', 'queued_v2']]))).toEqual({ failed: 0, running: 1 })
  })

  /** Runs one round over a stub whose state outlives the round, as the Source's does. */
  const harness = () => {
    const stored = new Map<string, unknown>()
    const received: Array<{ meta: Record<string, unknown>; text: string }> = []
    const run = async (statuses: unknown[]) => {
      const answers: unknown[] = [[], [], [], { commit: { sha: '3851ef4ebb39116a1fe1d50a470f74217142c619' } }, statuses]
      const ctx = {
        state: { get: (key: string) => stored.get(key), set: (key: string, value: unknown) => stored.set(key, value) },
        commands: { run: async () => JSON.stringify(answers.shift() ?? []) },
        threads: { describe: () => {} },
        receive: async (trigger: unknown) => { received.push(trigger as never) },
        tickets: { open: () => [], bindThread: () => {}, threadClosed: () => {} },
        config: () => base,
        configured: () => true,
      }
      return pollRound(ctx as never, base as never, new AbortController().signal)
    }
    return { run, received, stored }
  }

  it('stays quiet on the first read, reports a new failure, and reports the recovery once', async () => {
    const { run, received, stored } = harness()
    // The first read is the baseline: switching CI on never reports the past.
    expect((await run([{ name: 'build', state: 'success' }])).triggers).toBe(0)
    expect((await run([{ name: 'build', state: 'failure' }])).triggers).toBe(1)
    expect(received[0]!.meta).toMatchObject({ ci: true, branch: 'main', revision: 1 })
    expect(received[0]!.text).toContain('CI failed 1/1 on main at 3851ef4: build')
    // The same failure read again reports nothing.
    expect((await run([{ name: 'build', state: 'failure' }])).triggers).toBe(0)
    expect((await run([{ name: 'build', state: 'success' }])).triggers).toBe(1)
    expect(received[1]!.meta.revision).toBe(2)
    expect(received[1]!.text).toContain('CI passed 1/1')
    expect(stored.get('cnb-branch-ci')).toMatchObject({ branch: 'main', failures: [], revision: 2 })
  })

  it('holds the previous failure while other checks still run, so a recovery waits for every check', async () => {
    const { run, received } = harness()
    await run([{ name: 'build', state: 'failure' }])
    expect((await run([{ name: 'build', state: 'failure' }, { name: 'lint', state: 'pending' }])).triggers).toBe(0)
    // Everything now passes, which is a change from the retained failure.
    expect((await run([{ name: 'build', state: 'success' }, { name: 'lint', state: 'success' }])).triggers).toBe(1)
    expect(received[0]!.text).toContain('CI passed 2/2')
  })
})

describe('CNB failure isolation', () => {
  const config = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    observePulls: false, observeComments: false, observeCi: false, ciBranch: 'main', tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const issue = (number: string, acted = '2026-11-28T18:00:00Z') => ({ number, title: '#' + number, created_at: '2026-11-01T00:00:00Z',
    last_acted_at: acted })
  /** A SourceContext stub whose answers may be an Error, which that read then fails with. */
  const run = async (answers: unknown[], stored = new Map<string, unknown>(), overrides: Record<string, unknown> = {}) => {
    const current = { ...config, ...overrides }
    stored.set('cnb-since', stored.get('cnb-since') ?? '2026-11-28T17:00:00Z')
    const received: unknown[] = []
    const ctx = {
      state: { get: (key: string) => stored.get(key), set: (key: string, value: unknown) => stored.set(key, value) },
      commands: { run: async () => {
        const next = answers.shift()
        if (next instanceof Error) throw next
        return JSON.stringify(next ?? [])
      } },
      threads: { describe: () => {} },
      receive: async (trigger: unknown) => { received.push(trigger) },
      tickets: { open: () => [], bindThread: () => {}, threadClosed: () => {} },
      config: () => current,
      configured: () => true,
    }
    const round = await pollRound(ctx as never, current as never, new AbortController().signal)
    return { round, received, stored }
  }

  it('delivers the other Issues of a round when one of them cannot be read, and advances the watermark', async () => {
    const { round, received, stored } = await run([
      [issue('1'), issue('2')],
      new Error('activities of #1 are unreadable'),
      [commented('30', '@hongqing.liu(刘洪青) 改 README', { submitted_at: '2026-11-28T18:00:30Z' })],
      [],
      [],
    ])
    expect(round.failed).toHaveLength(1)
    expect(round.failed[0]).toContain('#1')
    expect(round.triggers).toBe(1)
    expect(received).toHaveLength(1)
    // The watermark moved on: a broken record never freezes the whole Source.
    expect(String(stored.get('cnb-since')) > '2026-11-28T17:00:00Z').toBe(true)
  })

  it('stops failing the Source over one item after five rounds, and says so instead', async () => {
    const stored = new Map<string, unknown>()
    const answers = () => [[issue('1', '2099-01-01T00:00:00Z')], new Error('unreadable'), [], []]
    for (let round = 1; round <= 4; round += 1) {
      const done = await run(answers(), stored)
      expect(done.round.failed).toHaveLength(1)
      expect(done.round.unreadable).toHaveLength(0)
    }
    const done = await run(answers(), stored)
    expect(done.round.failed).toHaveLength(0)
    expect(done.round.unreadable[0]).toContain('#1')
  })

  it('reads further pages while a page is full and its oldest Issue is still new', async () => {
    const { round } = await run([
      [issue('1', '2026-11-28T18:05:00Z'), issue('2', '2026-11-28T18:04:00Z')],
      [issue('3', '2026-11-28T18:03:00Z')],
    ], new Map([['cnb-since', '2026-11-28T18:00:00Z']]), { pageSize: 2 })
    expect(round.issues).toBe(3)
  })
})

describe('CNB retry delay', () => {
  it('keeps the interval while polls succeed and backs off while they fail, never past an hour', () => {
    expect(retryDelay(0, 60)).toBe(60)
    expect(retryDelay(1, 60)).toBe(120)
    expect(retryDelay(2, 60)).toBe(240)
    expect(retryDelay(9, 60)).toBe(960)
    expect(retryDelay(9, 600)).toBe(3600)
  })
})

describe('CNB merge request CI', () => {
  const base = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    observePulls: false, observeComments: false, observeCi: false, ciBranch: 'main', tokenFile: '', pollSeconds: 60, pageSize: 100 }
  const pull = { number: '9', title: 'MR', body: '', state: 'open', created_at: '2026-11-28T18:00:00Z',
    last_acted_at: '2099-01-01T00:00:00Z', author: { username: 'hongqing.liu', is_npc: false },
    head: { ref: 'refs/heads/agent/readme-title', sha: 'a28b048' } }

  it('replies in the merge request it belongs to', () => {
    const trigger = pullCiTrigger('group/sub/repo', 'cnb', '9', 2, 'CI failed 1/1 on MR #9 at a28b048: build', 'https://cnb.cool/x')
    expect(trigger.threads).toEqual([{ source: 'cnb', id: 'pull:9' }])
    expect(trigger.channel?.address).toEqual({ repository: 'group/sub/repo', number: '9', cli: 'cnb', kind: 'pull' })
    expect(trigger.human).toBe(false)
    expect(trigger.meta).toEqual({ number: '9', kind: 'pull', ci: true, revision: 2 })
  })

  it('fingerprints the same set however CNB orders it', () => {
    const one = snapshotOf('a28b048', [{ name: 'build', state: 'success' }, { name: 'lint', state: 'failure' }])
    const other = snapshotOf('a28b048', [{ name: 'lint', state: 'failure' }, { name: 'build', state: 'success' }])
    expect(JSON.stringify(one)).toBe(JSON.stringify(other))
  })

  /** Runs rounds over a stub whose state outlives them, answering Issues, pulls, comments and the pull's checks. */
  const harness = () => {
    const stored = new Map<string, unknown>([['cnb-since', '2026-11-28T17:00:00Z']])
    const received: Array<{ meta: Record<string, unknown>; text: string }> = []
    const run = async (statuses: unknown[]) => {
      const answers: unknown[] = [[], [pull], [], { sha: 'a28b048', statuses }, []]
      const ctx = {
        state: { get: (key: string) => stored.get(key), set: (key: string, value: unknown) => stored.set(key, value) },
        commands: { run: async () => JSON.stringify(answers.shift() ?? []) },
        threads: { describe: () => {} },
        receive: async (trigger: unknown) => { received.push(trigger as never) },
        tickets: { open: () => [], bindThread: () => {}, threadClosed: () => {} },
        config: () => base,
        configured: () => true,
      }
      return pollRound(ctx as never, base as never, new AbortController().signal)
    }
    return { run, received, stored }
  }

  it('stays quiet on the baseline, reports a change, and never repeats an unchanged set', async () => {
    const { run, received, stored } = harness()
    // The first read of a merge request establishes its baseline, whatever the pipeline already said.
    expect((await run([{ name: 'build', state: 'failure' }])).triggers).toBe(0)
    expect(received).toHaveLength(0)
    expect((await run([{ name: 'build', state: 'success' }])).triggers).toBe(1)
    expect(received[0]!.text).toContain('CI passed 1/1 on MR #9')
    expect(received[0]!.meta).toMatchObject({ ci: true, kind: 'pull', revision: 1 })
    expect((await run([{ name: 'build', state: 'success' }])).triggers).toBe(0)
    expect((await run([{ name: 'build', state: 'pending' }])).triggers).toBe(1)
    expect(stored.get('cnb-pull-ci:9')).toMatchObject({ revision: 2 })
  })
})

describe('CNB alignment with GitHub', () => {
  const config = { repository: 'group/sub/repo', cli: 'cnb', agentUsername: 'hongqing.liu', observeIssues: false,
    observePulls: false, observeComments: false, observeCi: true, ciBranch: 'main', tokenFile: '', pollSeconds: 60, pageSize: 100 }

  it('gives a merge request checks no receiving scope, so they never make a candidate of their own', () => {
    expect(cnbKind.scope!({ meta: { ci: true, branch: 'main', sha: 'abc', revision: 1 } }, config))
      .toEqual({ listened: true, observed: true, row: 'ci' })
    expect(cnbKind.scope!({ meta: { ci: true, number: '9', kind: 'pull', revision: 1 } }, config))
      .toEqual({ listened: true, observed: false })
  })

  it('names the agent account a ticket commits as, as GitHub names its own', () => {
    const values = cnbKind.environment!.values({ deployment: undefined, config, trigger: undefined } as never)
    expect(values).toMatchObject({ DSH_SUPERAGENT_CNB_REPO: 'group/sub/repo', DSH_SUPERAGENT_CNB_ACCOUNT: 'hongqing.liu' })
  })
})
