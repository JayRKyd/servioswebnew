import type Stripe from 'stripe'
import { supabase } from '../db/client'
import { stripe } from './stripe'
import { DisputeError, addDisputeMessage } from './disputes'
import { sendEmail } from './notifications'
import { renderNotificationEmail, greetingFor, escapeHtml } from './email-templates'

/**
 * Sending a bank chargeback's evidence to Stripe from the admin case page.
 *
 * The provider adds their side on the case; an admin reads it, edits the
 * statement, picks which files go, and either saves a draft in Stripe or
 * submits. Submitting is final — Stripe passes it to the bank and takes no
 * second submission — so it never happens automatically.
 */

/** Stripe gives each kind of document one slot, one file each. These are the
 *  three that fit a service business. */
export const EVIDENCE_SLOTS = {
  service_documentation: { label: 'Proof the work was done', hint: 'An after photo, a signed job sheet, a completion report' },
  customer_communication: { label: 'Messages with the customer', hint: 'A screenshot of the customer agreeing to or acknowledging the work' },
  uncategorized_file: { label: 'Anything else', hint: 'Any other document that supports the case' },
} as const
export type EvidenceSlot = keyof typeof EVIDENCE_SLOTS

const STRIPE_FILE_TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf' }
/** Stripe's limit for all evidence files on one dispute, together. */
const MAX_TOTAL_BYTES = 4.5 * 1024 * 1024
const MAX_TEXT = 18_000
/** Stripe test mode only: sending exactly one of these as the statement makes
 *  the test bank rule for or against us. */
export const TEST_OUTCOME_WORDS = ['winning_evidence', 'losing_evidence']

export interface EvidenceFile {
  /** `${bucket}:${path}` — what the page sends back to pick a file */
  key: string
  name: string
  from: 'provider' | 'job_photo'
  label: string
  url: string | null
  kind: 'image' | 'pdf' | 'file'
  /** false for formats Stripe won't take (HEIC, WebP, …) */
  accepted: boolean
  addedAt: string | null
}

const ext = (path: string) => path.split('.').pop()?.toLowerCase() ?? ''
const kindOf = (path: string): EvidenceFile['kind'] => ext(path) === 'pdf' ? 'pdf' : ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic'].includes(ext(path)) ? 'image' : 'file'
const london = (iso: string | null | undefined) => iso
  ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  : null
const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`

async function loadCase(disputeId: string) {
  const { data: dispute } = await supabase.from('disputes').select('*').eq('id', disputeId).maybeSingle()
  if (!dispute) throw new DisputeError('Dispute not found', 404)
  if (dispute.source !== 'chargeback' || !dispute.stripe_dispute_id) throw new DisputeError('Only a bank chargeback has evidence to send to Stripe')
  return dispute
}

/** A plain statement of what happened, built from what Servios holds. The
 *  admin edits it before anything is sent. */
async function composeStatement(dispute: Record<string, any>): Promise<{ text: string; facts: { productDescription: string; serviceDate: string | null; customerName: string | null; customerEmail: string | null } }> {
  const { data: b } = await supabase.from('bookings')
    .select('id, booking_number, created_at, accepted_at, started_at, completed_at, customer_confirmed_at, scheduled_date, scheduled_time_start, total_amount, service_address, customer_id, provider_id, service:services(title)')
    .eq('id', dispute.booking_id).maybeSingle()
  const [{ data: cp }, { data: pp }, { data: pay }, { data: msgs }, { data: conv }, { count: photoCount }] = await Promise.all([
    b?.customer_id ? supabase.from('customer_profiles').select('user_id, first_name, last_name').eq('id', b.customer_id).maybeSingle() : Promise.resolve({ data: null }),
    b?.provider_id ? supabase.from('provider_profiles').select('user_id, business_name, first_name, last_name').eq('id', b.provider_id).maybeSingle() : Promise.resolve({ data: null }),
    dispute.payment_id ? supabase.from('payments').select('amount, created_at, captured_at, payment_metadata').eq('id', dispute.payment_id).maybeSingle() : Promise.resolve({ data: null }),
    supabase.from('dispute_messages').select('body, created_at, sender_role').eq('dispute_id', dispute.id).eq('sender_role', 'provider').order('created_at'),
    supabase.from('conversations').select('id').eq('booking_id', dispute.booking_id).maybeSingle(),
    supabase.from('booking_photos').select('id', { count: 'exact', head: true }).eq('booking_id', dispute.booking_id),
  ])
  const customerEmail = cp?.user_id ? (await supabase.auth.admin.getUserById(cp.user_id)).data.user?.email ?? null : null
  const customerName = `${cp?.first_name ?? ''} ${cp?.last_name ?? ''}`.trim() || null
  const providerName = pp?.business_name?.trim() || `${pp?.first_name ?? ''} ${pp?.last_name ?? ''}`.trim() || 'the service provider'
  const service = String((b?.service as any)?.title ?? 'a booked service')
  const ref = b?.booking_number ? String(b.booking_number) : ''
  const amount = pounds(Number(pay?.amount ?? b?.total_amount ?? 0))
  const card = pay?.payment_metadata?.card as { brand?: string; last4?: string } | undefined
  const sa = b?.service_address
  const address = !sa ? null : typeof sa === 'string' ? sa : (sa.formatted_address ?? [sa.line1, sa.city, sa.postcode].filter(Boolean).join(', '))

  let chat: { sender_id: string; message_text: string; created_at: string }[] = []
  if (conv?.id) {
    const { data } = await supabase.from('messages').select('sender_id, message_text, created_at').eq('conversation_id', conv.id).order('created_at').limit(40)
    chat = data ?? []
  }

  const timeline = [
    [b?.created_at, `${customerName ?? 'The customer'} requested the booking while signed in to their Servios account`],
    [b?.accepted_at, `${providerName} accepted the booking`],
    [pay?.created_at, `the customer authorised ${amount} on their card${card?.last4 ? ` (${String(card.brand ?? 'card').replace(/^\w/, c => c.toUpperCase())} ending ${card.last4})` : ''}; this was a hold, with nothing charged yet`],
    [b?.started_at, `${providerName} marked the work as started`],
    [b?.completed_at, `${providerName} marked the work as complete`],
    [b?.customer_confirmed_at, 'the customer confirmed in their Servios account that the job was complete, which is what triggered the charge'],
    [pay?.captured_at, `${amount} was charged`],
  ].filter(([at]) => at).map(([at, what]) => `- ${london(at as string)}: ${what}`)

  const lines = [
    `Servios is a UK marketplace where customers book and pay local tradespeople. This payment was for a service the cardholder booked, received and then confirmed as complete in their own account before any money was taken.`,
    '',
    `Booking${ref ? ` ${ref}` : ''}: ${service}, carried out by ${providerName}${b?.scheduled_date ? ` on ${new Date(`${b.scheduled_date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}` : ''}.`,
    customerName || customerEmail ? `Customer account: ${[customerName, customerEmail].filter(Boolean).join(', ')}.` : '',
    address ? `Service address: ${address}.` : '',
    '',
    'Timeline (UK time):',
    ...timeline,
    '',
    b?.customer_confirmed_at
      ? 'Servios only charges the card after the customer confirms completion. Until then the amount is an authorisation the customer can cancel.'
      : 'The customer had not yet confirmed completion in their account when this dispute was raised.',
    (photoCount ?? 0) > 0 ? `The provider uploaded ${photoCount} job photo${photoCount === 1 ? '' : 's'} to the booking. The clearest is attached.` : '',
  ]

  if (msgs?.length) {
    lines.push('', `Statement from ${providerName}:`)
    for (const m of msgs) lines.push(`"${String(m.body).trim()}" (${london(m.created_at)})`)
  }
  if (chat.length) {
    lines.push('', `Messages between the customer and the provider on Servios about this job (${chat.length}):`)
    for (const m of chat.slice(0, 25)) lines.push(`- ${london(m.created_at)}, ${m.sender_id === cp?.user_id ? 'customer' : 'provider'}: ${String(m.message_text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)}`)
  }

  return {
    text: lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n').trim().slice(0, MAX_TEXT),
    facts: {
      productDescription: `${service}${ref ? ` (booking ${ref})` : ''}, an in-person trade service booked through Servios and carried out by ${providerName}.`,
      serviceDate: b?.scheduled_date ?? null,
      customerName, customerEmail,
    },
  }
}

async function candidateFiles(dispute: Record<string, any>): Promise<EvidenceFile[]> {
  const [{ data: msgs }, { data: photos }] = await Promise.all([
    supabase.from('dispute_messages').select('attachments, created_at, sender_role').eq('dispute_id', dispute.id).order('created_at'),
    supabase.from('booking_photos').select('storage_path, url, type, created_at').eq('booking_id', dispute.booking_id).order('created_at'),
  ])
  const raw: Omit<EvidenceFile, 'url'>[] = []
  for (const m of msgs ?? []) {
    for (const path of (Array.isArray(m.attachments) ? m.attachments : []) as string[]) {
      raw.push({ key: `dispute-evidence:${path}`, name: path.split('/').pop()?.replace(/^\d+-/, '') ?? 'file', from: 'provider', label: m.sender_role === 'provider' ? 'Added by the provider' : 'Added on the case', kind: kindOf(path), accepted: ext(path) in STRIPE_FILE_TYPES, addedAt: m.created_at })
    }
  }
  for (const ph of photos ?? []) {
    const path = (ph.storage_path ?? ph.url) as string | null
    if (!path) continue
    raw.push({ key: `booking-photos:${path}`, name: path.split('/').pop() ?? 'photo', from: 'job_photo', label: `Job photo (${ph.type ?? 'photo'})`, kind: kindOf(path), accepted: ext(path) in STRIPE_FILE_TYPES, addedAt: ph.created_at })
  }
  const out: EvidenceFile[] = []
  for (const bucket of ['dispute-evidence', 'booking-photos']) {
    const mine = raw.filter(f => f.key.startsWith(`${bucket}:`))
    if (!mine.length) continue
    const { data } = await supabase.storage.from(bucket).createSignedUrls(mine.map(f => f.key.slice(bucket.length + 1)), 900)
    const byPath: Record<string, string> = {}
    for (const s of data ?? []) if (s.path && s.signedUrl) byPath[s.path] = s.signedUrl
    for (const f of mine) out.push({ ...f, url: byPath[f.key.slice(bucket.length + 1)] ?? null })
  }
  return out
}

function stripeState(sd: Stripe.Dispute) {
  const dueBy = sd.evidence_details?.due_by ? new Date(sd.evidence_details.due_by * 1000).toISOString() : null
  return {
    id: sd.id,
    status: sd.status,
    /** Evidence can still be sent */
    canSend: ['needs_response', 'warning_needs_response'].includes(sd.status),
    dueBy,
    pastDue: !!sd.evidence_details?.past_due,
    hasDraft: !!sd.evidence_details?.has_evidence,
    submissions: sd.evidence_details?.submission_count ?? 0,
    amount: sd.amount,
    reason: sd.reason,
    livemode: sd.livemode,
  }
}

async function tellProviderEvidenceSent(dispute: Record<string, any>, fileCount: number) {
  const providerUserId = dispute.filed_against as string | null
  if (!providerUserId) return
  const [{ data: pp }, { data: b }] = await Promise.all([
    supabase.from('provider_profiles').select('first_name').eq('user_id', providerUserId).maybeSingle(),
    supabase.from('bookings').select('booking_number, service:services(title)').eq('id', dispute.booking_id).maybeSingle(),
  ])
  const service = String((b?.service as any)?.title ?? 'your job')
  const ref = b?.booking_number ? String(b.booking_number) : ''
  const held = `£${(Number(dispute.held_amount ?? 0) / 100).toFixed(2)}`
  await supabase.from('notifications').insert({
    user_id: providerUserId, notification_type: 'dispute_message',
    title: `Evidence sent to the bank — ${dispute.dispute_number}`,
    body: `Servios has sent its response for ${service}${ref ? ` (${ref})` : ''}, including what you gave us. The bank decides, usually within a few weeks. ${held} stays on hold until then.`,
    data: { booking_id: dispute.booking_id, dispute_id: dispute.id },
  })
  const { data: u } = await supabase.auth.admin.getUserById(providerUserId)
  if (!u?.user?.email) return
  await sendEmail(u.user.email, `Evidence sent to the bank — case ${dispute.dispute_number}${ref ? ` · ${ref}` : ''}`, renderNotificationEmail({
    tone: 'info', badge: 'Evidence sent', greeting: greetingFor(pp?.first_name),
    heading: 'We’ve sent the evidence to the bank',
    body: `Servios has sent its response to the customer’s bank${fileCount ? `, with ${fileCount} file${fileCount === 1 ? '' : 's'}` : ''}, including what you gave us. The bank decides the outcome, not Servios, and that usually takes a few weeks. <strong>${held} of your payout stays on hold</strong> until it rules, and we’ll tell you as soon as we hear. There is nothing more you need to do.`,
    details: [
      { label: 'Case', value: escapeHtml(String(dispute.dispute_number)) },
      { label: 'Job', value: escapeHtml(service) },
      ...(ref ? [{ label: 'Booking', value: escapeHtml(ref) }] : []),
      { label: 'On hold', value: held },
    ],
    ctaLabel: 'View the case', ctaPath: `/provider/bookings/${dispute.booking_id}#problem`,
    preheader: `Our response for ${service} is with the bank. ${held} stays on hold until it rules.`,
  }))
}

/** Everything the admin page needs to prepare the evidence. */
export async function loadEvidenceDraft(disputeId: string) {
  const dispute = await loadCase(disputeId)
  const [sd, statement, files] = await Promise.all([
    stripe.disputes.retrieve(dispute.stripe_dispute_id as string),
    composeStatement(dispute),
    candidateFiles(dispute),
  ])
  const saved = sd.evidence?.uncategorized_text?.trim() || null
  return {
    stripe: stripeState(sd),
    /** A draft already saved in Stripe wins over a freshly built statement */
    text: saved ?? statement.text,
    textIsSavedDraft: !!saved,
    suggestedText: statement.text,
    files,
    slots: EVIDENCE_SLOTS,
    /** Which slots already hold a file in Stripe from an earlier save */
    filled: (Object.keys(EVIDENCE_SLOTS) as EvidenceSlot[]).filter(s => !!sd.evidence?.[s]),
    maxText: MAX_TEXT,
  }
}

export interface SendEvidenceInput {
  disputeId: string
  actorId: string
  text: string
  /** slot → file key from loadEvidenceDraft */
  files: Partial<Record<EvidenceSlot, string>>
  /** false saves a draft in Stripe; true sends it to the bank (final) */
  submit: boolean
}

export async function sendEvidence(input: SendEvidenceInput) {
  const dispute = await loadCase(input.disputeId)
  const text = input.text.trim()
  const sd = await stripe.disputes.retrieve(dispute.stripe_dispute_id as string)
  // In Stripe's test mode these two exact statements decide the outcome, which
  // is the only way to rehearse a won or lost chargeback
  const rehearsal = !sd.livemode && TEST_OUTCOME_WORDS.includes(text)
  if (text.length < 40 && !rehearsal) throw new DisputeError('Write a statement for the bank first (a few sentences at least)')
  if (text.length > MAX_TEXT) throw new DisputeError(`The statement is too long — keep it under ${MAX_TEXT.toLocaleString('en-GB')} characters`)

  if (!stripeState(sd).canSend) {
    throw new DisputeError(sd.status === 'under_review'
      ? 'Evidence has already been submitted for this chargeback. The bank is reviewing it and Stripe takes no second submission.'
      : `This chargeback is ${sd.status.replace(/_/g, ' ')} in Stripe, so evidence can no longer be sent.`, 409)
  }

  // Only files this case actually has may be sent
  const allowed = new Map((await candidateFiles(dispute)).map(f => [f.key, f]))
  const chosen = (Object.keys(EVIDENCE_SLOTS) as EvidenceSlot[]).flatMap(slot => {
    const key = input.files[slot]
    if (!key) return []
    const file = allowed.get(key)
    if (!file) throw new DisputeError('One of the chosen files is not part of this case — reload the page and choose again')
    if (!file.accepted) throw new DisputeError(`${file.name} can’t be sent: Stripe accepts JPG, PNG and PDF only`)
    return [{ slot, file }]
  })
  if (new Set(chosen.map(c => c.file.key)).size !== chosen.length) throw new DisputeError('The same file is chosen twice — each file can go in one place only')

  // Fetch from storage, check the combined size, then hand each to Stripe
  let total = 0
  const downloaded: { slot: EvidenceSlot; file: EvidenceFile; data: Buffer }[] = []
  for (const c of chosen) {
    const sep = c.file.key.indexOf(':')
    const { data, error } = await supabase.storage.from(c.file.key.slice(0, sep)).download(c.file.key.slice(sep + 1))
    if (error || !data) throw new DisputeError(`Could not read ${c.file.name} from storage — try again`)
    const buf = Buffer.from(await data.arrayBuffer())
    total += buf.length
    downloaded.push({ ...c, data: buf })
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new DisputeError(`The chosen files come to ${(total / 1024 / 1024).toFixed(1)} MB. Stripe allows 4.5 MB in total across all evidence files — pick fewer or smaller files.`)
  }

  const evidence: Stripe.DisputeUpdateParams.Evidence = { uncategorized_text: text }
  for (const d of downloaded) {
    const uploaded = await stripe.files.create({
      purpose: 'dispute_evidence',
      file: { data: d.data, name: d.file.name.slice(-80), type: STRIPE_FILE_TYPES[ext(d.file.name)] ?? 'application/octet-stream' },
    })
    evidence[d.slot] = uploaded.id
  }
  const { facts } = await composeStatement(dispute)
  evidence.product_description = facts.productDescription.slice(0, 1000)
  if (facts.serviceDate) evidence.service_date = facts.serviceDate
  if (facts.customerName) evidence.customer_name = facts.customerName
  if (facts.customerEmail) evidence.customer_email_address = facts.customerEmail

  const updated = await stripe.disputes.update(sd.id, { evidence, submit: input.submit })

  // Everything Stripe now holds goes to the bank — files from an earlier
  // draft as well as the ones chosen this time
  const inStripe = (Object.keys(EVIDENCE_SLOTS) as EvidenceSlot[]).filter(slot => !!updated.evidence?.[slot])
  const fileNote = inStripe.length ? ` with ${inStripe.length} file${inStripe.length === 1 ? '' : 's'} (${inStripe.map(slot => EVIDENCE_SLOTS[slot].label.toLowerCase()).join(', ')})` : ' with no files'
  if (input.submit) {
    // Status first, so the thread line below is a status note rather than a
    // message that triggers the generic "Servios replied" email
    await supabase.from('disputes').update({ status: 'under_review' }).eq('id', dispute.id).in('status', ['open', 'awaiting_provider', 'awaiting_customer'])
    await addDisputeMessage({
      disputeId: dispute.id, senderId: null, role: 'system', visibleTo: 'provider',
      body: 'Servios sent its response to the customer’s bank, including what the provider gave. The bank now decides.',
    })
    // The provider is waiting to hear their evidence went in: bell and email
    try { await tellProviderEvidenceSent(dispute, inStripe.length) } catch (e) { console.error('evidence-sent notification failed:', e) }
  }
  await addDisputeMessage({
    disputeId: dispute.id, senderId: input.actorId, role: 'admin', visibleTo: 'admin',
    body: input.submit
      ? `Evidence submitted to the bank through Stripe${fileNote}. This is final; Stripe takes no second submission.`
      : `Evidence saved in Stripe as a draft${fileNote}. Not sent yet, but Stripe sends a saved draft to the bank by itself at the deadline.`,
  })

  return { stripe: stripeState(updated), submitted: input.submit, files: downloaded.map(d => ({ slot: d.slot, name: d.file.name })), textLength: text.length }
}
