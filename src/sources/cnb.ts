/** CNB source kind definition and Cordis plugin entry: mentions of the agent in this repository's Issue comments. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { threadKey } from '../core/index.ts'
import { cnbLink, sendCnb } from './cnb-channel.ts'
import { cnbPullThread } from './cnb-pull.ts'
import { cnbThreadContext, watchCnb } from './cnb-read.ts'
import { cnbThread, SOURCE } from './cnb-trigger.ts'
import { sourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'

export { SOURCE, cnbPage, cnbThread, cnbThreadId, mentions } from './cnb-trigger.ts'
const Username = /^[A-Za-z0-9._-]+$/
const CnbConfigSchema = z.object({
  /** 'group/sub/repo' as the CNB web address shows it after the host. */
  repository: z.string().trim().regex(/^(([A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*)$/, 'group/repo').default(''),
  /** Reads and writes CNB as the agent's account: taked as '<cli> <method> <path> [json body]' and answers JSON. */
  cli: z.string().trim().default(''),
  /** The agent's CNB username; a comment addresses the agent by naming it after '@'. */
  agentUsername: z.string().trim().regex(/^([A-Za-z0-9._-]*)$/, 'username').default(''),
  /** Receive Issues opened without a mention; the Policy's admission table decides whether they become candidates. */
  observeIssues: z.boolean().default(false),
  /** Receive merge requests opened without a mention, and comments on merge requests the agent did not open. */
  observePulls: z.boolean().default(false),
  /** Receive comments that do not mention the agent, on Issues and merge requests alike. */
  observeComments: z.boolean().default(false),
  /** Receive the default branch's CI: a change in its failing checks arrives as a Trigger. */
  observeCi: z.boolean().default(false),
  /** The branch whose CI is read; CNB does not report a repository's default branch, so the operator names it. */
  ciBranch: z.string().trim().default('main'),
  /** PAT file the worker git credential helper reads to push; empty leaves pushes to the operator's own git setup. */
  tokenFile: z.string().trim().default(''),
  pollSeconds: z.number().int().min(30).max(3600).default(60),
  /** Consecutive failed polls before the Source reports an error; a single interruption is retried quietly. */
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  pageSize: z.number().int().min(1).max(100).default(100),
}).strict()
export type CnbConfig = z.infer<typeof CnbConfigSchema>
/** The admission row a Trigger belongs to; an older Trigger without a kind is an Issue comment, the first kind there was. */
const ROW_OF = { issue: 'issue', pull: 'pull', 'issue-comment': 'issue-comment', 'pull-comment': 'pull-comment', ci: 'ci' } as const
type Row = keyof typeof ROW_OF
function rowOf(meta: Record<string, unknown>): Row | undefined {
  // CI is recognised by its own flag rather than a kind. Only the default branch's CI is a receiving scope: a merge
  // request's checks reach the ticket that follows that request, never a candidate of their own, as on GitHub.
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  const kind = String(meta.kind ?? '')
  return kind in ROW_OF ? ROW_OF[kind as Row] : 'issue-comment'
}
/** The switch that decides whether a row's events are received without addressing the agent. */
const OBSERVED = { issue: 'observeIssues', pull: 'observePulls', 'issue-comment': 'observeComments', 'pull-comment': 'observeComments',
  ci: 'observeCi' } as const
export const cnbKind: SourceKind<CnbConfig> = {
  kind: SOURCE,
  title: { zh: 'CNB', en: 'CNB' },
  description: { zh: '接收这个仓库里 Issue 和合并请求中 @ 智能体的消息，并在原处回话；打开对应的开关后，新 Issue、新合并请求和不 @ 的评论也会收到，由策略的接收表决定是否成为候选。', en: "Receives comments that mention the agent in this repository's Issues and merge requests, and replies in place; with the matching switches on, new Issues, new merge requests and unaddressed comments are received too, and the Policy table decides whether they become candidates." },
  schema: CnbConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '([A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写成 CNB 网页地址里主机之后的那一段，例如 group/sub/repo。只接收这个仓库的 Issue 评论。', en: 'The part of the CNB web address after the host, such as group/sub/repo. Only this repository\'s Issue comments are received.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 CNB CLI', en: 'Agent CNB CLI' },
      hint: { zh: '命令名或绝对路径。它按 <命令> <METHOD> <路径> [JSON 正文] 调用并打印 JSON，内部用只能访问这个仓库的令牌。保存后重启 dsh-superagent。', en: 'A command name or absolute path, called as <command> <METHOD> <path> [JSON body] and printing JSON; it uses a token limited to this repository. Saving restarts dsh-superagent.' } },
    { key: 'agentUsername', type: 'text', pattern: '[A-Za-z0-9._-]+', label: { zh: '智能体的用户名', en: 'Agent username' },
      hint: { zh: '这个账号在 CNB 上的用户名。评论里写成 @用户名(显示名) 即视为 @ 了智能体。', en: 'The agent account\'s CNB username. A comment naming it as @username(display name) addresses the agent.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新合并请求', en: 'Receive new merge requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新合并请求也会收到，别人开的合并请求上的评论也会读；由策略的接收表决定是否成为候选。', en: 'New merge requests that do not mention the agent are received too, and comments on merge requests someone else opened are read; the Policy table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和合并请求上没有 @ 智能体的评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments on Issues and merge requests that do not mention the agent are received too, and the Policy table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。CNB 没有 webhook，所以按轮询读分支头的提交状态。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy table decides whether they become candidates. CNB has no webhook, so the statuses of the branch head are polled.' } },
    { key: 'ciBranch', type: 'text', advanced: true, pattern: '[A-Za-z0-9._/\\-]+', label: { zh: '默认分支', en: 'Default branch' },
      hint: { zh: '读哪个分支的 CI。CNB 不回报仓库的默认分支，所以这里要写清楚（通常是 main）。', en: 'The branch whose CI is read. CNB does not report a repository default branch, so name it here; usually main.' } },
    { key: 'tokenFile', type: 'text', advanced: true, label: { zh: 'PAT 文件（worker 推送用）', en: 'PAT file (worker pushes)' },
      hint: { zh: '只含令牌的文件绝对路径。worker 的 git 用它向 cnb.cool 认证，推送就不再依赖操作者的钥匙串；留空则沿用操作者自己的 git 配置。', en: 'Absolute path of a file holding only the token. A worker git uses it for cnb.cool so pushes no longer depend on the operator keychain; empty leaves the operator git setup in charge.' } },
    { key: 'pollSeconds', type: 'number', min: 30, max: 3600, advanced: true, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: 'CNB 没有 webhook，所以按这个间隔轮询。连续失败时会自动退避，最长 1 小时。', en: 'CNB has no webhook, so it is polled at this interval. Consecutive failures back off, up to an hour.' } },
    { key: 'failuresBeforeError', type: 'number', min: 1, max: 20, advanced: true, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时重试，不必报告。单个 Issue 读失败不会拖住整轮，见健康信息。', en: 'A single interruption is retried on the next poll and need not be reported. One unreadable Issue never holds a whole round back; its health says so.' } },
    { key: 'pageSize', type: 'number', min: 1, max: 100, advanced: true, label: { zh: '每页数量', en: 'Items per page' },
      hint: { zh: '每轮读取的 Issue 或活动条数。', en: 'Issues or activities read per page.' } },
  ],
  health: ['cnb'],
  // One repository, so every Trigger the kind produces belongs to its single receiving scope. A row's switch decides
  // whether events of that row are received without addressing the agent; otherwise only a mention reaches the gate.
  scope: (input, config) => {
    const row = rowOf(input.meta)
    return row === undefined ? { listened: true, observed: false } : { listened: true, observed: config[OBSERVED[row]], row }
  },
  // `#7` or the page of an Issue or a merge request names either Thread, because CNB numbers them apart.
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /cnb\.cool\/.+\/-\/(?:issues|pull)\/(\d+)/.exec(query))?.[1]
    return { threads: number ? [threadKey(cnbThread(number)), threadKey(cnbPullThread(number))] : [], terms: [] }
  },
  // Replies go to the Issue the request came from; the address carries the CLI that must run as the agent's account.
  channel: { send: sendCnb, link: cnbLink },
  // Assessments read the Issue body and its comments, so "改上面那个" has something to point at.
  threadContext: cnbThreadContext,
  policy: {
    unnamed: { person: { zh: 'CNB 用户', en: 'CNB user' }, bot: { zh: 'CNB 机器人', en: 'CNB bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(Username), name: z.string().trim().max(100).optional() }).strict())
        .refine(list => new Set(list.map(entry => entry.id)).size === list.length, 'Duplicate usernames').default([]),
      bots: z.array(z.object({ id: z.string().regex(Username), name: z.string().trim().max(100).optional() }).strict())
        .refine(list => new Set(list.map(entry => entry.id)).size === list.length, 'Duplicate bot usernames').optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 CNB 用户', en: 'CNB users who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '用户名', en: 'Username' }, pattern: '[A-Za-z0-9._-]+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
      { key: 'bots', type: 'rows', label: { zh: '消息可以成为候选的机器人', en: 'Bots whose messages may become candidates' },
        hint: { zh: '名单里的机器人（author.is_npc 为真）发的评论成为推断的候选；它们不能发起明确的请求，也不能停止工单。', en: 'Comments of a bot on this list (author.is_npc) become inferred candidates; they never make an explicit request or stop a ticket.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '用户名', en: 'Username' }, pattern: '[A-Za-z0-9._-]+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的用户在 Issue 或合并请求里 @ 智能体，是明确的请求，不需要配置。', en: 'A user on the list who mentions the agent in an Issue or a merge request makes an explicit request; that needs no setting.' },
    // Mirrors GitHub: a row is received on a mention, or for every sender once that row's switch is on. Only a cell the
    // Source actually receives is configurable; the rest stay unreachable, so the table never promises a message it drops.
    rows: stored => {
      const config = CnbConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: 'Mentions only' }
      const row = (id: keyof typeof OBSERVED, label: Localized) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issue', { zh: '新 Issue', en: 'New Issues' }), row('pull', { zh: '新合并请求', en: 'New merge requests' }),
        row('issue-comment', { zh: 'Issue 评论', en: 'Issue comments' }),
        row('pull-comment', { zh: '合并请求评论', en: 'Merge request comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' },
          note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_CNB_REPO', description: { zh: 'CNB 仓库，形如 group/sub/repo', en: 'The CNB repository, as group/sub/repo' } },
      { key: 'DSH_SUPERAGENT_CNB_ACCOUNT', description: { zh: '智能体的 CNB 用户名。评论以它出现，提交也署它；请求里写明作者时按请求里的作者提交', en: "The agent's CNB username. Comments appear as it and commits are authored as it, unless a request names another author" } },
      { key: 'DSH_SUPERAGENT_CNB_NUMBER', description: { zh: '接下工单的 Issue 编号；工单不是从 CNB 来的时为空', en: 'The Issue number that started the ticket; empty when the ticket did not start on CNB' } },
    ],
    values: ({ config, trigger }) => ({
      DSH_SUPERAGENT_CNB_REPO: config.repository,
      DSH_SUPERAGENT_CNB_ACCOUNT: config.agentUsername,
      DSH_SUPERAGENT_CNB_NUMBER: trigger?.source === SOURCE ? String(trigger.meta.number ?? '') : '',
    }),
  },
  facts: (): Record<string, Localized | string> => ({}),
}

export const name = 'dsh-superagent-cnb'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(cnbKind), 'cnb: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, cnbKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so the polling loop reports failures as source health instead.
    const running = watchCnb(source, controller.signal)
      .catch((error: unknown) => { source.report('cnb', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
