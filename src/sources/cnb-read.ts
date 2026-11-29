/** CNB polling: Issue comments as Triggers, with a per-Issue activity cursor and health reporting. */
import { z } from 'zod'
import { threadKey } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { CnbConfig } from './cnb.ts'
import { PullCommentSchema, PullSchema, agentPull, cnbPullPage, cnbPullThread, pullCommentTrigger, pullOutcome, pullTrigger, ticketOfBranch,
  type CnbPull, type CnbPullComment } from './cnb-pull.ts'
import { ActivitySchema, SOURCE, activityTrigger, cnbPage, cnbThread, issueTrigger, type CnbActivity, type CnbAgent,
  type CnbIssueDetail } from './cnb-trigger.ts'
import { StatusSchema, branchCiTrigger, ciCounts, ciFact, ciFailures, ciSummary, type CiSnapshot } from './cnb-ci.ts'
import type { SourceContext } from './host.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'
import { pause } from './poll.ts'

/** Runs one CLI call of the form "cli METHOD path [json body]" and parses its JSON answer. */

export async function cnbRequest(host: Pick<SourceContext, 'commands'>, cli: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const serialized = body === undefined ? undefined : JSON.stringify(body)
  const args = serialized === undefined ? [method, path] : [method, path, serialized]
  return JSON.parse(await host.commands.run(cli, args)) as unknown
}
const IssueSchema = z.looseObject({ number: z.string(), title: z.string().nullish(), last_acted_at: z.string().nullish(), created_at: z.string().nullish() })
type CnbIssueRow = z.infer<typeof IssueSchema>
/**
 * Reads the Issues of one state that moved since the last round, most recently active first. A closed Issue still takes
 * comments, so the closed listing is read too rather than trusting the open one alone.
 */
async function readIssues(ctx: SourceContext, config: CnbConfig, since: string, state: 'open' | 'closed'): Promise<CnbIssueRow[]> {
  // `updated_time_begin` takes a date, so a closed read starts a day before the watermark and the exact time decides below.
  const begin = state === 'closed'
    ? '&updated_time_begin=' + new Date(Date.parse(since) - 86_400_000).toISOString().slice(0, 10) : ''
  const path = '/' + config.repository + '/-/issues?state=' + state + '&order_by=-last_acted_at&page_size=' + String(config.pageSize) + begin
  const rows = z.array(IssueSchema).parse(await cnbRequest(ctx, config.cli, 'GET', path))
  return rows.filter(issue => (issue.last_acted_at ?? issue.created_at ?? '') > since)
}
/** Reads what happened on one Issue after its cursor, and establishes that cursor on first sight without replaying history. */
async function readActivities(ctx: SourceContext, config: CnbConfig, issue: CnbIssueRow, since: string,
  deliverFirstSight: boolean): Promise<CnbActivity[]> {
  const cursorKey = KV.cnb.cursor(issue.number)
  const base = '/' + config.repository + '/-/issues/' + issue.number + '/activities'
  const known = ctx.state.get(cursorKey)
  if (known === undefined) {
    // First sight takes the newest activity as the baseline, so a fresh install never answers a conversation it never saw.
    // Anything that happened after the previous round is new work all the same — a new Issue's 'opened', or a comment on
    // an Issue first seen late — so each activity's own time decides. A first run (no watermark yet) stays a baseline.
    const seen = z.array(ActivitySchema).parse(await cnbRequest(ctx, config.cli, 'GET', base + '?page_size=10'))
    const id = seen.at(-1)?.id
    if (id) ctx.state.set(cursorKey, id)
    // CNB writes the zero time on 'opened', so that one takes the Issue's own creation as the time it happened.
    const fresh = (activity: CnbActivity): boolean => activity.type === 'opened'
      ? (issue.created_at ?? '') > since
      : (activity.submitted_at ?? '') > since
    return deliverFirstSight ? seen.filter(fresh) : []
  }
  return z.array(ActivitySchema).parse(await cnbRequest(ctx, config.cli, 'GET', base + '/latest/' + known))
}
/** Reads one Issue: an 'opened' activity carries no title or body, so its Trigger needs this read. */
async function readIssueDetail(ctx: SourceContext, config: CnbConfig, number: string): Promise<CnbIssueDetail> {
  const issue = IssueDetailSchema.parse(await cnbRequest(ctx, config.cli, 'GET',
    '/' + config.repository + '/-/issues/' + number))
  return { number: issue.number, title: issue.title ?? '', body: issue.body ?? '', created_at: issue.created_at ?? undefined }
}
/** The URL of a commit in the CNB web interface. */
const cnbCommit = (repository: string, sha: string): string => 'https://cnb.cool/' + repository + '/-/commit/' + sha
/**
 * Reads the configured branch's head and the statuses of that commit, and reports a change in the set of failing checks
 * once. The first read after the switch goes on establishes the baseline, so switching it on never reports the past.
 */
async function pollBranchCi(ctx: SourceContext, config: CnbConfig, signal: AbortSignal): Promise<number> {
  const branch = config.ciBranch
  const ref = z.looseObject({ commit: z.looseObject({ sha: z.string() }) }).parse(
    await cnbRequest(ctx, config.cli, 'GET', '/' + config.repository + '/-/branches/' + encodeURIComponent(branch)))
  const snapshot: CiSnapshot = { head: ref.commit.sha, statuses: z.array(StatusSchema).parse(
    await cnbRequest(ctx, config.cli, 'GET', '/' + config.repository + '/-/commits/' + ref.commit.sha + '/statuses')) }
  if (signal.aborted) return 0
  const previous = ctx.state.get(KV.cnb.branchCi)
  // A different branch (or the first read) has no history to compare with, so this read is the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Previous failures stand while checks still run, so a recovery is reported only once everything passes.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  let triggers = 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    ctx.threads.describe(threadKey({ source: SOURCE, id: 'ci:' + branch }),
      { label: 'CI on ' + branch, facts: { ci: ciFact(counts) } })
    await ctx.receive(branchCiTrigger(branch, snapshot.head, revision,
      ciSummary(snapshot, branch, '/' + config.repository + '/-/commits/' + snapshot.head + '/statuses'),
      cnbCommit(config.repository, snapshot.head)))
    triggers += 1
  }
  ctx.state.set(KV.cnb.branchCi, { branch, sha: snapshot.head, failures: now, revision })
  return triggers
}
/** What one poll round read and produced, for the health line the panel shows. */
export interface Round { issues: number; pulls: number; triggers: number; ended: number }
/** One poll round: deliver each new activity of each moved Issue, then advance the cursors. */
export async function pollRound(ctx: SourceContext, config: CnbConfig, signal: AbortSignal): Promise<Round> {
  const watermark = ctx.state.get(KV.cnb.since)
  const since = watermark ?? new Date(0).toISOString()
  const started = new Date().toISOString()
  const agent: CnbAgent = { repository: config.repository, cli: config.cli, agentUsername: config.agentUsername }
  const issues = await readIssues(ctx, config, since, 'open')
  let triggers = await deliverIssues(ctx, config, issues, since, watermark !== undefined, agent, signal)
  if (signal.aborted) return { issues: issues.length, pulls: 0, triggers, ended: 0 }
  const pulls = await pollPulls(ctx, config, agent, since, watermark !== undefined, signal)
  triggers += pulls.triggers
  // A closed Issue drops out of the open listing but still takes comments, so the closed ones are read as well.
  const closed = (await readIssues(ctx, config, since, 'closed')).filter(issue => !issues.some(open => open.number === issue.number))
  triggers += await deliverIssues(ctx, config, closed, since, watermark !== undefined, agent, signal)
  if (config.observeCi) triggers += await pollBranchCi(ctx, config, signal)
  ctx.state.set(KV.cnb.since, started)
  return { issues: issues.length + closed.length, pulls: pulls.count, triggers, ended: pulls.ended }
}
/** Delivers the new activities of each moved Issue, advancing its cursor, and returns how many Triggers it produced. */
async function deliverIssues(ctx: SourceContext, config: CnbConfig, issues: readonly CnbIssueRow[], since: string,
  deliverFirstSight: boolean, agent: CnbAgent, signal: AbortSignal): Promise<number> {
  let triggers = 0
  for (const issue of issues) {
    if (signal.aborted) return triggers
    ctx.threads.describe(threadKey(cnbThread(issue.number)), { label: '#' + issue.number + ' ' + (issue.title ?? ''),
      url: cnbPage(config.repository, issue.number) })
    const activities = await readActivities(ctx, config, issue, since, deliverFirstSight)
    let highest = ''
    let detail: CnbIssueDetail | undefined
    for (const activity of activities) {
      if (activity.id > highest) highest = activity.id
      // 'opened' carries no title or body, so read the Issue itself the first time this round needs it.
      if (activity.type === 'opened') detail ??= await readIssueDetail(ctx, config, issue.number)
      const trigger = activity.type === 'opened'
        ? issueTrigger(activity, detail!, agent)
        : activityTrigger(activity, { number: issue.number, title: issue.title ?? '' }, agent)
      if (!trigger) continue
      await ctx.receive(trigger)
      triggers += 1
    }
    if (highest) ctx.state.set(KV.cnb.cursor(issue.number), highest)
  }
  return triggers
}
/** Polls the Source until aborted; reports readiness, waiting for settings, or consecutive failures as source health. */
export async function watchCnb(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<CnbConfig>(SOURCE)
    const at = new Date().toISOString()
    if (!config || !ctx.configured() || !config.repository || !config.cli || !config.agentUsername) {
      ctx.report('cnb', { state: 'paused', detail: 'Waiting for the CNB source settings', at })
    } else {
      try {
        const round = await pollRound(ctx, config, signal)
        failures = 0
        ctx.report('cnb', { state: 'ready',
          detail: 'reads ' + config.repository + ' every ' + config.pollSeconds + 's; ' + round.issues + ' issue(s), ' + round.pulls + ' pull(s), '
            + round.triggers + ' trigger(s)' + (round.ended ? ', ' + round.ended + ' ended' : ''), at })
      } catch (error) {
        failures += 1
        ctx.report('cnb', { state: failures >= 2 ? 'error' : 'starting', detail: failures + ' failed polls; last: ' + String(error), at })
      }
    }
    await pause((config ? config.pollSeconds : 60) * 1000, signal)
  }
}

const CommentSchema = z.looseObject({
  id: z.string(), body: z.string().nullish(), created_at: z.string().nullish(),
  author: z.looseObject({ username: z.string(), nickname: z.string().nullish(), is_npc: z.boolean().nullish() }).nullish(),
})
const IssueDetailSchema = z.looseObject({ number: z.string(), title: z.string().nullish(), body: z.string().nullish(),
  created_at: z.string().nullish(), author: z.looseObject({ username: z.string() }).nullish() })
/** Normalizes one page of Issue comments; the Issue itself is the topic root. */
const messagesOf = (comments: readonly z.infer<typeof CommentSchema>[], repository: string, number: string): ContextMessage[] =>
  comments.map(comment => ({ id: comment.id, from: comment.author?.username ?? '', at: comment.created_at ?? '',
    text: comment.body ?? '', ...(comment.author?.is_npc ? { bot: true as const } : {}), url: cnbPage(repository, number) }))
/** Bounded reader of an Issue: its root is the Issue title and body, its messages are the comments. */
export const cnbThreadContext: ThreadContext<CnbConfig> = {
  messageId: trigger => String(trigger.meta.commentId ?? trigger.id),
  read: async (commands, trigger, part, cursor, config) => {
    const number = String(trigger.meta.number ?? '')
    const host = { commands }
    const path = '/' + config.repository + '/-/issues/' + number
    if (part === 'root') {
      const issue = IssueDetailSchema.parse(await cnbRequest(host, config.cli, 'GET', path))
      const message: ContextMessage = { id: 'issue:' + number, from: issue.author?.username ?? '', at: trigger.at,
        text: (issue.title ?? '') + '\n\n' + (issue.body ?? ''), url: cnbPage(config.repository, number) }
      return { messages: [message], body: { status: 'issue', title: issue.title ?? '', messages: [message] }, status: 'issue' }
    }
    const page = Number(cursor ?? '1') || 1
    const comments = z.array(CommentSchema).parse(await cnbRequest(host, config.cli, 'GET',
      path + '/comments?page_size=100&page=' + String(page)))
    const messages = messagesOf(comments, config.repository, number)
    return { messages, ...(comments.length === 100 ? { next: String(page + 1) } : {}),
      body: { status: 'issue_comments', page, messages } }
  },
}

/**
 * Reads the open pull requests the agent opened, newest activity first. With `all`, every open pull request is read
 * instead, because the Source receives the repository's merge requests and comments too.
 */
async function readPulls(ctx: SourceContext, config: CnbConfig, all: boolean): Promise<CnbPull[]> {
  const rows = z.array(PullSchema).parse(await cnbRequest(ctx, config.cli, 'GET',
    '/' + config.repository + '/-/pulls?state=open&order_by=-updated_at&page_size=' + String(config.pageSize)))
  return all ? rows : rows.filter(pull => agentPull(pull))
}
/**
 * Comments after this pull's cursor. Unlike Issues, a first sight delivers every comment: Triggers are content-keyed,
 * so the engine drops a repeat, and a review remark that predates the first poll is still worth answering.
 */
async function readPullComments(ctx: SourceContext, config: CnbConfig, number: string): Promise<CnbPullComment[]> {
  const cursorKey = KV.cnb.cursor('pull:' + number)
  const known = ctx.state.get(cursorKey)
  const rows = z.array(PullCommentSchema).parse(await cnbRequest(ctx, config.cli, 'GET',
    '/' + config.repository + '/-/pulls/' + number + '/comments?page_size=100'))
  const ordered = [...rows].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
  const fresh = known === undefined ? ordered : ordered.filter(comment => (comment.created_at ?? '') > known)
  const newest = ordered.at(-1)?.created_at
  if (newest) ctx.state.set(cursorKey, newest)
  return fresh
}
/** Reads one merge request: the list only returns open ones, so its end needs this read. */
async function readPullDetail(ctx: SourceContext, config: CnbConfig, number: string): Promise<CnbPull> {
  return PullSchema.parse(await cnbRequest(ctx, config.cli, 'GET', '/' + config.repository + '/-/pulls/' + number))
}
/**
 * Binds a merge request the deployment opened to the one open ticket whose name its branch carries, so the merge or
 * close of that request — not a report — ends the ticket, as it does on GitHub.
 */
function bindPulls(ctx: SourceContext, pulls: readonly CnbPull[]): void {
  const open = ctx.tickets.open()
  for (const pull of pulls) {
    const name = ticketOfBranch(pull.head?.ref)
    if (!name) continue
    const candidates = open.filter(ticket => ticket.execution?.name === name)
    if (candidates.length !== 1) continue
    const [ticket] = candidates
    const thread = threadKey(cnbPullThread(pull.number))
    const follows = ticket!.follows ?? []
    // A ticket that already follows another open merge request keeps it; only an absent or closed follow is bound.
    if (follows.some(item => !item.closed && item.thread !== thread)) continue
    const follow = follows.find(item => item.thread === thread)
    if (follow && !follow.closed) continue
    ctx.tickets.bindThread(ticket!.id, cnbPullThread(pull.number), true)
  }
}
/**
 * Reports the merge or close of each merge request the deployment had open in the previous round. Reading the request
 * itself, rather than watching it disappear, tells a merge from a close and supplies the time it happened.
 */
async function closePulls(ctx: SourceContext, config: CnbConfig, open: readonly CnbPull[],
  signal: AbortSignal): Promise<{ ended: number; kept: string[] }> {
  const known = ctx.state.get(KV.cnb.openPulls) ?? []
  const kept: string[] = []
  let ended = 0
  for (const number of known) {
    if (signal.aborted) return { ended, kept }
    if (open.some(pull => pull.number === number)) continue
    const outcome = pullOutcome(await readPullDetail(ctx, config, number))
    // A request that is still open was reopened, or missed by the list; it stays known and nothing ends.
    if (!outcome) { kept.push(number); continue }
    ctx.tickets.threadClosed(cnbPullThread(number), outcome.outcome, outcome.at)
    ended += 1
  }
  return { ended, kept }
}
/**
 * Delivers a merge request someone else opened since the previous round, and the new comments of every pull request
 * read, advancing their cursors. A first run reads no history: without a watermark there is nothing 'since'.
 */
async function pollPulls(ctx: SourceContext, config: CnbConfig, agent: CnbAgent, since: string, deliverFirstSight: boolean,
  signal: AbortSignal): Promise<{ count: number; triggers: number; ended: number }> {
  // Someone else's merge request is only read when the Source receives the repository's merge requests or comments.
  const pulls = await readPulls(ctx, config, config.observePulls || config.observeComments)
  let triggers = 0
  let seen = 0
  for (const pull of pulls) {
    if (signal.aborted) return { count: seen, triggers, ended: 0 }
    // This pull's own cursor decides whether it moved: a comment that arrived before the previous round must still
    // be delivered, which a global watermark would have dropped.
    const cursor = ctx.state.get(KV.cnb.cursor('pull:' + pull.number))
    if (cursor !== undefined && (pull.last_acted_at ?? '') <= cursor) continue
    seen += 1
    ctx.threads.describe(threadKey(cnbPullThread(pull.number)), { label: 'MR #' + pull.number + ' ' + (pull.title ?? ''),
      url: cnbPullPage(config.repository, pull.number) })
    // A merge request opened after the previous round is a request of its own; its ID is content-keyed, so a second
    // read of the same pull request is dropped by the engine.
    if (deliverFirstSight && config.observePulls && (pull.created_at ?? '') > since) {
      const opened = pullTrigger(pull, agent)
      if (opened) {
        await ctx.receive(opened)
        triggers += 1
      }
    }
    for (const comment of await readPullComments(ctx, config, pull.number)) {
      const trigger = pullCommentTrigger(comment, pull, agent)
      if (!trigger) continue
      await ctx.receive(trigger)
      triggers += 1
    }
  }
  // Only the branches this deployment opened are tracked, so flipping a switch never reports someone else's request.
  const own = pulls.filter(pull => agentPull(pull))
  bindPulls(ctx, own)
  const closing = await closePulls(ctx, config, own, signal)
  // A round cut short by a stop forgets nothing: the next one reads the same requests again.
  if (signal.aborted) return { count: seen, triggers, ended: closing.ended }
  ctx.state.set(KV.cnb.openPulls, [...new Set([...own.map(pull => pull.number), ...closing.kept])])
  return { count: seen, triggers, ended: closing.ended }
}
