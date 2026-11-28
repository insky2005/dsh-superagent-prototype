/** CNB outbound Channel: posts an Issue comment and keeps retries idempotent with an embedded marker. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink } from './kind.ts'
import { cnbRequest } from './cnb-read.ts'
import { cnbPullPage } from './cnb-pull.ts'
import { cnbPage } from './cnb-trigger.ts'

const CommentSchema = z.looseObject({ id: z.string(), body: z.string().nullish() })
/** A deleted or private Issue rejects replies for good; everything else is retried. */
const gone = (error: unknown): boolean => /404|410|not found|资源不存在/i.test(String(error))
/** Posts the reply once: a comment already carrying this message's marker means an earlier attempt succeeded. */
export async function sendCnb(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { repository, number, cli, kind } = message.channel.address
  if (!repository || !number || !cli) throw new Error('Missing CNB reply target')
  const marker = '<!-- dsh-superagent:' + message.id + ' -->'
  const comments = '/' + repository + '/-' + (kind === 'pull' ? '/pulls/' : '/issues/') + number + '/comments'
  try {
    const listed = z.array(CommentSchema).parse(await cnbRequest(host, cli, 'GET', comments + '?page_size=100'))
    if (listed.some(comment => (comment.body ?? '').includes(marker))) return 'sent'
    await cnbRequest(host, cli, 'POST', comments, { body: message.text + '\n\n' + marker })
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function cnbLink(address: Record<string, string>): ChannelLink {
  const number = address.number ?? ''
  const pull = address.kind === 'pull'
  return { url: address.repository ? pull ? cnbPullPage(address.repository, number) : cnbPage(address.repository, number) : '',
    label: { zh: pull ? 'CNB 合并请求 #' + number : 'CNB #' + number, en: pull ? 'CNB merge request #' + number : 'CNB #' + number } }
}
