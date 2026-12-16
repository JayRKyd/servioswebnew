import Stripe from 'stripe'
import { supabase } from '../db/client'
import { stripe } from './stripe'
import { sendEmail } from './notifications'
import { renderNotificationEmail, greetingFor, escapeHtml, poundsFromCents, ukDate } from './email-templates'
import { getSettings } from './settings'
import { syncProviderShare, payoutTermsFor, PAYMENT_COLUMNS, type PayoutDelayReason } from './payments'
import { OPEN_STATUSES } from './disputes'
import { payoutHealth, payoutDueOn, type PayoutHealth } from './bank-payouts'

/**
 * Admin payout oversight. A captured payment's provider share is in one of:
 *   held      — an open dispute holds part/all of it
 *   owed      — captured, not yet paid to the provider
 *   clearing  — transferred to the provider's Stripe balance, bank date ahead
 *   paid_out  — reached the provider (Stripe payout past clearing, or a
 *               manual payout the team recorded)
 */
export type PayoutState = 'held' | 'owed' | 'clearing' | 'paid_out' | 'refunded' | 'charged_back' | 'payout_failed'

/** What Servios has in Stripe right now. A transfer to a provider comes out
 *  of "available", so this is what limits "Transfer via Stripe". */
export async function platformBalance(): Promise<{ available: number; pending: number } | null> {
  if (!process.env.STRIPE_SECRET_KEY?.trim()) return null
  try {
    const b = await stripe.balance.retrieve()
    const gbp = (list: { amount: number; currency: string }[]) => list.filter(x => x.currency === 'gbp').reduce((n, x) => n + x.amount, 0)
    return { available: gbp(b.available), pending: gbp(b.pending) }
  } catch (e) {
    console.error('balance lookup failed:', e)
    return null
  }
}

export interface PayoutRow {
  paymentId: string
  bookingId: string
  bookingNumber: string | null
  service: string | null
  customerName: string
  scheduledDate: string | null
  capturedAt: string | null
  gross: number
  refunded: number
  commission: number
  net: number
  held: number
  transferred: number
  releasedAt: string | null
  payoutMethod: string | null
  payoutReference: string | null
  clearsOn: string | null
  state: PayoutState
  disputeNumber: string | null
  /** The open hold is a bank chargeback, not a customer problem report */
  chargeback: boolean
  /** Bank payout sent by Servios: when, and what Stripe said about it */
  bankPaidAt: string | null
  bankStatus: string | null
  bankError: string | null
}

export interface ProviderPayouts {
  profileId: string
  userId: string
  name: string
  email: string | null
  avatarUrl: string | null
  connect: 'active' | 'pending' | 'restricted' | 'not_connected'
  payoutDelayDays: number
  delayReason: PayoutDelayReason
  delayOverride: number | null
  delayOverrideReason: string | null
  jobsDone: number
  jobThreshold: number
  upheld: { at: string; jobsSince: number; jobsNeeded: number; daysSince: number; daysNeeded: number; cleared: boolean } | null
  owed: number
  held: number
  clearing: number
  paidOut: number
  payments: PayoutRow[]
}

export async function loadPayouts(): Promise<{ providers: ProviderPayouts[]; totals: { owed: number; held: number; clearing: number; paidOut: number; commission: number; commissionAtRisk: number; owedConnected: number }; balance: { available: number; pending: number } | null; health: PayoutHealth }> {
  const settings = await getSettings()
  const [{ data: payments, error }, { data: disputes }, { data: lostCb }, balance, health] = await Promise.all([
    supabase.from('payments')
      .select(`${PAYMENT_COLUMNS}, payout_method, payout_reference, released_by, booking:bookings!inner(id, booking_number, provider_id, customer_id, scheduled_date, service:services(title))`)
      .in('payment_status', ['succeeded', 'partially_refunded', 'refunded'])
      .order('captured_at', { ascending: false })
      .limit(1000),
    supabase.from('disputes').select('booking_id, dispute_number, held_amount, source').in('status', OPEN_STATUSES as unknown as string[]),
    supabase.from('disputes').select('booking_id, dispute_number').eq('resolution_type', 'chargeback_lost'),
    platformBalance(),
    payoutHealth(),
  ])
  // Bank-payout columns are read on their own so a database without them still loads
  const bank: Record<string, { payout_due_on: string | null; bank_paid_at: string | null; bank_payout_status: string | null; bank_payout_error: string | null }> = {}
  {
    const ids = (payments ?? []).map((p: any) => p.id)
    const { data: extra } = ids.length ? await supabase.from('payments').select('id, payout_due_on, bank_paid_at, bank_payout_status, bank_payout_error').in('id', ids) : { data: [] as any[] }
    for (const e of (extra ?? []) as any[]) bank[e.id] = e
  }
  const lostByBooking: Record<string, string> = Object.fromEntries((lostCb ?? []).map(d => [d.booking_id, d.dispute_number]))
  if (error) throw error

  const holdByBooking: Record<string, { amount: number; number: string; chargeback: boolean }> = {}
  for (const d of disputes ?? []) {
    const cur = holdByBooking[d.booking_id] ?? { amount: 0, number: d.dispute_number, chargeback: false }
    const cb = d.source === 'chargeback'
    holdByBooking[d.booking_id] = { amount: cur.amount + Number(d.held_amount ?? 0), number: cb || !cur.chargeback ? d.dispute_number : cur.number, chargeback: cur.chargeback || cb }
  }

  const providerIds = Array.from(new Set((payments ?? []).map((p: any) => p.booking?.provider_id).filter(Boolean))) as string[]
  const customerIds = Array.from(new Set((payments ?? []).map((p: any) => p.booking?.customer_id).filter(Boolean))) as string[]
  const [{ data: profiles }, { data: customers }] = await Promise.all([
    providerIds.length ? supabase.from('provider_profiles').select('id, user_id, business_name, first_name, last_name, profile_image_url, stripe_account_status, payout_delay_days').in('id', providerIds) : Promise.resolve({ data: [] as any[] }),
    customerIds.length ? supabase.from('customer_profiles').select('id, first_name, last_name').in('id', customerIds) : Promise.resolve({ data: [] as any[] }),
  ])
  const userIds = (profiles ?? []).map(p => p.user_id)
  const { data: users } = userIds.length ? await supabase.from('users').select('id, email').in('id', userIds) : { data: [] as any[] }
  const emailByUser = Object.fromEntries((users ?? []).map(u => [u.id, u.email]))
  const customerById = Object.fromEntries((customers ?? []).map(c => [c.id, `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || 'Customer']))

  const termsList = await Promise.all((profiles ?? []).map(p => payoutTermsFor(p.id).catch(() => null)))
  const termsById = Object.fromEntries((profiles ?? []).map((p, i) => [p.id, termsList[i]]))

  const byProvider: Record<string, ProviderPayouts> = {}
  for (const p of profiles ?? []) {
    const terms = termsById[p.id]
    byProvider[p.id] = {
      profileId: p.id, userId: p.user_id,
      name: p.business_name?.trim() || `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || 'Provider',
      email: emailByUser[p.user_id] ?? null,
      avatarUrl: p.profile_image_url ?? null,
      connect: (p.stripe_account_status as ProviderPayouts['connect']) ?? 'not_connected',
      payoutDelayDays: Number(terms?.days ?? p.payout_delay_days ?? settings.payout_delay_days),
      delayReason: terms?.reason ?? 'standard',
      delayOverride: terms?.override ?? null,
      delayOverrideReason: terms?.overrideReason ?? null,
      jobsDone: terms?.jobsDone ?? 0,
      jobThreshold: terms?.jobThreshold ?? settings.new_provider_job_threshold,
      upheld: terms?.upheld ?? null,
      owed: 0, held: 0, clearing: 0, paidOut: 0, payments: [],
    }
  }

  const totals = { owed: 0, held: 0, clearing: 0, paidOut: 0, commission: 0, commissionAtRisk: 0, owedConnected: 0 }
  for (const p of (payments ?? []) as any[]) {
    const prov = byProvider[p.booking?.provider_id]
    if (!prov) continue
    const gross = Number(p.amount ?? 0)
    const refunded = Number(p.refund_amount ?? 0)
    const commission = Number(p.platform_fee_amount ?? 0)
    const net = Number(p.provider_payout_amount ?? 0)
    const hold = holdByBooking[p.booking_id]
    const held = Math.min(hold?.amount ?? 0, net)
    const transferred = Number(p.transferred_amount ?? 0) - Number(p.reversed_amount ?? 0)
    const connected = prov.connect === 'active'
    // The clearing delay runs from when the money reached the provider's
    // Stripe balance — for someone who connected their bank later, that is
    // the transfer date, not the day the customer paid
    // The day the daily check sends this to the bank: stamped on the payment
    // when it was transferred, else worked out from the provider's delay today
    const bk = bank[p.id]
    const dueOn = bk?.payout_due_on ?? payoutDueOn(p.captured_at, prov.payoutDelayDays)
    const clearsOn = dueOn ? new Date(`${dueOn}T12:00:00Z`) : null
    const lostNumber = lostByBooking[p.booking_id] ?? null
    const manual = !!p.payout_method && p.payout_method !== 'stripe'

    let state: PayoutState
    if (net <= 0 && refunded >= gross) state = lostNumber ? 'charged_back' : 'refunded'
    else if (held > 0) state = 'held'
    else if (manual) state = 'paid_out'
    else if (connected && transferred >= net && net > 0) {
      state = bk?.bank_paid_at ? 'paid_out' : bk?.bank_payout_status === 'failed' ? 'payout_failed' : 'clearing'
    }
    else state = 'owed'

    const row: PayoutRow = {
      paymentId: p.id, bookingId: p.booking_id, bookingNumber: p.booking?.booking_number ?? null,
      service: p.booking?.service?.title ?? null, customerName: customerById[p.booking?.customer_id] ?? 'Customer',
      scheduledDate: p.booking?.scheduled_date ?? null, capturedAt: p.captured_at ?? null,
      gross, refunded, commission, net, held, transferred,
      releasedAt: p.released_at ?? null, payoutMethod: p.payout_method ?? null, payoutReference: p.payout_reference ?? null,
      clearsOn: clearsOn?.toISOString() ?? null, state, disputeNumber: hold?.number ?? lostNumber, chargeback: !!hold?.chargeback,
      bankPaidAt: bk?.bank_paid_at ?? null, bankStatus: bk?.bank_payout_status ?? null, bankError: bk?.bank_payout_error ?? null,
    }
    prov.payments.push(row)
    // The bank has taken a charged-back payment away, so its commission is not
    // earned unless the chargeback is won. Count it apart until the bank rules.
    if (hold?.chargeback) totals.commissionAtRisk += commission
    else totals.commission += commission
    const free = Math.max(0, net - held)
    if (state === 'held') { prov.held += held; totals.held += held; prov.owed += free; totals.owed += free }
    else if (state === 'owed') { prov.owed += net; totals.owed += net; if (connected) totals.owedConnected += net }
    else if (state === 'clearing' || state === 'payout_failed') { prov.clearing += net; totals.clearing += net }
    else if (state === 'paid_out') { prov.paidOut += net; totals.paidOut += net }
  }

  const providers = Object.values(byProvider)
    .filter(p => p.payments.length > 0)
    .sort((a, b) => (b.owed + b.held) - (a.owed + a.held) || a.name.localeCompare(b.name))
  return { providers, totals, balance, health }
}

/** Tell a provider that money owed from earlier jobs has now been sent to
 *  their Stripe balance (someone who connected their bank after doing jobs). */
async function notifyTransferred(providerProfileId: string, movedPence: number, jobs: number) {
  const { data: pp } = await supabase.from('provider_profiles').select('user_id, first_name, payout_delay_days').eq('id', providerProfileId).maybeSingle()
  if (!pp?.user_id) return
  const amount = poundsFromCents(movedPence)
  const delay = Number(pp.payout_delay_days ?? 7)
  const arrives = ukDate(new Date(Date.now() + delay * 86_400_000).toISOString().slice(0, 10))
  await supabase.from('notifications').insert({
    user_id: pp.user_id, notification_type: 'payout_transferred',
    title: `${amount} sent to your Stripe balance`,
    body: `Payment for ${jobs} earlier job${jobs === 1 ? '' : 's'} is on its way. It clears to your bank around ${arrives}.`,
    data: { href: '/provider/earnings' },
  })
  const { data: u } = await supabase.auth.admin.getUserById(pp.user_id)
  if (!u?.user?.email) return
  await sendEmail(u.user.email, `${amount} sent to your Stripe balance — clears to your bank ${arrives}`, renderNotificationEmail({
    tone: 'success', badge: 'Payment', greeting: greetingFor(pp.first_name),
    heading: `${amount} sent to your Stripe balance`,
    body: `Servios has sent you the money owed for ${jobs} job${jobs === 1 ? '' : 's'} you completed before your bank was connected. It is in your Stripe balance now and clears to your bank around <strong>${escapeHtml(arrives)}</strong>, after the ${delay}-day clearing period.`,
    details: [{ label: 'Amount', value: amount }, { label: 'Jobs covered', value: String(jobs) }, { label: 'Clears to bank', value: escapeHtml(arrives) }],
    ctaLabel: 'View earnings', ctaPath: '/provider/earnings',
    preheader: `${amount} for ${jobs} earlier job${jobs === 1 ? '' : 's'}, clearing around ${arrives}`,
  }))
}

/** Record that the team paid the provider for these payments (bank transfer
 *  outside Stripe), or push the Stripe transfer for a connected provider. */
export async function releasePayments(opts: { paymentIds: string[]; actorId: string; method: 'manual' | 'stripe'; reference?: string | null; notes?: string | null; overrideHold?: boolean }) {
  const { data: rows, error } = await supabase.from('payments').select(`${PAYMENT_COLUMNS}, payout_method, booking:bookings(booking_id:id, provider_id)`).in('id', opts.paymentIds)
  if (error) throw error
  const results: { paymentId: string; outcome: string }[] = []
  const moved: Record<string, { pence: number; jobs: number }> = {}
  for (const p of (rows ?? []) as any[]) {
    if (!['succeeded', 'partially_refunded'].includes(p.payment_status)) { results.push({ paymentId: p.id, outcome: `skipped: payment is ${p.payment_status}` }); continue }
    if (p.payout_method && p.payout_method !== 'stripe') { results.push({ paymentId: p.id, outcome: 'already recorded as paid out' }); continue }
    const { data: open } = await supabase.from('disputes').select('dispute_number').eq('booking_id', p.booking_id).in('status', OPEN_STATUSES as unknown as string[]).limit(1).maybeSingle()
    if (open && !opts.overrideHold) { results.push({ paymentId: p.id, outcome: `skipped: open dispute ${open.dispute_number}` }); continue }

    if (opts.method === 'stripe') {
      try {
        const sync = await syncProviderShare(p.id)
        if (sync.mode === 'stripe' && sync.moved > 0) {
          const pid = (p.booking as any)?.provider_id as string | undefined
          if (pid) { moved[pid] = moved[pid] ?? { pence: 0, jobs: 0 }; moved[pid].pence += sync.moved; moved[pid].jobs += 1 }
          results.push({ paymentId: p.id, outcome: `transferred £${(sync.moved / 100).toFixed(2)}` })
        } else if (sync.mode === 'stripe') {
          results.push({ paymentId: p.id, outcome: 'skipped: already transferred' })
        } else {
          results.push({ paymentId: p.id, outcome: 'skipped: this provider has no connected bank account — use “Record as paid out”' })
        }
      } catch (e) {
        if (!(e instanceof Stripe.errors.StripeError)) throw e
        const need = Math.max(0, Number(p.provider_payout_amount ?? 0) - (Number(p.transferred_amount ?? 0) - Number(p.reversed_amount ?? 0)))
        if (e.code === 'balance_insufficient') {
          const bal = await platformBalance()
          results.push({ paymentId: p.id, outcome: `failed: Servios’s Stripe balance is too low. This transfer needs £${(need / 100).toFixed(2)} and £${((bal?.available ?? 0) / 100).toFixed(2)} is available${bal && bal.pending > 0 ? ` (£${(bal.pending / 100).toFixed(2)} more is still pending)` : ''}. Add funds to the Stripe balance, or pay by bank transfer and use “Record as paid out”.` })
        } else {
          results.push({ paymentId: p.id, outcome: `failed: Stripe refused the transfer — ${e.message}` })
        }
      }
      continue
    }
    await supabase.from('payments').update({
      payout_method: 'manual',
      payout_reference: opts.reference ?? null,
      released_at: new Date().toISOString(),
      released_by: opts.actorId,
    }).eq('id', p.id)
    results.push({ paymentId: p.id, outcome: 'recorded as paid out manually' })
  }
  for (const [providerProfileId, m] of Object.entries(moved)) {
    try { await notifyTransferred(providerProfileId, m.pence, m.jobs) } catch (e) { console.error('transfer notification failed:', e) }
  }
  return results
}
