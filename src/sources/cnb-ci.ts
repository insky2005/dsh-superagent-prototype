/** CNB commit statuses: what a branch's head reports about its pipeline, and how a change becomes a Trigger. */
import { z } from 'zod'
import { key, type ThreadFact, type Trigger } from '../core/index.ts'
import { cnbPullThread } from './cnb-pull.ts'
import { SOURCE, cnbChannel } from './cnb-trigger.ts'

/** One status check of a commit; CNB names it in `context` or `name` and reports how it went in `state`. */
export const StatusSchema = z.looseObject({
  state: z.string().nullish(),
  context: z.string().nullish(),
  name: z.string().nullish(),
  description: z.string().nullish(),
  target_url: z.string().nullish(),
  url: z.string().nullish(),
})
export type CnbStatus = z.infer<typeof StatusSchema>
/** The states that end a check badly; success, neutral and skipped do not. */
const FAILING = new Set(['failure', 'failed', 'error', 'timed_out', 'cancelled', 'canceled', 'action_required', 'startup_failure'])
/** The states that end a check well. Anything else is still running, including a state CNB adds later. */
const PASSING = new Set(['success', 'passed', 'neutral', 'skipped'])
const stateOf = (status: CnbStatus): string => (status.state ?? '').toLowerCase()
/** The check's name, which a summary lists and a failure set compares. */
export const statusName = (status: CnbStatus): string => status.name || status.context || 'CI'
export const statusFailed = (status: CnbStatus): boolean => FAILING.has(stateOf(status))
export const statusRunning = (status: CnbStatus): boolean => !statusFailed(status) && !PASSING.has(stateOf(status))
/** The statuses of one commit, which is what a branch's CI is reported from. */
export interface CiSnapshot { head: string; statuses: CnbStatus[] }
/** What a merge request's status read answers: the head commit it read and the checks reported for it. */
export const PullStatusesSchema = z.looseObject({ sha: z.string().nullish(), state: z.string().nullish(),
  statuses: z.array(StatusSchema).nullish() })
/** A snapshot with its checks ordered, so the same set always fingerprints the same way. */
export function snapshotOf(head: string, statuses: readonly CnbStatus[]): CiSnapshot {
  const order = (status: CnbStatus): string => statusName(status) + ':' + (status.state ?? '')
  return { head, statuses: [...statuses].sort((a, b) => order(a).localeCompare(order(b))) }
}
export function ciCounts(snapshot: CiSnapshot): { failed: number; running: number } {
  return { failed: snapshot.statuses.filter(statusFailed).length, running: snapshot.statuses.filter(statusRunning).length }
}
/** The names of the failing checks, sorted, which is the fingerprint a change is detected on. */
export const ciFailures = (snapshot: CiSnapshot): string[] => snapshot.statuses.filter(statusFailed).map(statusName).sort()
const names = (list: string[]): string => list.slice(0, 5).join(', ') + (list.length > 5 ? `, and ${list.length - 5} more` : '')
/** One line a person reads: what passed, what failed, what still runs, and where. */
export function ciSummary(snapshot: CiSnapshot, where: string, read: string): string {
  const total = snapshot.statuses.length
  const failed = snapshot.statuses.filter(statusFailed).map(statusName)
  const running = snapshot.statuses.filter(statusRunning).map(statusName)
  const at = `on ${where} at ${snapshot.head.slice(0, 7)}`
  const still = running.length ? `; ${running.length} still running` : ''
  const line = failed.length ? `CI failed ${failed.length}/${total} ${at}: ${names(failed)}${still}`
    : running.length ? `CI running ${running.length}/${total} ${at}: ${names(running)}`
      : `CI passed ${total}/${total} ${at}`
  return `${line}\nRead ${read} for every check.`
}
/** The fact a Thread shows for the default branch's CI. */
export function ciFact(counts: { failed: number; running: number }): ThreadFact {
  if (counts.failed) return { label: { zh: 'CI 失败', en: 'CI failed' }, value: String(counts.failed), problem: true }
  if (counts.running) return { label: { zh: 'CI 进行中', en: 'CI running' }, value: String(counts.running) }
  return { label: 'CI', value: { zh: '通过', en: 'passed' } }
}
/**
 * Builds a Trigger for a change in the default branch's failing checks. It has no sender and no channel: nobody asked,
 * and there is no conversation to answer in, so the admission table's `ci` row decides whether it becomes a candidate.
 */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('cnb-ci', branch, String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: 'ci:' + branch }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary, url,
    meta: { ci: true, branch, sha, revision } }
}
/**
 * Builds a Trigger for a change in a ticket's own merge request's checks. Unlike the default branch, this one has a
 * conversation: the merge request, where the failing pipeline is the reviewer's business, so a reply goes there.
 */
export function pullCiTrigger(repository: string, cli: string, number: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('cnb-ci', 'pull:' + number, String(revision)), source: SOURCE, threads: [cnbPullThread(number)],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary,
    channel: cnbChannel(repository, number, cli, 'pull'), url, meta: { number, kind: 'pull', ci: true, revision } }
}
