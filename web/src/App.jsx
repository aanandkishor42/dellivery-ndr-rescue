import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Routes, Route, Link } from 'react-router-dom'
import { api } from './api.js'
import { displayCollected } from './opsFields.js'
import {
  LANGS, REASONS, actionLabel, dayToIso, describeDetail, eventLabel, humanize,
  langLabel, reasonLabel, statusLabel, statusTone, suggestions,
} from './labels.js'

function fmt(iso) {
  if (!iso) return '-'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
}
function time(iso) {
  const d = new Date(iso || Date.now())
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
const mins = (v, d = 1) => (v === null || v === undefined ? '-' : `${Number(v).toFixed(d)} min`)
const num = (v, digits = 1) => (v === null || v === undefined ? '-' : Number(v).toFixed(digits))

function Pill({ tone = 'quiet', children }) { return <span className={`pill ${tone}`}>{children}</span> }
function Status({ value }) { return <Pill tone={statusTone(value)}>{statusLabel(value)}</Pill> }

function useInterval(fn, ms, enabled = true) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    if (!enabled) return
    const id = setInterval(() => ref.current(), ms)
    return () => clearInterval(id)
  }, [ms, enabled])
}

/** Keeps a scroll area at the newest message when the count changes. */
function useStickToBottom(key) {
  const ref = useRef(null)
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [key])
  return ref
}

function TopBar({ here, children }) {
  return (
    <header className="bar">
      <Link className="brand" to="/">Dellivery <span>NDR Rescue</span></Link>
      <nav>
        <Link className={here === 'chat' ? 'on' : ''} to="/chat">Chat demo</Link>
        <Link className={here === 'ops' ? 'on' : ''} to="/ops">Ops console</Link>
        {children}
      </nav>
    </header>
  )
}

/* ---------------------------------------------------------------- Ops */

function OpsLogin({ onLoggedIn }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function submit(e) {
    e.preventDefault()
    setLoading(true); setError('')
    try {
      const data = await api('/api/ops/login', { method: 'POST', body: JSON.stringify({ username, password }) })
      onLoggedIn(data.user || username)
    } catch (err) { setError(err.message) } finally { setLoading(false) }
  }
  return (
    <form className="login card" onSubmit={submit}>
      <h1>Ops console</h1>
      <p className="muted">Sign in to watch and take over rescue conversations. The demo login is in the project README.</p>
      <label>Username<input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} /></label>
      <label>Password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label>
      <button disabled={loading || !username || !password}>{loading ? 'Signing in…' : 'Sign in'}</button>
      {error && <div className="error" role="alert">{error}</div>}
    </form>
  )
}

function Metric({ label, value, note, big }) {
  return <div className={`metric ${big ? 'big' : ''}`}><div className="k">{label}</div><div className="v">{value}</div>{note && <div className="muted">{note}</div>}</div>
}

function MetricsPanel() {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [m, setM] = useState(null)
  const [error, setError] = useState('')
  async function load() {
    try {
      const params = new URLSearchParams()
      if (from) params.set('dateFrom', dayToIso(from))
      if (to) params.set('dateTo', dayToIso(to, true))
      const data = await api('/api/ops/metrics?' + params.toString())
      setM(data.metrics); setError('')
    } catch (e) { setError(e.message) }
  }
  useEffect(() => { load() }, [from, to])
  useInterval(load, 15000)
  return (
    <section className="card">
      <div className="head">
        <h2>Results</h2>
        <div className="row">
          <label className="inline">From<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="inline">To<input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
        </div>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {m && (
        <>
          <div className="metrics main">
            <Metric big label="Rescued" value={`${num(m.rescuedPct)}%`} note={`${m.rescuedCount} of ${m.contacted} contacted`} />
            <Metric big label="Cost per rescue" value={m.costPerRescuedShipmentInr == null ? '-' : `₹${num(m.costPerRescuedShipmentInr, 2)}`} note={`LLM cost only · total ₹${num(m.totalCostInr, 2)}`} />
            <Metric big label="Median time to resolve" value={mins(m.medianTimeToResolveMinutes)} note={`average ${mins(m.avgTimeToResolveMinutes)}`} />
            <Metric big label="Contacted within 30 min" value={`${num(m.contactRateWithin30MinPct)}%`} note="low here: sandbox dates are old" />
          </div>
          <div className="metrics">
            <Metric label="Contacted" value={m.contacted} />
            <Metric label="Resolved" value={m.resolved} />
            <Metric label="Opted out" value={m.optOuts} />
            <Metric label="With ops team" value={m.handedOver} />
            <Metric label="Failed attempt to chat" value={mins(m.medianAttemptToCreateDelayMinutes, 0)} />
            <Metric label="Tokens used" value={(m.tokenUsage?.totalTokens ?? 0).toLocaleString()} />
          </div>
        </>
      )}
    </section>
  )
}

const FIELD_LABELS = { line1: 'Street address', landmark: 'Landmark', city: 'City', pincode: 'Pincode', date: 'Delivery date', slot: 'Slot', payment_switch: 'Wants prepaid' }

function Facts({ rows }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== '')
  if (!shown.length) return <p className="muted">Nothing yet.</p>
  return <dl className="facts">{shown.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)}</dd></React.Fragment>)}</dl>
}

function ConversationDetail({ id, onChanged }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const current = useRef(id)
  current.current = id

  async function load() {
    if (!id) return
    try {
      const d = await api(`/api/ops/conversations/${encodeURIComponent(id)}`)
      if (current.current === id) { setData(d); setError('') }
    } catch (e) { if (current.current === id) setError(e.message) }
  }
  useEffect(() => { setData(null); setError(''); setReply(''); load() }, [id])
  useInterval(load, 5000, !!id)
  const scroller = useStickToBottom(`${id}:${data?.messages?.length ?? 0}`)

  async function act(path, body) {
    setBusy(true); setError('')
    try {
      await api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined })
      await load(); onChanged && onChanged()
      return true
    } catch (e) { setError(e.message); return false } finally { setBusy(false) }
  }

  if (!id) return <section className="card empty">Choose a conversation to read it.</section>
  if (!data) return <section className="card empty">{error || 'Loading…'}</section>

  const c = data.conversation || {}
  const s = data.state || {}
  const optedOut = c.status === 'opted_out' || s.optedOut
  const paused = !!s.opsPaused
  const base = `/api/ops/conversations/${id}`
  const collected = displayCollected(s.collected || {})

  return (
    <section className="card detail">
      <div className="head">
        <div>
          <h2>{c.awb}</h2>
          <div className="muted">{reasonLabel(c.reasonCode)} · {langLabel(c.language)}{c.brand ? ` · ${c.brand}` : ''}</div>
        </div>
        <div className="row">
          <Status value={c.status} />
          {!optedOut && (paused
            ? <button className="secondary" disabled={busy} onClick={() => act(`${base}/handback`)}>Hand back to agent</button>
            : <button disabled={busy} onClick={() => act(`${base}/takeover`)}>Take over</button>)}
        </div>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {optedOut && <div className="notice bad">This customer said STOP. No one can message them, not even the ops team.</div>}
      {paused && !optedOut && <div className="notice warn">You have taken over. The agent stays silent until you hand back.</div>}

      <div className="split">
        <div>
          <div className="thread" ref={scroller}>
            {(data.messages || []).map((m) => (
              <div key={m.id} className={`bubble ${m.role === 'customer' ? 'in' : 'out'} ${m.role === 'human' ? 'human' : ''}`}>
                {m.role === 'human' && <b className="who">Ops team</b>}
                <span>{m.text}</span><time>{time(m.createdAt)}</time>
              </div>
            ))}
          </div>
          {!optedOut && (
            <form className="composer" onSubmit={async e => { e.preventDefault(); if (reply.trim() && await act(`${base}/messages`, { text: reply })) setReply('') }}>
              <input aria-label="Reply as the ops team" placeholder={paused ? 'Reply as the ops team' : 'Take over to reply'} value={reply} onChange={e => setReply(e.target.value)} disabled={!paused} />
              <button disabled={busy || !paused || !reply.trim()}>Send</button>
            </form>
          )}
        </div>
        <div>
          <h3>Delivery details</h3>
          <Facts rows={Object.entries(collected).map(([k, v]) => [FIELD_LABELS[k] || humanize(k), v])} />
          <h3>Agent state</h3>
          <Facts rows={[['Step', s.state && humanize(s.state)], ['Waiting to do', s.pendingAction && actionLabel(s.pendingAction)], ['Outcome', s.outcomeAction && s.outcomeAction !== 'none' ? actionLabel(s.outcomeAction) : null], ['TMS write', s.writebackStatus && humanize(s.writebackStatus)]]} />
          <h3>Actions sent to the TMS</h3>
          {(data.ledger || []).length === 0 && <p className="muted">No actions yet.</p>}
          {(data.ledger || []).map((a) => (
            <div key={a.id} className="action">
              <div className="row between"><b>{actionLabel(a.actionType)}</b><Pill tone={statusTone(a.status)}>{humanize(a.status)}</Pill></div>
              <div className="muted">{[...Object.values(a.summary || {}), fmt(a.updatedAt)].join(' · ')}</div>
              {a.error && <div className="error">{a.error.message || 'The TMS rejected this action.'}</div>}
            </div>
          ))}
        </div>
      </div>

      <h3>Shipment timeline</h3>
      <ol className="timeline">
        {(data.timeline || []).length === 0 && <li className="muted">No events.</li>}
        {(data.timeline || []).map((e, i) => (
          <li key={i}><time>{fmt(e.createdAt)}</time><div><b>{eventLabel(e.eventType)}</b><div className="muted">{describeDetail(e.detail)}</div></div></li>
        ))}
      </ol>
    </section>
  )
}

const NO_FILTERS = { status: '', reasonCode: '', language: '', brand: '', dateFrom: '', dateTo: '' }

function OpsPage() {
  const [user, setUser] = useState(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [conversations, setConversations] = useState(null)
  const [brands, setBrands] = useState([])
  const [selectedId, setSelectedId] = useState(null)
  const [error, setError] = useState('')
  const [filters, setFilters] = useState(NO_FILTERS)
  const request = useRef(0)

  useEffect(() => {
    api('/api/ops/me').then(d => setUser(d.user)).catch(() => setUser(null)).finally(() => setAuthChecked(true))
  }, [])

  async function loadList() {
    const mine = ++request.current
    try {
      const params = new URLSearchParams()
      const f = { ...filters, dateFrom: dayToIso(filters.dateFrom), dateTo: dayToIso(filters.dateTo, true) }
      Object.entries(f).forEach(([k, v]) => { if (v) params.set(k, v) })
      const d = await api('/api/ops/conversations?' + params.toString())
      if (mine !== request.current) return
      const rows = d.conversations || []
      setConversations(rows)
      setBrands(b => [...new Set([...b, ...rows.map(r => r.brand).filter(Boolean)])].sort())
      setSelectedId(cur => cur || rows[0]?.id || null)
      setError('')
    } catch (e) {
      if (e.status === 401) { setUser(null); return }
      setError(e.message)
    }
  }
  useEffect(() => { if (user) loadList() }, [user, filters])
  useInterval(loadList, 5000, !!user)

  async function logout() {
    try { await api('/api/ops/logout', { method: 'POST' }) } catch { /* session ends locally anyway */ }
    setUser(null); setConversations(null); setSelectedId(null)
  }

  const pick = (key, label, options) => (
    <label>{label}
      <select value={filters[key]} onChange={e => setFilters(f => ({ ...f, [key]: e.target.value }))}>
        <option value="">All</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  )
  const filtered = Object.values(filters).some(Boolean)

  if (!authChecked) return <><TopBar here="ops" /><main className="wrap"><p className="muted">Loading…</p></main></>
  if (!user) return <><TopBar here="ops" /><main className="wrap"><OpsLogin onLoggedIn={setUser} /></main></>

  return (
    <>
      <TopBar here="ops"><button className="link" onClick={logout}>Log out</button></TopBar>
      <main className="wrap">
        <MetricsPanel />
        <section className="filters" aria-label="Filter conversations">
          {pick('status', 'Status', [['active', 'Active'], ['resolved', 'Resolved'], ['handed_over', 'With ops team'], ['ops_followup', 'Needs follow-up'], ['opted_out', 'Opted out']])}
          {pick('reasonCode', 'Reason', Object.entries(REASONS))}
          {pick('language', 'Language', Object.entries(LANGS).filter(([k]) => k !== 'unknown'))}
          {pick('brand', 'Brand', brands.map(b => [b, b]))}
          <label>From<input type="date" value={filters.dateFrom} onChange={e => setFilters(f => ({ ...f, dateFrom: e.target.value }))} /></label>
          <label>To<input type="date" value={filters.dateTo} onChange={e => setFilters(f => ({ ...f, dateTo: e.target.value }))} /></label>
          {filtered && <button className="secondary" onClick={() => setFilters(NO_FILTERS)}>Clear filters</button>}
        </section>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="grid">
          <section className="list" aria-label="Conversations">
            <div className="head"><h2>Conversations</h2><span className="muted">{conversations ? conversations.length : ''} · updates every 5 s</span></div>
            {conversations === null && <p className="muted">Loading…</p>}
            {(conversations || []).map(c => (
              <button type="button" key={c.id} className={`item ${selectedId === c.id ? 'active' : ''}`} aria-pressed={selectedId === c.id} onClick={() => setSelectedId(c.id)}>
                <span className="row between"><b>{c.awb}</b><Status value={c.status} /></span>
                <span className="muted">{reasonLabel(c.reasonCode)} · {langLabel(c.language)}{c.brand ? ` · ${c.brand}` : ''}</span>
                <span className="preview">{c.lastMessageText || 'No messages'}</span>
                <span className="muted">{fmt(c.lastMessageAt || c.createdAt)}</span>
              </button>
            ))}
            {conversations?.length === 0 && <p className="muted">{filtered ? 'No conversations match these filters.' : 'No conversations yet. Start one in the chat demo.'}</p>}
          </section>
          <ConversationDetail id={selectedId} onChanged={loadList} />
        </div>
      </main>
    </>
  )
}

/* --------------------------------------------------------------- Chat */

function ChatPage() {
  const [session, setSession] = useState('')
  const [ndrs, setNdrs] = useState([])
  const [reason, setReason] = useState('')
  const [lang, setLang] = useState('')
  const [active, setActive] = useState(null)
  const [conversationId, setConversationId] = useState('')
  const [messages, setMessages] = useState([])
  const [status, setStatus] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadingDemo, setLoadingDemo] = useState(false)
  const chatRef = useRef(null)
  const busyRef = useRef(false)
  const scroller = useStickToBottom(`${messages.length}:${busy}`)

  function working(on) { busyRef.current = on; setBusy(on) }

  async function startDemo() {
    setLoadingDemo(true); setError('')
    try {
      const d = await api('/api/chat/demo/session', { method: 'POST', body: '{}' })
      setSession(d.demoSessionId); setNdrs(d.ndrs || [])
      setConversationId(''); setMessages([]); setActive(null); setStatus('')
      if (!(d.ndrs || []).length) setError('The sandbox did not return any deliveries. Please try again.')
    } catch (e) { setError(e.message) } finally { setLoadingDemo(false) }
  }

  const count = (key) => ndrs.reduce((a, n) => { const k = n[key] || 'unknown'; a[k] = (a[k] || 0) + 1; return a }, {})
  const reasons = useMemo(() => Object.entries(count('reason_code')), [ndrs])
  const langs = useMemo(() => Object.entries(count('preferred_language')), [ndrs])
  const filtered = useMemo(() => ndrs.filter(n => (!reason || n.reason_code === reason) && (!lang || (n.preferred_language || 'unknown') === lang)), [ndrs, reason, lang])

  async function open(n) {
    working(true); setError('')
    try {
      const d = await api('/api/chat/demo/conversations', { method: 'POST', body: JSON.stringify({ demoSessionId: session, awb: n.awb }) })
      setActive(n); setConversationId(d.conversation_id)
      setMessages((d.messages || []).map(m => ({ createdAt: new Date().toISOString(), ...m, role: m.role || 'agent' })))
      setStatus((d.messages || []).length ? 'open' : 'opted_out')
      if (window.innerWidth < 900) chatRef.current?.scrollIntoView({ behavior: 'smooth' })
    } catch (e) { setError(e.message) } finally { working(false) }
  }

  async function refresh() {
    const d = await api(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`)
    setMessages(d.messages || []); setStatus(d.status || '')
  }
  useInterval(() => { if (!busyRef.current) refresh().catch(() => {}) }, 4000, !!conversationId)

  async function send(msg) {
    if (!conversationId || busyRef.current || !msg.trim()) return
    setText(''); working(true); setError('')
    setMessages(m => [...m, { role: 'customer', text: msg, createdAt: new Date().toISOString() }])
    try {
      await api(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', body: JSON.stringify({ text: msg }) })
      await refresh()
    } catch (e) { setError(`Your message may not have been delivered. ${e.message}`) } finally { working(false) }
  }

  const over = status === 'opted_out'
  return (
    <>
      <TopBar here="chat" />
      <main className="wrap chat">
        <section className="picker">
          <h1>Be the customer</h1>
          {!session && (
            <>
              <p>A delivery failed and the courier’s agent messages you. Reply in English, Hindi, Hinglish or Tamil and see if it can save the order.</p>
              <button onClick={startDemo} disabled={loadingDemo}>{loadingDemo ? 'Creating session…' : 'Create demo session'}</button>
              <p className="muted">This makes a fresh sandbox with sample deliveries. No real customers or orders are involved.</p>
            </>
          )}
          {session && (
            <>
              <p>Pick a failed delivery to start its chat.</p>
              <div className="row">
                <label>Reason
                  <select value={reason} onChange={e => setReason(e.target.value)}><option value="">All ({ndrs.length})</option>{reasons.map(([r, c]) => <option key={r} value={r}>{reasonLabel(r)} ({c})</option>)}</select>
                </label>
                <label>Language
                  <select value={lang} onChange={e => setLang(e.target.value)}><option value="">All</option>{langs.map(([l, c]) => <option key={l} value={l}>{langLabel(l)} ({c})</option>)}</select>
                </label>
              </div>
              <div className="parcels">
                {filtered.map(n => (
                  <button type="button" key={n.awb} className={`item ${active?.awb === n.awb ? 'active' : ''}`} disabled={busy} onClick={() => open(n)}>
                    <b>{reasonLabel(n.reason_code)}</b>
                    <span className="muted">{[n.brand, langLabel(n.preferred_language || 'unknown'), n.awb].filter(Boolean).join(' · ')}</span>
                  </button>
                ))}
                {filtered.length === 0 && <p className="muted">No deliveries match.</p>}
              </div>
              <button className="secondary" onClick={startDemo} disabled={loadingDemo || busy}>{loadingDemo ? 'Creating session…' : 'Start over with new deliveries'}</button>
            </>
          )}
          {error && <div className="error" role="alert">{error}</div>}
        </section>

        <section className="phone" ref={chatRef} aria-label="Chat">
          <div className="phone-head">
            <span className="avatar" aria-hidden="true">D</span>
            <div><b>Dellivery</b><div>{busy && conversationId ? 'typing…' : active ? `${active.brand || 'Your'} order ${active.awb}` : 'Delivery updates'}</div></div>
            {status && <Status value={status} />}
          </div>
          <div className="thread wall" ref={scroller} aria-live="polite">
            {!conversationId && <div className="hint">{session ? 'Pick a delivery to see the first message.' : 'Create a demo session to begin.'}</div>}
            {messages.map((m, i) => (
              <div key={i} className={`bubble ${m.role === 'customer' ? 'out' : 'in'} ${m.role === 'human' ? 'human' : ''}`}>
                {m.role === 'human' && <b className="who">Dellivery team</b>}
                <span>{m.text}</span><time>{time(m.createdAt)}</time>
              </div>
            ))}
            {busy && conversationId && !over && <div className="bubble in dots" aria-label="Agent is typing"><i /><i /><i /></div>}
            {over && <div className="hint">Opted out. The agent will not message this customer again.</div>}
          </div>
          {conversationId && !over && (
            <div className="chips" aria-label="Suggested replies">
              {suggestions(active?.reason_code, active?.preferred_language).map(s => <button type="button" key={s} disabled={busy} onClick={() => send(s)}>{s}</button>)}
            </div>
          )}
          <form className="composer" onSubmit={e => { e.preventDefault(); send(text) }}>
            <input aria-label="Message" placeholder={conversationId ? 'Type a message' : 'Pick a delivery first'} value={text} maxLength={1000} onChange={e => setText(e.target.value)} disabled={!conversationId} />
            <button disabled={!conversationId || busy || !text.trim()}>Send</button>
          </form>
        </section>
      </main>
    </>
  )
}

/* --------------------------------------------------------------- Home */

function Home() {
  return (
    <>
      <TopBar />
      <main className="wrap home">
        <section className="hero">
          <div>
            <h1>Save the failed delivery before it goes back.</h1>
            <p>When a cash-on-delivery order fails, this agent messages the customer, agrees a fix, and updates the courier’s system exactly once.</p>
            <div className="row">
              <Link className="btn" to="/chat">Open Chat Demo</Link>
              <Link className="btn secondary" to="/ops">Open Ops Console</Link>
            </div>
          </div>
          <div className="sample wall" aria-label="Example conversation">
            <div className="bubble in"><span>We could not reach you during delivery. When would be a good time?</span></div>
            <div className="bubble out"><span>Kal subah aa jao</span></div>
            <div className="bubble in"><span>Kya main kal (morning) ke liye reattempt confirm karoon?</span></div>
            <div className="bubble out"><span>Haan</span></div>
            <div className="bubble in"><span>Aapka request confirm ho gaya hai.</span></div>
          </div>
        </section>
        <section className="proof">
          <div><b>299 of 300</b><span>sample conversations ended with the right action</span></div>
          <div><b>1 booking</b><span>from 61 attempts with random failures and lost responses</span></div>
          <div><b>4 languages</b><span>English, Hindi, Hinglish and Tamil</span></div>
        </section>
        <section className="how">
          <div><h2>It asks before it acts</h2><p>No delivery is moved, and no address is changed, until the customer clearly says yes.</p></div>
          <div><h2>STOP means stop</h2><p>One word opts the customer out for good. Even the ops team cannot message them after that.</p></div>
          <div><h2>People stay in charge</h2><p>The ops team can read every chat, take over, reply, and hand back. If the agent is unsure, it asks them.</p></div>
        </section>
      </main>
    </>
  )
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/ops/*" element={<OpsPage />} />
      <Route path="/chat/*" element={<ChatPage />} />
    </Routes>
  )
}
