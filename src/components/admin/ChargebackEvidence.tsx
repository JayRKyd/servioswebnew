'use client'
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ExternalLink, FileText, RefreshCw, Send, ShieldCheck } from 'lucide-react'

type Slot = 'service_documentation' | 'customer_communication' | 'uncategorized_file'
interface EvidenceFile { key: string; name: string; from: 'provider' | 'job_photo'; label: string; url: string | null; kind: 'image' | 'pdf' | 'file'; accepted: boolean; addedAt: string | null }
interface Draft {
  stripe: { id: string; status: string; canSend: boolean; dueBy: string | null; pastDue: boolean; hasDraft: boolean; submissions: number; amount: number; reason: string; livemode: boolean }
  text: string
  textIsSavedDraft: boolean
  suggestedText: string
  files: EvidenceFile[]
  slots: Record<Slot, { label: string; hint: string }>
  filled: Slot[]
  maxText: number
}

const STRIPE_STATUS: Record<string, { label: string; cls: string }> = {
  needs_response: { label: 'Waiting for our evidence', cls: 'bg-amber-50 text-amber-800 ring-amber-200' },
  warning_needs_response: { label: 'Waiting for our evidence', cls: 'bg-amber-50 text-amber-800 ring-amber-200' },
  under_review: { label: 'Submitted — bank is reviewing', cls: 'bg-blue-50 text-blue-800 ring-blue-200' },
  warning_under_review: { label: 'Submitted — bank is reviewing', cls: 'bg-blue-50 text-blue-800 ring-blue-200' },
  won: { label: 'Won', cls: 'bg-green-50 text-green-800 ring-green-200' },
  lost: { label: 'Lost', cls: 'bg-red-50 text-red-700 ring-red-200' },
  warning_closed: { label: 'Closed', cls: 'bg-gray-100 text-gray-700 ring-gray-200' },
}
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : null

/** Prepare a chargeback's evidence on the case page and send it to Stripe:
 *  the admin reads what the provider gave, edits the statement, picks up to
 *  three files, then saves a draft or submits. Submitting is final. */
export function ChargebackEvidence({ disputeId, caseOpen, onSent }: { disputeId: string; caseOpen: boolean; onSent: (msg: string) => void | Promise<void> }) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<Partial<Record<Slot, string>>>({})
  const [busy, setBusy] = useState<'draft' | 'submit' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const load = useCallback(async (keepText = false) => {
    setLoading(true); setError(null)
    const res = await fetch(`/api/admin/disputes/${disputeId}/evidence`, { cache: 'no-store' })
    const json: any = await res.json().catch(() => ({}))
    if (!res.ok) setError(json?.error ?? `Could not load the evidence (${res.status})`)
    else { setDraft(json); if (!keepText) setText(json.text) }
    setLoading(false)
  }, [disputeId])
  useEffect(() => { load() }, [load])

  async function send(submit: boolean) {
    setBusy(submit ? 'submit' : 'draft'); setError(null); setNote(null)
    const res = await fetch(`/api/admin/disputes/${disputeId}/evidence`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, files: picked, submit, ...(submit ? { confirm: 'submit-final' } : {}) }),
    })
    const json: any = await res.json().catch(() => ({}))
    setBusy(null); setConfirming(false)
    if (!res.ok) { setError(json?.error ?? 'Stripe did not accept it — nothing was sent'); return }
    if (submit) {
      await load(true)
      await onSent('Evidence submitted to the bank through Stripe. The provider has been told. This case closes by itself when the bank rules.')
    } else {
      setNote(`Draft saved in Stripe${json.files?.length ? ` with ${json.files.length} file${json.files.length === 1 ? '' : 's'}` : ''}. Nothing has gone to the bank yet. Stripe sends a saved draft by itself at the deadline, so only leave a draft you would be happy to send.`)
      setPicked({})
      await load(true)
    }
  }

  /** One file per slot, and one slot per file */
  function assign(fileKey: string, slot: Slot | '') {
    setPicked(prev => {
      const next: Partial<Record<Slot, string>> = {}
      for (const [s, k] of Object.entries(prev) as [Slot, string][]) if (k !== fileKey && s !== slot) next[s] = k
      if (slot) next[slot] = fileKey
      return next
    })
  }

  if (loading && !draft) return <p className="text-sm text-gray-400">Checking this chargeback in Stripe…</p>
  if (!draft) {
    return (
      <div className="space-y-2">
        <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700"><AlertTriangle size={15} className="mt-0.5 shrink-0" /> {error}</p>
        <button onClick={() => load()} className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary"><RefreshCw size={12} /> Try again</button>
      </div>
    )
  }

  const st = draft.stripe
  const status = STRIPE_STATUS[st.status] ?? { label: st.status.replace(/_/g, ' '), cls: 'bg-gray-100 text-gray-700 ring-gray-200' }
  const stripeUrl = `https://dashboard.stripe.com/${st.livemode ? '' : 'test/'}disputes/${st.id}`
  const slotOf = (key: string) => (Object.entries(picked) as [Slot, string][]).find(([, k]) => k === key)?.[0] ?? ''
  const pickedCount = Object.keys(picked).length
  // Stripe test mode: these exact statements make the test bank rule for or against us
  const rehearsal = !st.livemode && ['winning_evidence', 'losing_evidence'].includes(text.trim())
  const tooShort = text.trim().length < 40 && !rehearsal
  const tooLong = text.length > draft.maxText
  // Calendar days: an 11 Dec deadline seen on 8 Dec is 3 days away, whatever the hour
  const dayNumber = (d: Date) => Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000)
  const daysLeft = st.dueBy ? dayNumber(new Date(st.dueBy)) - dayNumber(new Date()) : null

  return (
    <div className="space-y-4 text-sm text-gray-700">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset ${status.cls}`}>{status.label}</span>
        {st.canSend && st.dueBy && (
          <span className={`text-xs font-semibold ${daysLeft !== null && daysLeft <= 2 ? 'text-red-600' : 'text-gray-600'}`}>
            Due {day(st.dueBy)}{daysLeft !== null ? ` (${daysLeft <= 0 ? 'today' : `${daysLeft} day${daysLeft === 1 ? '' : 's'} left`})` : ''}
          </span>
        )}
        <a href={stripeUrl} target="_blank" rel="noopener noreferrer" className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">Open in Stripe <ExternalLink size={11} /></a>
      </div>

      <p className="text-xs text-gray-600">
        The customer’s bank has taken this payment back while it investigates. <strong>Don’t refund or release anything here</strong>: the bank decides, and this case closes by itself when Stripe reports the result.
      </p>

      {!st.canSend ? (
        <div className="rounded-xl bg-gray-50 p-3.5 text-xs text-gray-600">
          {st.status.includes('under_review')
            ? <><p className="flex items-center gap-1.5 font-semibold text-gray-800"><ShieldCheck size={14} className="text-blue-600" /> Evidence has been submitted.</p><p className="mt-1">The bank is reviewing it, which usually takes several weeks. Stripe takes one submission only, so nothing more can be sent. The provider’s payout stays on hold until the bank rules.</p></>
            : <p>This chargeback is <strong>{status.label.toLowerCase()}</strong> in Stripe, so evidence can no longer be sent.</p>}
        </div>
      ) : !caseOpen ? (
        <p className="rounded-xl bg-gray-50 p-3.5 text-xs text-gray-600">This case is closed in Servios.</p>
      ) : (
        <>
          {/* 1. The statement */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="cb-statement" className="text-xs font-bold uppercase tracking-wider text-gray-500">1. Statement for the bank</label>
              {text !== draft.suggestedText && (
                <button type="button" onClick={() => setText(draft.suggestedText)} className="text-[11px] font-medium text-primary hover:underline">Start again from the booking facts</button>
              )}
            </div>
            <textarea id="cb-statement" rows={12} value={text} onChange={e => { setText(e.target.value); setNote(null) }}
              className={`w-full rounded-xl border px-3 py-2.5 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary ${tooLong ? 'border-red-300' : 'border-gray-200'}`} />
            <p className="mt-1 flex justify-between text-[11px] text-gray-400">
              <span>{draft.textIsSavedDraft ? 'This is the draft already saved in Stripe.' : 'Written from the booking, payment and what the provider told us. Check it and edit freely.'}</span>
              <span className={tooLong ? 'font-semibold text-red-600' : ''}>{text.length.toLocaleString('en-GB')} / {draft.maxText.toLocaleString('en-GB')}</span>
            </p>
          </div>

          {/* 2. Files */}
          <div>
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wider text-gray-500">2. Files to attach <span className="font-normal normal-case text-gray-400">(up to 3, one of each kind)</span></p>
            {draft.files.length === 0 ? (
              <p className="rounded-xl border border-dashed border-gray-200 p-3 text-xs text-gray-500">
                No files on this case yet. Ask the provider for photos with “Ask provider” above, or submit with the statement alone.
              </p>
            ) : (
              <ul className="space-y-2">
                {draft.files.map(f => (
                  <li key={f.key} className={`flex items-center gap-3 rounded-xl border p-2 ${slotOf(f.key) ? 'border-primary/40 bg-primary/[0.04]' : 'border-gray-200'}`}>
                    <a href={f.url ?? '#'} target="_blank" rel="noopener noreferrer" className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gray-100 ring-1 ring-gray-200" title="Open full size">
                      {f.kind === 'image' && f.url ? <img src={f.url} alt="" className="h-full w-full object-cover" /> : <FileText size={18} className="text-gray-400" />}
                    </a>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold leading-tight text-gray-800">{f.label}</p>
                      <p className="truncate text-[11px] text-gray-400">{f.name}</p>
                    </div>
                    {f.accepted ? (
                      <select value={slotOf(f.key)} onChange={e => assign(f.key, e.target.value as Slot | '')} aria-label={`Send ${f.name} as`}
                        className="max-w-[150px] rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary">
                        <option value="">Don’t send</option>
                        {(Object.keys(draft.slots) as Slot[]).map(s => <option key={s} value={s}>{draft.slots[s].label}</option>)}
                      </select>
                    ) : (
                      <span className="max-w-[150px] text-right text-[11px] text-gray-400">Stripe takes JPG, PNG or PDF only</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-1.5 text-[11px] text-gray-400">
              Stripe allows one file of each kind and 4.5 MB in total.
              {draft.filled.length > 0 && <> Already saved in Stripe: {draft.filled.map(s => draft.slots[s].label.toLowerCase()).join(', ')}. Choosing a new file of the same kind replaces it.</>}
            </p>
          </div>

          {error && <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700"><AlertTriangle size={14} className="mt-0.5 shrink-0" /> {error}</p>}
          {note && <p className="flex items-start gap-2 rounded-lg bg-green-50 px-3 py-2 text-xs text-green-800"><CheckCircle2 size={14} className="mt-0.5 shrink-0" /> {note}</p>}

          {/* 3. Send */}
          {!confirming ? (
            <div className="space-y-2">
              <button disabled={!!busy || tooShort || tooLong} onClick={() => setConfirming(true)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50">
                <Send size={14} /> Send to the bank…
              </button>
              <button disabled={!!busy || tooShort || tooLong} onClick={() => send(false)}
                className="w-full rounded-xl border border-gray-200 px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                {busy === 'draft' ? 'Saving in Stripe…' : 'Save as a draft in Stripe (not sent)'}
              </button>
              {st.hasDraft && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                  A draft is saved in Stripe. If it is still a draft at the deadline{st.dueBy ? ` (${day(st.dueBy)})` : ''}, <strong>Stripe sends it to the bank automatically</strong>. Send it yourself once you’re happy with it, or keep editing the draft until then.
                </p>
              )}
              {tooShort && <p className="text-[11px] text-gray-400">Write a statement first.</p>}
            </div>
          ) : (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5">
              <p className="text-sm font-semibold text-amber-900">Send this to the bank?</p>
              <p className="mt-1 text-xs text-amber-800">
                The statement{pickedCount ? ` and ${pickedCount} file${pickedCount === 1 ? '' : 's'}` : draft.filled.length ? ' and the files already saved in Stripe' : ', with no files,'} go to the customer’s bank through Stripe.
                <strong> This is final.</strong> Stripe takes one submission, so nothing can be added or changed afterwards. The provider is told it has been sent.
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <button disabled={!!busy} onClick={() => send(true)} className="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50">
                  {busy === 'submit' ? 'Sending…' : 'Yes, send it to the bank'}
                </button>
                <button disabled={!!busy} onClick={() => setConfirming(false)} className="rounded-lg border border-amber-300 px-3.5 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100">Not yet</button>
              </div>
            </div>
          )}
          <p className="text-[11px] text-gray-400">
            To accept the chargeback instead (the customer keeps the money and the provider’s held share is reversed), do that in Stripe. Stripe’s dispute fee shows in the Stripe dashboard, not here.
            {!st.livemode && <> Test mode: to rehearse an outcome, replace the whole statement with <code className="rounded bg-gray-100 px-1">winning_evidence</code> or <code className="rounded bg-gray-100 px-1">losing_evidence</code> and send it.</>}
          </p>
        </>
      )}
    </div>
  )
}
