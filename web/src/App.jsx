import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Routes, Route, Link } from 'react-router-dom'

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `Request failed (${res.status})`
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

function fmt(iso) {
  if (!iso) return '-'
  try { return new Date(iso).toLocaleString() } catch { return iso }
}

function Pill({ children }) { return <span className="pill">{children}</span> }

function useInterval(fn, ms, enabled = true) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    if (!enabled) return
    const id = setInterval(() => ref.current(), ms)
    return () => clearInterval(id)
  }, [ms, enabled])
}

function OpsLogin({ onLoggedIn }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  return (
    <div className="login card">
      <h2>Ops Console Login</h2>
      <p className="muted">Sign in to manage NDR rescue conversations.</p>
      <div style={{ display: 'grid', gap: 8 }}>
        <input placeholder="Username" value={username} onChange={e => setUsername(e.target.value)} />
        <input placeholder="Password" type="password" value={password} onChange={e => setPassword(e.target.value)} />
        <button disabled={loading} onClick={async () => {
          setLoading(true); setError('')
          try {
            const data = await api('/api/ops/login', { method: 'POST', body: JSON.stringify({ username, password }) })
            onLoggedIn(data.user || username)
          } catch (e) { setError(e.message) } finally { setLoading(false) }
        }}>Login</button>
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  )
}

function MetricsPanel() {
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [metrics, setMetrics] = useState(null)
  const [error, setError] = useState('')

  async function load() {
    setError('')
    try {
      const params = new URLSearchParams()
      if (dateFrom) params.set('dateFrom', new Date(dateFrom).toISOString())
      if (dateTo) { const d = new Date(dateTo); d.setHours(23, 59, 59, 999); params.set('dateTo', d.toISOString()) }
      const data = await api('/api/ops/metrics?' + params.toString())
      setMetrics(data.metrics)
    } catch (e) { setError(e.message) }
  }
  useEffect(() => { load() }, [])

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Metrics</h3>
        <div className="row">
          <label className="muted">From <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
          <label className="muted">To <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
          <button className="secondary" onClick={load}>Apply</button>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      {metrics && (
        <div className="metrics" style={{ marginTop: 12 }}>
          <div className="metric"><div className="muted">Contacted</div><div className="v">{metrics.contacted}</div></div>
          <div className="metric"><div className="muted">Resolved</div><div className="v">{metrics.resolved}</div></div>
          <div className="metric"><div className="muted">Rescued</div><div className="v">{metrics.rescuedCount}</div><div className="muted">{Number(metrics.rescuedPct).toFixed(1)}%</div></div>
          <div className="metric"><div className="muted">Opt-outs</div><div className="v">{metrics.optOuts}</div></div>
          <div className="metric"><div className="muted">Handed over</div><div className="v">{metrics.handedOver}</div></div>
          <div className="metric"><div className="muted">Started &lt;= 30 min after NDR attempt</div><div className="v">{Number(metrics.contactRateWithin30MinPct).toFixed(1)}%</div></div>
          <div className="metric"><div className="muted">Median attempt &rarr; chat delay</div><div className="v">{metrics.medianAttemptToCreateDelayMinutes == null ? '-' : Number(metrics.medianAttemptToCreateDelayMinutes).toFixed(1)}</div><div className="muted">minutes</div></div>
          <div className="metric"><div className="muted">Avg time to resolve</div><div className="v">{metrics.avgTimeToResolveMinutes == null ? '-' : Number(metrics.avgTimeToResolveMinutes).toFixed(1)}</div><div className="muted">minutes</div></div>
          <div className="metric"><div className="muted">Median time to resolve</div><div className="v">{metrics.medianTimeToResolveMinutes == null ? '-' : Number(metrics.medianTimeToResolveMinutes).toFixed(1)}</div><div className="muted">minutes</div></div>
          <div className="metric"><div className="muted">Token usage</div><div className="v">{metrics.tokenUsage?.totalTokens ?? 0}</div><div className="muted">in {metrics.tokenUsage?.promptTokens ?? 0} / out {metrics.tokenUsage?.completionTokens ?? 0}</div></div>
          <div className="metric"><div className="muted">Cost / rescued (INR)</div><div className="v">{metrics.costPerRescuedShipmentInr == null ? '-' : Number(metrics.costPerRescuedShipmentInr).toFixed(4)}</div><div className="muted">total {metrics.totalCostInr == null ? '-' : Number(metrics.totalCostInr).toFixed(4)}</div></div>
        </div>
      )}
      <div className="muted" style={{ marginTop: 8 }}>Note: sandbox NDRs have historical attempted_at dates, so the &lt;= 30 min rate reads low on demo data.</div>
    </div>
  )
}

function ConversationDetail({ id, onChanged }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    if (!id) return
    try {
      const d = await api(`/api/ops/conversations/${encodeURIComponent(id)}`)
      setData(d)
      setError('')
    } catch (e) { setError(e.message) }
  }
  useEffect(() => { load() }, [id])
  useInterval(load, 5000, !!id)

  async function act(path, body) {
    setBusy(true); setError('')
    try { await api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined }); await load(); onChanged && onChanged() }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!id) return <div className="card"><div className="muted">Select a conversation.</div></div>
  if (!data) return <div className="card"><div className="muted">Loading...</div></div>

  const c = data.conversation || {}
  const s = data.state || {}
  const optedOut = c.status === 'opted_out' || s.optedOut
  const paused = !!s.opsPaused

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h3 style={{ margin: 0 }}>Conversation</h3>
          <div className="muted">{c.id}</div>
        </div>
        <div className="row">
          <Pill>{c.status}</Pill>
          <Pill>{c.reasonCode}</Pill>
          {c.language && <Pill>{c.language}</Pill>}
          {paused && <Pill>ops paused</Pill>}
        </div>
      </div>
      {error && <div className="error">{error}</div>}

      <div style={{ marginTop: 10 }} className="row">
        <button disabled={busy || paused || optedOut} onClick={() => act(`/api/ops/conversations/${id}/takeover`)}>Take over</button>
        <button className="secondary" disabled={busy || !paused || optedOut} onClick={() => act(`/api/ops/conversations/${id}/handback`)}>Hand back</button>
        {optedOut && <span className="muted">Opted out - no messages can be sent.</span>}
      </div>

      <div className="split" style={{ marginTop: 12 }}>
        <div>
          <h4>Messages</h4>
          <div className="messages">
            {(data.messages || []).map((m) => (
              <div key={m.id} className={`msg ${m.role}`}>
                <div className="muted" style={{ fontSize: 11 }}>{m.role} · {fmt(m.createdAt)}</div>
                <div>{m.text}</div>
              </div>
            ))}
          </div>
          <div className="row">
            <textarea style={{ flex: 1, minHeight: 60 }} placeholder={paused ? 'Send a human reply...' : 'Take over to reply as human'} value={reply} onChange={e => setReply(e.target.value)} disabled={!paused || optedOut} />
            <button disabled={busy || !paused || optedOut || !reply.trim()} onClick={async () => { await act(`/api/ops/conversations/${id}/messages`, { text: reply }); setReply('') }}>Send</button>
          </div>
        </div>
        <div>
          <h4>Extracted fields (masked by default)</h4>
          <pre>{JSON.stringify(s.collected || {}, null, 2)}</pre>
          <h4>State</h4>
          <pre>{JSON.stringify({ phase: s.state, pendingAction: s.pendingAction, askedFor: s.askedFor, outcomeAction: s.outcomeAction, outcomeStatus: s.outcomeStatus, writebackStatus: s.writebackStatus, handedOver: s.handedOver, opsPaused: s.opsPaused, optedOut: s.optedOut }, null, 2)}</pre>
        </div>
      </div>

      <div className="split" style={{ marginTop: 12 }}>
        <div>
          <h4>Ledger actions</h4>
          <table>
            <thead><tr><th>Action</th><th>Status</th><th>Updated</th><th>Error</th></tr></thead>
            <tbody>
              {(data.ledger || []).length === 0 && <tr><td colSpan="4" className="muted">No actions yet.</td></tr>}
              {(data.ledger || []).map((a) => (
                <tr key={a.id}>
                  <td>{a.actionType}</td>
                  <td>{a.status}</td>
                  <td>{fmt(a.updatedAt)}</td>
                  <td><span className="muted">{a.error ? JSON.stringify(a.error) : '-'}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h4>Event timeline (shipment)</h4>
          <div style={{ maxHeight: 260, overflow: 'auto' }}>
            <table>
              <thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead>
              <tbody>
                {(data.timeline || []).length === 0 && <tr><td colSpan="3" className="muted">No events.</td></tr>}
                {(data.timeline || []).map((e, i) => (
                  <tr key={i}>
                    <td>{fmt(e.createdAt)}</td>
                    <td>{e.eventType}</td>
                    <td><pre style={{ margin: 0 }}>{JSON.stringify(e.detail || {}, null, 0)}</pre></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}

function OpsPage() {
  const [user, setUser] = useState(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [conversations, setConversations] = useState([])
  const [selectedId, setSelectedId] = useState(null)
  const [error, setError] = useState('')
  const [filters, setFilters] = useState({ status: '', reasonCode: '', language: '', brand: '', dateFrom: '', dateTo: '' })

  async function checkMe() {
    try {
      const d = await api('/api/ops/me')
      setUser(d.user)
    } catch {
      setUser(null)
    } finally {
      setAuthChecked(true)
    }
  }
  useEffect(() => { checkMe() }, [])

  async function loadList() {
    try {
      const params = new URLSearchParams()
      Object.entries(filters).forEach(([k, v]) => { if (v) params.set(k, v) })
      const d = await api('/api/ops/conversations?' + params.toString())
      setConversations(d.conversations || [])
      setError('')
    } catch (e) {
      if (e.status === 401) { setUser(null); return }
      setError(e.message)
    }
  }

  useEffect(() => { if (user) loadList() }, [user, filters.status, filters.reasonCode, filters.language, filters.brand, filters.dateFrom, filters.dateTo])
  useInterval(loadList, 5000, !!user)

  async function logout() {
    try { await api('/api/ops/logout', { method: 'POST' }) } catch {}
    setUser(null); setConversations([]); setSelectedId(null)
  }

  if (!authChecked) return <div className="wrap"><div className="card">Loading...</div></div>
  if (!user) return <div className="wrap"><OpsLogin onLoggedIn={(u) => { setUser(u); setAuthChecked(true) }} /></div>

  return (
    <div className="wrap">
      <div className="top">
        <div>
          <h2 style={{ margin: 0 }}>NDR Ops Console</h2>
          <div className="muted">Signed in as {user}. List auto-refreshes every 5s.</div>
        </div>
        <div className="row">
          <Link to="/chat">Customer chat demo</Link>
          <button className="secondary" onClick={logout}>Logout</button>
        </div>
      </div>

      <MetricsPanel />

      <div className="card">
        <div className="row">
          <label>Status
            <select value={filters.status} onChange={e => setFilters(f => ({ ...f, status: e.target.value }))}>
              <option value="">All</option>
              <option value="active">active (open/awaiting)</option>
              <option value="resolved">resolved</option>
              <option value="handed_over">handed_over</option>
              <option value="ops_followup">ops_followup</option>
              <option value="opted_out">opted_out</option>
            </select>
          </label>
          <label>Reason code <input value={filters.reasonCode} onChange={e => setFilters(f => ({ ...f, reasonCode: e.target.value }))} placeholder="e.g. CUSTOMER_UNAVAILABLE" /></label>
          <label>Language <input value={filters.language} onChange={e => setFilters(f => ({ ...f, language: e.target.value }))} placeholder="en/hi/..." /></label>
          <label>Brand <input value={filters.brand} onChange={e => setFilters(f => ({ ...f, brand: e.target.value }))} placeholder="Brand" /></label>
          <label>From <input type="date" value={filters.dateFrom} onChange={e => setFilters(f => ({ ...f, dateFrom: e.target.value }))} /></label>
          <label>To <input type="date" value={filters.dateTo} onChange={e => setFilters(f => ({ ...f, dateTo: e.target.value }))} /></label>
          <button className="secondary" onClick={loadList}>Refresh</button>
        </div>
        {error && <div className="error">{error}</div>}
      </div>

      <div className="grid">
        <div className="card list">
          <h3 style={{ marginTop: 0 }}>Conversations ({conversations.length})</h3>
          {conversations.map(c => (
            <div key={c.id} className={`item ${selectedId === c.id ? 'active' : ''}`} onClick={() => setSelectedId(c.id)}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>{c.awb}</strong>
                <Pill>{c.status}</Pill>
              </div>
              <div className="muted">{c.reasonCode} {c.language ? `· ${c.language}` : ''} {c.brand ? `· ${c.brand}` : ''}</div>
              <div className="muted">{c.lastMessageText ? String(c.lastMessageText).slice(0, 80) : 'No messages'}</div>
              <div className="muted">{fmt(c.lastMessageAt || c.createdAt)}</div>
            </div>
          ))}
          {conversations.length === 0 && <div className="muted">No conversations found.</div>}
        </div>
        <ConversationDetail id={selectedId} onChanged={loadList} />
      </div>
    </div>
  )
}

function ChatPage() {
  const [demoSessionId, setDemoSessionId] = useState('')
  const [ndrs, setNdrs] = useState([])
  const [reasonFilter, setReasonFilter] = useState('')
  const [langFilter, setLangFilter] = useState('')
  const [selectedAwb, setSelectedAwb] = useState('')
  const [conversationId, setConversationId] = useState('')
  const [messages, setMessages] = useState([])
  const [status, setStatus] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadingDemo, setLoadingDemo] = useState(false)

  async function startDemo() {
    setLoadingDemo(true); setError('')
    try {
      const d = await api('/api/chat/demo/session', { method: 'POST', body: '{}' })
      setDemoSessionId(d.demoSessionId)
      setNdrs(d.ndrs || [])
      setConversationId('')
      setMessages([])
      setSelectedAwb('')
    } catch (e) { setError(e.message) } finally { setLoadingDemo(false) }
  }

  const reasons = useMemo(() => [...new Set(ndrs.map(n => n.reason_code).filter(Boolean))], [ndrs])
  const langs = useMemo(() => [...new Set(ndrs.map(n => n.preferred_language || 'unknown').filter(Boolean))], [ndrs])
  const filtered = useMemo(() => ndrs.filter(n => (!reasonFilter || n.reason_code === reasonFilter) && (!langFilter || (n.preferred_language || 'unknown') === langFilter)), [ndrs, reasonFilter, langFilter])

  async function startConversation() {
    if (!demoSessionId || !selectedAwb) return
    setBusy(true); setError('')
    try {
      const d = await api('/api/chat/demo/conversations', { method: 'POST', body: JSON.stringify({ demoSessionId, awb: selectedAwb }) })
      setConversationId(d.conversation_id)
      setMessages((d.messages || []).map(m => ({ ...m, role: m.role || 'agent' })))
      setStatus('open')
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function loadMessages() {
    if (!conversationId) return
    try {
      const d = await api(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`)
      setMessages(d.messages || [])
      setStatus(d.status || '')
    } catch (e) { /* ignore polling errors */ }
  }
  useInterval(loadMessages, 3000, !!conversationId)

  async function send() {
    if (!conversationId || !text.trim()) return
    const msg = text
    setText('')
    setBusy(true); setError('')
    try {
      setMessages(m => [...m, { role: 'customer', text: msg, createdAt: new Date().toISOString() }])
      const d = await api(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', body: JSON.stringify({ text: msg }) })
      const replies = (d.messages || []).map(m => ({ ...m, role: m.role || 'agent' }))
      if (replies.length) setMessages(m => [...m, ...replies])
      await loadMessages()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  return (
    <div className="wrap">
      <div className="top">
        <div>
          <h2 style={{ margin: 0 }}>Customer Chat Demo</h2>
          <div className="muted">WhatsApp-style NDR rescue demo. Sandbox tenant is created on the server (API key never reaches the browser).</div>
        </div>
        <Link to="/ops">Ops console</Link>
      </div>

      <div className="card">
        <div className="row">
          <button onClick={startDemo} disabled={loadingDemo}>{loadingDemo ? 'Creating...' : 'Create demo session'}</button>
          {demoSessionId && <span className="muted">Demo session ready ({ndrs.length} open NDRs loaded)</span>}
        </div>
        {error && <div className="error">{error}</div>}
        {demoSessionId && (
          <div style={{ marginTop: 12 }}>
            <div className="row">
              <label>Reason code
                <select value={reasonFilter} onChange={e => setReasonFilter(e.target.value)}>
                  <option value="">All</option>
                  {reasons.map(r => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
              <label>Language
                <select value={langFilter} onChange={e => setLangFilter(e.target.value)}>
                  <option value="">All</option>
                  {langs.map(l => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
              <label>NDR (AWB)
                <select value={selectedAwb} onChange={e => setSelectedAwb(e.target.value)}>
                  <option value="">Select an NDR...</option>
                  {filtered.slice(0, 100).map(n => <option key={n.awb} value={n.awb}>{n.awb} · {n.reason_code} · {n.preferred_language || 'unknown'} {n.brand ? `· ${n.brand}` : ''}</option>)}
                </select>
              </label>
              <button className="secondary" disabled={!selectedAwb || busy} onClick={startConversation}>Start conversation</button>
            </div>
            <div className="muted" style={{ marginTop: 8 }}>Pick an open NDR by reason code and language, then start chatting.</div>
          </div>
        )}
      </div>

      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Chat</h3>
          <div className="muted">{conversationId ? `Conversation ${conversationId}` : 'No conversation yet'} {status ? `· ${status}` : ''}</div>
        </div>
        <div className="messages" style={{ height: 420, marginTop: 10, background: '#efeae2' }}>
          {messages.length === 0 && <div className="muted">No messages yet.</div>}
          {messages.map((m, i) => (
            <div key={i} className={`msg ${m.role === 'customer' ? 'customer' : (m.role === 'human' ? 'human' : 'agent')}`}>
              <div className="muted" style={{ fontSize: 11 }}>{m.role} {m.createdAt ? `· ${fmt(m.createdAt)}` : ''}</div>
              <div>{m.text}</div>
            </div>
          ))}
        </div>
        <div className="row">
          <input style={{ flex: 1 }} placeholder={conversationId ? 'Type a message...' : 'Start a conversation first'} value={text} onChange={e => setText(e.target.value)} disabled={!conversationId || busy}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); send() } }} />
          <button disabled={!conversationId || busy || !text.trim()} onClick={send}>Send</button>
        </div>
      </div>
    </div>
  )
}

function Home() {
  return (
    <div className="wrap">
      <div className="card">
        <h2>Dellivery NDR Rescue</h2>
        <p className="muted">Pilot UI for NDR rescue operations and customer chat demo.</p>
        <div className="row">
          <Link to="/ops"><button>Open Ops Console</button></Link>
          <Link to="/chat"><button className="secondary">Open Chat Demo</button></Link>
        </div>
      </div>
    </div>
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
