/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  /**
   * CNB Source: the ISO time of the last completed poll round, the highest activity id read per Issue number, and the
   * merge requests opened by the deployment that were still open at the end of that round.
   */
  cnb: { since: record<string>('cnb-since'), cursor: family<string, [issue: string]>('cnb-cursor:'),
    openPulls: record<string[]>('cnb-open-pulls'),
    /** The branch and failing checks of the last CI read, and how many changes were reported, so a repeat stays quiet. */
    branchCi: record<{ branch: string; sha?: string; failures: string[]; revision: number }>('cnb-branch-ci'),
    /** Consecutive failed reads of one item (an Issue, a merge request, the CI), so a permanently broken item stops failing the Source. */
    itemFailure: family<number, [item: string]>('cnb-item-failure:'),
    /** Per merge request: the fingerprint of its last CI read, and how many changes were reported. */
    pullCi: family<{ fingerprint: string; revision: number }, [number: string]>('cnb-pull-ci:') },
  /** DingTalk Source: content fingerprints already received (the gateway redelivers), and outbound messages already sent. */
  dingtalk: { seen: record<Record<string, number>>('dingtalk-seen'), sent: record<Record<string, string>>('dingtalk-sent'),
    /** The pending one-time code that lets the next private message bind its sender, and the sender once bound. */
    bind: record<{ code: string; expiresAt: number; actor?: { id: string; name?: string }; boundAt?: string }>('dingtalk-bind'),
    /** The pending code an allowed person sends while mentioning the bot in a group, and the group once bound. */
    groupBind: record<{ code: string; expiresAt: number; target: 'receive' | 'observe';
      group?: { conversationId: string; name?: string }; boundAt?: string }>('dingtalk-group-bind'),
    /** A timestamp changed after a panel dws login, so the running observer restarts without waiting for backoff. */
    observerKick: record<number>('dingtalk-observer-kick'),
    /** Observer senders' openDingTalkId to their staff userId, so group and direct messages name one person. */
    openIds: record<Record<string, string>>('dingtalk-open-ids'),
    /** Numbered topics per group, created by an @mention carrying `#N`; messages with the same number share their Thread. */
    topics: record<Record<string, { conversationId: string; number: string; title: string; createdBy: string; createdAt: string }>>('dingtalk-topics'),
    /** Auto-learned openDingTalkId of the bot itself, so the observer drops its own replies even without the manual field. */
    botOpenId: record<string>('dingtalk-bot-open-id'),
    /** The bot's display name, learned from its own observer messages, so `@Name #1` can be recognized exactly. */
    botName: record<string>('dingtalk-bot-name'),
    /** The enterprise a robot callback came from; compared with the dws profile to warn about a mismatched scan/login. */
    appCorp: record<{ id: string; at: string }>('dingtalk-app-corp'),
    /** Last strict-mode usage hint per group, so an unnumbered @mention gets help without spamming. */
    strictHint: record<Record<string, number>>('dingtalk-strict-hint') },
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
