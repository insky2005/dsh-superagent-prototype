/** CNB pull requests: the reviews a ticket's branch opened, and their comments as Triggers. */
import { z } from 'zod'
import { key, type ThreadRef, type Trigger } from '../core/index.ts'
import { SOURCE, cnbChannel, mentions, type CnbAgent, type CnbIssue } from './cnb-trigger.ts'

/** Web page of a merge request; CNB keeps the API's /-/pull/<number> shape. */
export const cnbPullPage = (repository: string, number: string): string => 'https://cnb.cool/' + repository + '/-/pull/' + number
/** Thread id of a pull request inside this repository. */
export const cnbPullThreadId = (number: string): string => 'pull:' + number
export const cnbPullThread = (number: string): ThreadRef => ({ source: SOURCE, id: cnbPullThreadId(number) })
export const PullSchema = z.looseObject({
  number: z.string(),
  title: z.string().nullish(),
  state: z.string().nullish(),
  body: z.string().nullish(),
  last_acted_at: z.string().nullish(),
  created_at: z.string().nullish(),
  author: z.looseObject({ username: z.string(), is_npc: z.boolean().nullish() }).nullish(),
  head: z.looseObject({ ref: z.string() }).nullish(),
  base: z.looseObject({ ref: z.string() }).nullish(),
  /** CNB answers `is_merged` and, for a merge, the time it happened; a closed request keeps only `closed_at`. */
  is_merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  updated_at: z.string().nullish(),
})
export type CnbPull = z.infer<typeof PullSchema>
export const PullCommentSchema = z.looseObject({
  id: z.string(), body: z.string().nullish(), created_at: z.string().nullish(), updated_at: z.string().nullish(),
  author: z.looseObject({ username: z.string(), nickname: z.string().nullish(), is_npc: z.boolean().nullish() }).nullish(),
})
export type CnbPullComment = z.infer<typeof PullCommentSchema>
/** The branch a ticket's work lives on; the plugin names it agent/<ticket>. */
export const AGENT_BRANCH = 'agent/'
/** The bare branch name: CNB answers the fully qualified ref in some responses and the bare form in others. */
const bare = (raw: string | null | undefined): string => {
  const ref = raw ?? ''
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}
/** The ticket name an agent branch carries, or undefined for a branch the deployment did not open. */
export function ticketOfBranch(raw: string | null | undefined): string | undefined {
  const ref = bare(raw)
  return ref.startsWith(AGENT_BRANCH) ? ref.slice(AGENT_BRANCH.length) : undefined
}
/** True for a pull request the agent opened: its head branch carries the ticket name. */
export const agentPull = (pull: CnbPull, name?: string): boolean => {
  const ref = bare(pull.head?.ref)
  return ref.startsWith(AGENT_BRANCH) && (name === undefined || ref.slice(AGENT_BRANCH.length) === name)
}
/** True once a merge request is no longer open, whichever field says so; the list endpoint only returns open ones. */
export const pullEnded = (pull: CnbPull): boolean => pull.is_merged === true || pull.state === 'merged' || pull.state === 'closed'
/** How a merge request ended and when, or undefined while it is still open. */
export function pullOutcome(pull: CnbPull): { outcome: 'merged' | 'closed'; at: string } | undefined {
  if (!pullEnded(pull)) return undefined
  const merged = pull.is_merged === true || pull.state === 'merged'
  return { outcome: merged ? 'merged' : 'closed', at: pull.merged_at || pull.closed_at || pull.updated_at || new Date().toISOString() }
}
/**
 * Builds the Trigger of one pull request comment. A review comment counts as a request only when it names the
 * agent, because the plugin reads every pull request it opened and would otherwise answer every remark.
 */
export function pullCommentTrigger(comment: CnbPullComment, pull: CnbPull, agent: CnbAgent): Trigger | undefined {
  const body = comment.body ?? ''
  if (!body.trim()) return undefined
  const username = comment.author?.username ?? ''
  // Same single-account rule as Issue comments: the agent's own replies carry the Channel's marker.
  if (username.toLowerCase() === agent.agentUsername.toLowerCase() && body.includes('dsh-superagent:')) return undefined
  return {
    id: key('cnb-pull-comment', agent.repository, pull.number, comment.id),
    source: SOURCE,
    threads: [cnbPullThread(pull.number)],
    actor: { source: SOURCE, id: username },
    human: !comment.author?.is_npc,
    at: comment.created_at ?? new Date().toISOString(),
    text: body,
    ...(mentions(body, agent.agentUsername) ? { addressed: 'mention' as const } : {}),
    channel: cnbChannel(agent.repository, pull.number, agent.cli, 'pull'),
    url: cnbPullPage(agent.repository, pull.number),
    meta: { number: pull.number, kind: 'pull-comment', title: pull.title ?? '', commentId: comment.id },
  }
}
/**
 * Builds the Trigger of a merge request opened by someone else: the text is the title plus the body, and a mention in
 * the body addresses the agent. A merge request the agent opened is its own work, recognised by the agent branch, so a
 * single-account deployment needs no name comparison.
 */
export function pullTrigger(pull: CnbPull, agent: CnbAgent): Trigger | undefined {
  if (agentPull(pull)) return undefined
  const body = pull.body ?? ''
  const username = pull.author?.username ?? ''
  return {
    id: key('cnb-pull', agent.repository, pull.number),
    source: SOURCE,
    threads: [cnbPullThread(pull.number)],
    actor: { source: SOURCE, id: username },
    human: !pull.author?.is_npc,
    at: pull.created_at ?? new Date().toISOString(),
    text: (pull.title ?? '') + '\n\n' + body,
    ...(mentions(body, agent.agentUsername) ? { addressed: 'mention' as const } : {}),
    channel: cnbChannel(agent.repository, pull.number, agent.cli, 'pull'),
    url: cnbPullPage(agent.repository, pull.number),
    meta: { number: pull.number, kind: 'pull', title: pull.title ?? '' },
  }
}
/** The Issue-shaped view a pull comment Trigger needs downstream (Thread describe, links). */
export const pullAsIssue = (pull: CnbPull): CnbIssue => ({ number: pull.number, title: pull.title ?? '' })
