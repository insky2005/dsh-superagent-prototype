/** CNB activities as Triggers, plus the mention rule, Thread identity and web links. */
import { z } from 'zod'
import { key, type ChannelRef, type ThreadRef, type Trigger } from '../core/index.ts'

/** Stable Source id; also the key of its settings block and of its Policy part. */
export const SOURCE = 'cnb'
/** A mention is "@username" or "@username(显示名)"; the display name is decoration and may be absent. */
const MENTIONS = /@([A-Za-z0-9._-]+)(?:\([^)]*\))?/g
/** Web page of an Issue; CNB mirrors the API's /-/issues/<number> path. */
export const cnbPage = (repository: string, number: string): string => 'https://cnb.cool/' + repository + '/-/issues/' + number
/** Thread id of an Issue inside this repository; the repository lives in the Source config, so it is not part of the id. */
export const cnbThreadId = (number: string): string => 'issue:' + number
export const cnbThread = (number: string): ThreadRef => ({ source: SOURCE, id: cnbThreadId(number) })
/** Addresses carry the CLI because a reply must run as the agent's account, and deployment holds no CNB account. */
export const cnbChannel = (repository: string, number: string, cli: string, kind: 'issue' | 'pull' = 'issue'): ChannelRef =>
  ({ source: SOURCE, thread: SOURCE + ':' + (kind === 'pull' ? 'pull:' : 'issue:') + number,
    address: { repository, number, cli, kind } })
/** True when text names the agent; the username comparison is exact and case-insensitive, so @a.b never matches @a.bc. */
export function mentions(text: string, agent: string): boolean {
  const wanted = agent.toLowerCase()
  for (const match of text.matchAll(MENTIONS)) if (match[1]!.toLowerCase() === wanted) return true
  return false
}
export const ActivitySchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  actor: z.looseObject({ username: z.string(), nickname: z.string().nullish(), is_npc: z.boolean().nullish() }).nullish(),
  payload: z.unknown().nullish(),
  submitted_at: z.string().nullish(),
})
export type CnbActivity = z.infer<typeof ActivitySchema>
const CommentPayload = z.looseObject({ comment_id: z.string().nullish(), body: z.string().nullish() })
/** The Issue a Trigger belongs to, as the poll read it. */
export interface CnbIssue { number: string; title?: string }
export interface CnbAgent { repository: string; cli: string; agentUsername: string }
/** CNB writes a zero time on some activities, which sorts before every real timestamp. */
export const realTime = (value: string | null | undefined): string =>
  value && value > '1970' ? value : new Date().toISOString()
/**
 * Builds the Trigger of one "commented" activity. Other activity types (opened, closed, labels) are not mapped yet and
 * yield nothing, so the caller advances its cursor without inventing work.
 */
export function activityTrigger(activity: CnbActivity, issue: CnbIssue, agent: CnbAgent): Trigger | undefined {
  if (activity.type !== 'commented') return undefined
  const payload = CommentPayload.safeParse(activity.payload ?? {})
  const body = payload.success ? payload.data.body ?? '' : ''
  if (!body.trim()) return undefined
  const username = activity.actor?.username ?? ''
  // A single-account deployment (the agent shares the operator's CNB account) cannot tell itself apart by name, so the
  // agent's own replies are recognised by the marker the Channel appends; everything else counts as a person.
  if (username.toLowerCase() === agent.agentUsername.toLowerCase() && body.includes('dsh-superagent:')) return undefined
  return {
    id: key('cnb-comment', agent.repository, issue.number, activity.id),
    source: SOURCE,
    threads: [cnbThread(issue.number)],
    actor: { source: SOURCE, id: username },
    human: !activity.actor?.is_npc,
    at: realTime(activity.submitted_at),
    text: body,
    ...(mentions(body, agent.agentUsername) ? { addressed: 'mention' as const } : {}),
    channel: cnbChannel(agent.repository, issue.number, agent.cli),
    url: cnbPage(agent.repository, issue.number),
    meta: { number: issue.number, kind: 'issue-comment', title: issue.title ?? '',
      commentId: payload.success ? payload.data.comment_id ?? '' : '' },
  }
}

/** The Issue detail an 'opened' activity needs: CNB's activity payload carries neither title nor body. */
export interface CnbIssueDetail { number: string; title?: string; body?: string; created_at?: string }
/**
 * Builds the Trigger of an Issue's 'opened' activity, mirroring the GitHub source: the text is the title plus the body,
 * and only a mention in the body addresses the agent. An Issue the agent opened itself is not work.
 */
export function issueTrigger(activity: CnbActivity, issue: CnbIssueDetail, agent: CnbAgent): Trigger | undefined {
  if (activity.type !== 'opened') return undefined
  const username = activity.actor?.username ?? ''
  const body = issue.body ?? ''
  // A single-account deployment (agent and operator share one CNB account) cannot tell itself apart by name, so an
  // Issue the agent wrote is recognised by the marker its Channel appends; anything else counts as a person.
  if (username.toLowerCase() === agent.agentUsername.toLowerCase() && body.includes('dsh-superagent:')) return undefined
  return {
    id: key('cnb-issue', agent.repository, issue.number),
    source: SOURCE,
    threads: [cnbThread(issue.number)],
    actor: { source: SOURCE, id: username },
    human: !activity.actor?.is_npc,
    at: issue.created_at ?? realTime(activity.submitted_at),
    text: (issue.title ?? '') + '\n\n' + body,
    ...(mentions(body, agent.agentUsername) ? { addressed: 'mention' as const } : {}),
    channel: cnbChannel(agent.repository, issue.number, agent.cli),
    url: cnbPage(agent.repository, issue.number),
    meta: { number: issue.number, kind: 'issue', title: issue.title ?? '' },
  }
}
