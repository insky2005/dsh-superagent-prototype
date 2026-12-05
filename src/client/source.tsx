/** Source status view (health, filtered Triggers, dropped replies) and Source settings cards. */
import { useEffect, useState } from 'react'
import type { FieldSpec } from '../sources/kind.ts'
import { usePoll, type DroppedReply, type SourceStatusRow, type SourceView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, InfoTip, Input, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { sourceMark } from './marks.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { ConfigHistory, Fields, SourceField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { actorName, healthText, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { CheckSetupButton, Hint, LabelValue, LoadState, SetupMessage, StatusHead, When } from './widgets.tsx'

/** Scan-to-create setup shown on the DingTalk Source card: start a registration, show its QR, and poll it. */
function DingtalkSetup({ source }: { source: SourceView }) {
  const { t, call } = usePanel()
  const { reload } = useSettings()
  const [registration, setRegistration] = useState<{ registrationId: string; verificationUriComplete: string; userCode?: string; qr: string | null }>()
  const [status, setStatus] = useState<'idle' | 'waiting' | 'success' | 'failed' | 'expired'>('idle')
  const [file, setFile] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const connected = source.health.some(item => item.name === 'dingtalk' && item.state === 'ready')
  const [manual, setManual] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [binding, setBinding] = useState<{ code: string; expiresAt: string }>()
  const [bindState, setBindState] = useState<'idle' | 'waiting' | 'success' | 'expired'>('idle')
  const [boundName, setBoundName] = useState('')
  const [groupBinding, setGroupBinding] = useState<{ code: string; target: 'receive' | 'observe' }>()
  const [groupBindState, setGroupBindState] = useState<'idle' | 'waiting' | 'success' | 'expired'>('idle')
  const [boundGroup, setBoundGroup] = useState('')
  const [dwsLogin, setDwsLogin] = useState<{ loginId: string; url?: string; code?: string }>()
  const [dwsLoginState, setDwsLoginState] = useState<'idle' | 'waiting' | 'success' | 'failed'>('idle')
  const [dwsQr, setDwsQr] = useState<string | null>(null)
  const [dwsError, setDwsError] = useState('')
  const save = async () => {
    setBusy(true); setError('')
    try {
      const next = await call('POST sources/:id/dingtalk/credentials', { id: source.id, body: { clientId, clientSecret } })
      setFile(next.credentialsFile); setStatus('success'); setClientSecret(''); await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause)); setStatus('failed')
    } finally { setBusy(false) }
  }
  const startDwsLogin = async () => {
    setBusy(true); setDwsError(''); setDwsQr(null)
    try {
      const next = await call('POST sources/:id/dingtalk/observer/login', { id: source.id })
      setDwsLogin(next); setDwsLoginState('waiting')
    } catch (cause) {
      setDwsError(cause instanceof Error ? cause.message : String(cause)); setDwsLoginState('failed')
    } finally { setBusy(false) }
  }
  const startGroupBinding = async (target: 'receive' | 'observe') => {
    setBusy(true); setError('')
    try {
      const next = await call('POST sources/:id/dingtalk/group-binding', { id: source.id, body: { target } })
      setGroupBinding(next); setGroupBindState('waiting'); setBoundGroup('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause)); setGroupBindState('expired')
    } finally { setBusy(false) }
  }
  const startBinding = async () => {
    setBusy(true); setError('')
    try {
      const next = await call('POST sources/:id/dingtalk/binding', { id: source.id })
      setBinding(next); setBindState('waiting'); setBoundName('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause)); setBindState('expired')
    } finally { setBusy(false) }
  }
  const start = async () => {
    setBusy(true); setError(''); setFile(''); setStatus('idle')
    try {
      const next = await call('POST sources/:id/dingtalk/registration', { id: source.id })
      setRegistration(next); setStatus('waiting')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause)); setStatus('failed')
    } finally { setBusy(false) }
  }
  useEffect(() => {
    const id = registration?.registrationId
    if (!id || status !== 'waiting') return
    let active = true
    const timer = setInterval(async () => {
      try {
        const next = await call('GET sources/:id/dingtalk/registration/:registration', { id: source.id, registration: id })
        if (!active) return
        setStatus(next.status)
        if (next.error) setError(next.error)
        if (next.credentialsFile) setFile(next.credentialsFile)
        if (next.status === 'success') await reload()
      } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : String(cause)) }
    }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [registration?.registrationId, status, source.id, call, reload])
  useEffect(() => {
    if (dwsLoginState !== 'waiting' || !dwsLogin) return
    let active = true
    const timer = setInterval(async () => {
      try {
        const next = await call('GET sources/:id/dingtalk/observer/login/:login', { id: source.id, login: dwsLogin.loginId })
        if (!active) return
        setDwsLoginState(next.status)
        if (next.qr) setDwsQr(next.qr)
        if (next.url || next.code) setDwsLogin(current => current ? { ...current, ...next.url ? { url: next.url } : {}, ...next.code ? { code: next.code } : {} } : current)
        if (next.error) setDwsError(next.error)
        if (next.status === 'success') await reload()
      } catch (cause) { if (active) setDwsError(cause instanceof Error ? cause.message : String(cause)) }
    }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [dwsLoginState, dwsLogin?.loginId, source.id, call, reload])
  useEffect(() => {
    if (groupBindState !== 'waiting') return
    let active = true
    const timer = setInterval(async () => {
      try {
        const next = await call('GET sources/:id/dingtalk/group-binding', { id: source.id })
        if (!active) return
        setGroupBindState(next.status)
        if (next.group) setBoundGroup(next.group.name ?? next.group.conversationId)
        if (next.status === 'success') await reload()
      } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : String(cause)) }
    }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [groupBindState, source.id, call, reload])
  useEffect(() => {
    if (bindState !== 'waiting' || !binding) return
    let active = true
    const timer = setInterval(async () => {
      try {
        const next = await call('GET sources/:id/dingtalk/binding', { id: source.id })
        if (!active) return
        setBindState(next.status)
        if (next.actor) setBoundName(next.actor.name ?? next.actor.id)
        if (next.status === 'success') await reload()
      } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : String(cause)) }
    }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [bindState, binding?.code, source.id, call, reload])
  return <div className="dt-dingtalk-setup">
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span className="dt-card-title">{t('dingtalkSetupTitle')}</span>
        {connected && status !== 'waiting' && <Tag tone="success">{t('dingtalkSetupConnected')}</Tag>}
      </div>
      <div className="dt-row-buttons">
        <Button disabled={busy} onClick={() => setManual(!manual)}>{t('dingtalkManual')}</Button>
        <Button icon={<Icon name="plus" />} disabled={busy} onClick={() => void start()}>
          {status === 'idle' && !registration ? t('dingtalkSetupScan') : t('dingtalkSetupAgain')}
        </Button>
        <Button disabled={busy} onClick={() => void startBinding()}>{t('dingtalkBind')}</Button>
        <Button disabled={busy} onClick={() => void startGroupBinding('receive')}>{t('dingtalkBindReceive')}</Button>
        <Button disabled={busy} onClick={() => void startGroupBinding('observe')}>{t('dingtalkBindObserve')}</Button>
        <Button disabled={busy} onClick={() => void startDwsLogin()}>{t('dingtalkLogin')}</Button>
      </div>
    </div>
    {source.health.filter(item => item.name === 'account').map(item => <p key={item.name}
      className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>{healthText(t, item)}</p>)}
    {manual && <div className="dt-dingtalk-manual">
      <p className="dt-hint">{t('dingtalkManualHint')}</p>
      <Input value={clientId} onChange={event => setClientId(event.target.value)} placeholder={t('dingtalkClientId')} />
      <Input type="password" value={clientSecret} onChange={event => setClientSecret(event.target.value)} placeholder={t('dingtalkClientSecret')} />
      <Button disabled={busy || !clientId.trim() || !clientSecret.trim()} onClick={() => void save()}>{t('dingtalkSave')}</Button>
    </div>}
    {bindState !== 'idle' && <div className="dt-dingtalk-bind">
      {bindState === 'waiting' && binding && <>
        <p className="dt-hint">{t('dingtalkBindHint')}</p>
        <p className="dt-dingtalk-code">{t('dingtalkBindCode', { code: binding.code })}</p>
      </>}
      {bindState === 'success' && <p className="dt-hint">{t('dingtalkBindSuccess', { name: boundName })}</p>}
      {bindState === 'expired' && <p className="dt-error">{t('dingtalkBindExpired')}</p>}
    </div>}
    {groupBindState !== 'idle' && <div className="dt-dingtalk-bind">
      {groupBindState === 'waiting' && groupBinding && <>
        <p className="dt-hint">{t('dingtalkGroupBindHint')}</p>
        <p className="dt-dingtalk-code">{t('dingtalkGroupBindCode', { code: groupBinding.code })}</p>
      </>}
      {groupBindState === 'success' && <p className="dt-hint">{t('dingtalkGroupBindSuccess', { name: boundGroup })}</p>}
      {groupBindState === 'expired' && <p className="dt-error">{t('dingtalkGroupBindExpired')}</p>}
    </div>}
    {dwsLoginState !== 'idle' && <div className="dt-dingtalk-bind">
      {dwsLoginState === 'waiting' && <>
        <p className="dt-hint">{t('dingtalkLoginHint')}</p>
        {dwsQr && <pre className="dt-qr">{dwsQr}</pre>}
        {dwsLogin?.url && <p className="dt-hint"><a href={dwsLogin.url} target="_blank" rel="noreferrer">{dwsLogin.url}</a></p>}
        {dwsLogin?.code && <p className="dt-dingtalk-code">{t('dingtalkLoginCode', { code: dwsLogin.code })}</p>}
      </>}
      {dwsLoginState === 'success' && <p className="dt-hint">{t('dingtalkLoginSuccess')}</p>}
      {dwsLoginState === 'failed' && <p className="dt-error">{t('dingtalkLoginFailed', { error: dwsError || 'failed' })}</p>}
    </div>}

    {registration && status === 'waiting' && <>
      <p className="dt-hint">{t('dingtalkSetupWaiting')}</p>
      {registration.qr && <pre className="dt-qr">{registration.qr}</pre>}
      <p className="dt-hint"><a href={registration.verificationUriComplete} target="_blank" rel="noreferrer">{registration.verificationUriComplete}</a></p>
      {registration.userCode && <p className="dt-hint">{t('dingtalkSetupCode', { code: registration.userCode })}</p>}
      {error && <p className="dt-error">{t('dingtalkSetupNote', { error })}</p>}
    </>}
    {status === 'success' && <p className="dt-hint">{t('dingtalkSetupSuccess', { file })}</p>}
    {(status === 'failed' || status === 'expired') && <p className="dt-error">{t('dingtalkSetupFailed', { error: error || status })}</p>}
  </div>
}

function SourceCard({ source }: { source: SourceView }) {
  const { t, call } = usePanel()
  const { running } = usePanelData()
  const { reload } = useSettings()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const refreshLabels = async () => { const { added } = await call('POST sources/:id/labels',
    { id: source.id }); await reload(); return added }
  const draft = useBlockDraft(`source:${source.id}`, source.value, source.revision)
  const value = draft.value
  const { problem, value: saved } = source
  const changed = (key: string) => String(value.config[key] ?? '') !== String(saved.config[key] ?? '')
  // Saving a modified setup-sensitive field restarts dsh-superagent, interrupting running Assignments.
  const restarts = draft.dirty && source.restarts.some(changed)
  const description = localized(t, source.description)
  // Hide derived facts for unsaved field edits until the new value is saved.
  const field = (spec: FieldSpec) => <SourceField key={spec.key} field={spec} value={value.config[spec.key]} saved={saved.config[spec.key]}
    labels={source.labels}
    refreshLabels={refreshLabels} fact={spec.type === 'fact' || !changed(spec.key) ? source.facts[spec.key] : undefined}
    onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />
  const advanced = source.fields.filter(spec => spec.advanced)
  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>{description && <InfoTip text={description} />}
            {!source.installed && <Tag tone="warning">{t('sourceNotInstalled')}</Tag>}
          </div>
        </div>
        {source.installed && <Switch checked={value.enabled} onChange={enabled => draft.edit({ ...value, enabled })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />}
      </div>
      {problem && <div className="dt-row-buttons">
        <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p><CheckSetupButton />
      </div>}
      {!source.installed && <Hint>{t('sourceNotInstalledHint')}</Hint>}
      {source.installed && source.fields.filter(spec => !spec.advanced).map(field)}
      {source.installed && advanced.length > 0 && <DisclosureRow icon={<Icon name="settings" />} title={t('advanced')} open={advancedOpen}
        onToggle={() => setAdvancedOpen(!advancedOpen)}>
        <div className="dt-disclosure-body">{advanced.map(field)}</div>
      </DisclosureRow>}
    </Fields>
    {source.installed && source.id === 'dingtalk' && <DingtalkSetup source={source} />}
    <SaveBar {...draft} status={restarts && running > 0 ? t('restartInterrupts', { count: running }) : undefined}
      onDiscard={draft.discard} />
  </form>
}

export function SourceSettings({ focus }: { focus?: string }) {
  const { sources } = useSettings().settings
  useEffect(() => { if (focus) document.getElementById(`dt-source-${focus}`)?.scrollIntoView?.({ block: 'start' }) }, [focus])
  return <div className="dt-form">
    {sources.map(source => <SourceCard key={source.id} source={source} />)}
    <ConfigHistory blocks={['source:']} />
  </div>
}

function DroppedReplies({ items }: { items: DroppedReply[] }) {
  const { t, navigate } = usePanel()
  const [open, setOpen] = useState(false)
  // Link to the message's Ticket, or fall back to its Thread for messages queued before receipts recorded `ticketId`.
  const target = (item: DroppedReply): { route: Route; name: string } | undefined => item.ticket
    ? { route: { page: 'execution', id: item.ticket.id }, name: item.ticket.title }
    : item.thread ? { route: { page: 'trigger', id: item.thread }, name: t('term.thread') } : undefined
  return <DisclosureRow icon={<Icon name="dismiss" />} title={<>{t('sourceDroppedTitle')} <span
    className="dt-count">{items.length}</span></>} open={open}
    onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('sourceDroppedHint')}</Hint>
      <ul className="dt-list">{items.map(item => {
        const link = target(item)
        return <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
          <div className="dt-row-title dt-line">{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            <Tag tone="neutral">{reasonLabel(t, item.dropped.reason)}</Tag><When at={item.dropped.at} />
            {link && <button type="button" className="dt-textlink" onClick={() => navigate(link.route)}>{link.name}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}
function SourceRow({ source }: { source: SourceStatusRow }) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const [filteredOpen, setFilteredOpen] = useState(false)
  const { problem, dropped } = source
  const { dot, label: state } = sourceMark(t, source.state)
  const { received, filtered, lastAt } = source.stats
  // Omit healthy parts and suppress per-part notes when a setup problem already explains why the Source is stopped.
  const notes = source.enabled && !problem && !setup?.problem ? source.health.filter(item => item.state === 'error'
    || item.state === 'paused' || (source.id === 'dingtalk' && item.name === 'account')) : []
  return <li className="dt-row">
    <Dot state={dot} label={state} />
    <div className="dt-row-main">
      <div className="dt-row-title"><span className="dt-row-name">{localized(t, source.title)}</span><span className="dt-status-text"
        data-state={dot}>{state}</span></div>
      <div className="dt-row-meta">
        {received > 0 && <LabelValue label={t('sourceReceivedLabel')}
          value={received} />}{filtered > 0 && <LabelValue label={t('sourceFilteredLabel')} value={filtered} />}
        {lastAt && <LabelValue label={t('sourceLatestLabel')} value={when(lastAt, t('lang'))} />}
      </div>
      {problem && <p className="dt-error">
        <SetupMessage problem={problem} lead /> <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute('source', { source: source.id }))}>
          {t('sourceOpenSettings')}
        </button>
      </p>}
      {notes.map(item => <p key={item.name} className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>
        {valueLabel(t, 'health', item.name)}{t('labelSeparator')}<span className={item.code ? undefined : 'dt-mono'}>{healthText(t,
          item)}</span>
      </p>)}
      {source.filtered.length > 0 && <DisclosureRow icon={<Icon name="filter" />} title={t('sourceFilteredTitle')} open={filteredOpen}
        onToggle={() => setFilteredOpen(!filteredOpen)}>
        <div className="dt-disclosure-body">
          <ul className="dt-list">{source.filtered.map(item => <li key={item.id} className="dt-row"><Dot state="idle" /><div
            className="dt-row-main">
            <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview)
              || t('empty')}</div>
            <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reason)}</Tag><When at={item.at} /></div>
          </div></li>)}</ul>
        </div>
      </DisclosureRow>}
      {dropped.length > 0 && <DroppedReplies items={dropped} />}
    </div>
  </li>
}

export function SourceStatus() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error } = usePoll(() => call('GET sources'), [])
  // Global deployment setup problems halt all Sources and show at the top; Source-specific setup problems show on that Source's row.
  const elsewhere = setup?.problem?.place === 'deployment' ? setup.problem : undefined
  return <div className="dt-form">
    <StatusHead hint={t('sourceStatusIntro')} settings="source" />
    {elsewhere && <p className="dt-error">
      <SetupMessage problem={elsewhere} lead /> <button type="button" className="dt-textlink"
        onClick={() => navigate(setupPage(elsewhere.place))}>{t('setupFixLink')}</button>
    </p>}
    <LoadState error={error} loading={!data} />
    {data && <ul className="dt-list">{data.map(source => <SourceRow key={source.id} source={source} />)}</ul>}
  </div>
}
