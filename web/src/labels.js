// Plain-language labels for codes coming from the API.
export const REASONS = {
  CUSTOMER_NOT_REACHABLE: 'Customer not reachable',
  ADDRESS_ISSUE: 'Address issue',
  FUTURE_DELIVERY_REQUESTED: 'Wants a later delivery',
  CUSTOMER_REFUSED: 'Customer refused',
  COD_NOT_READY: 'Cash not ready',
}
export const LANGS = { en: 'English', hi: 'Hindi', hinglish: 'Hinglish', ta: 'Tamil', unknown: 'Not known' }
export const STATUSES = {
  open: 'Open',
  awaiting_customer: 'Waiting for customer',
  resolved: 'Resolved',
  handed_over: 'With ops team',
  ops_followup: 'Needs follow-up',
  opted_out: 'Opted out',
  closed: 'Closed',
}
const EVENTS = {
  ndr_received: 'Failed delivery received',
  conversation_started: 'Conversation started',
  agent_message: 'Agent message sent',
  customer_message: 'Customer replied',
  reminder_sent: 'Reminder sent',
  tms_call: 'Sent to TMS',
  writeback_result: 'TMS result',
  closure: 'Closed',
  opt_out: 'Customer opted out',
  takeover: 'Handed to ops team',
  state_transition: 'State changed',
}
const ACTIONS = {
  reattempt: 'Reschedule delivery',
  address_update: 'Update address',
  prepaid: 'Switch to prepaid',
  rto: 'Return to origin',
  opt_out: 'Opt out',
}

export function humanize(code) {
  const s = String(code ?? '').replace(/_/g, ' ').trim()
  return s ? s[0].toUpperCase() + s.slice(1) : '-'
}
export const reasonLabel = (c) => REASONS[c] || humanize(c)
export const langLabel = (c) => LANGS[c] || humanize(c)
export const statusLabel = (c) => STATUSES[c] || humanize(c)
export const eventLabel = (c) => EVENTS[c] || humanize(c)
export const actionLabel = (c) => ACTIONS[c] || humanize(c)

export function statusTone(status) {
  if (['resolved', 'succeeded'].includes(status)) return 'good'
  if (['handed_over', 'ops_followup', 'unknown', 'pending'].includes(status)) return 'warn'
  if (['opted_out', 'failed'].includes(status)) return 'bad'
  if (status === 'closed') return 'quiet'
  return 'info'
}

const SKIP = new Set(['masked_text', 'masked', 'text'])
/** Short readable summary of an event's detail object. */
export function describeDetail(detail) {
  return Object.entries(detail || {})
    .filter(([k, v]) => !SKIP.has(k) && v !== null && v !== undefined && v !== '' && typeof v !== 'object')
    .map(([k, v]) => `${humanize(k)}: ${typeof v === 'boolean' ? (v ? 'yes' : 'no') : k === 'action' ? actionLabel(v) : v}`)
    .join(' · ')
}

const SLOT = { en: 'Tomorrow morning please', hinglish: 'Kal subah aa jao', hi: 'कल सुबह भेज दीजिए', ta: 'நாளை காலை அனுப்புங்கள்' }
const YES = { en: 'Yes', hinglish: 'Haan', hi: 'हाँ', ta: 'ஆமா' }
const FIRST = {
  ADDRESS_ISSUE: { en: 'Flat 302, Shanti Apartments, near SBI ATM, Bengaluru 560038' },
  CUSTOMER_REFUSED: { en: 'I never ordered this', hinglish: 'Maine ye order nahi kiya' },
  COD_NOT_READY: { en: 'Can I pay online?', hinglish: 'Online pay kar sakta hoon kya?' },
}
/** Suggested replies for the chat demo. */
export function suggestions(reason, lang) {
  const l = SLOT[lang] ? lang : 'en'
  const first = FIRST[reason] ? FIRST[reason][l] || FIRST[reason].en : SLOT[l]
  return [first, YES[l], 'STOP']
}

/** Local calendar day (YYYY-MM-DD) to an ISO instant at its start or end. */
export function dayToIso(day, end = false) {
  if (!day) return ''
  return new Date(`${day}T${end ? '23:59:59.999' : '00:00:00.000'}`).toISOString()
}
