import Stripe from 'stripe'
import { supabase } from '../db/client'
import { stripe } from './stripe'
import { sendEmail } from './notifications'
import { renderNotificationEmail, greetingFor, escapeHtml, poundsFromCents, ukDate } from './email-templates'

/**
 * Servios sends each provider's money to their bank itself.
 *
 * Stripe's payout schedule on a provider's account ("14 day rolling") only
 * delays card payments taken ON that account. Ours are taken on the Servios
 * account and transferred, and transferred money is released by Stripe when
 * the customer's original charge clears (about 7 days), then paid out the
 * next morning — so the 7 / 14-day clearing period was never applied.
 *
 * Provider accounts are therefore on MANUAL payouts. Once a day this run
 * sends every payment whose clearing date has passed. Until then the money
 * sits in the provider's Stripe balance, where a dispute can still pull it
 * back. Every run is logged in payout_runs so an admin can see that it ran.
 */

const OPEN_DISPUTE = ['open', 'under_review', 'awaiting_customer', 'awaiting_provider']
/** Stripe won't pay out less than this in GBP. */
const MIN_PAYOUT_PENCE = 100
/** A payment still unpaid this many days after its date is reported as stuck. */
export const STUCK_AFTER_DAYS = 3
/** No finished check for this long = the daily check is not running. */
export const STALE_AFTER_HOURS = 26

const londonDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Europe/London' }) // YYYY-MM-DD
const addDays = (isoDate: string, days: number) => { const d = new Date(`${isoDate}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10) }

/** The day a payment may go to the bank: the day the customer paid (UK date)
 *  plus the provider's clearing period. */
export function payoutDueOn(capturedAt: string | null | undefined, delayDays: number): string | null {
  if (!capturedAt) return null
  return addDays(londonDate(new Date(capturedAt)), delayDays)
}

interface PayRow {
  id: string; booking_id: string; captured_at: string | null; transferred_amount: number | null; reversed_amount: number | null
  payment_status: string; payout_method: string | null
  payout_due_on: string | null; bank_paid_at: string | null; bank_payout_id: string | null; bank_payout_status: string | null
}
interface ProviderResult {
  profileId: string; name: string; adopted: boolean
  sent: { amount: number; payments: number; payoutId: string } | null
  waiting: number; waitingAmount: number; stuck: number
  failed: string | null
}

const gbp = (list: { amount: number; currency: string }[] | undefined) => (list ?? []).filter(x => x.currency === 'gbp').reduce((n, x) => n + x.amount, 0)

async function adminUsers(): Promise<{ id: string; email: string | null }[]> {
  const { data } = await supabase.from('users').select('id, email').contains('roles', ['admin'])
  return (data ?? []) as { id: string; email: string | null }[]
}

async function tellProviderSent(userId: string, firstName: string | null, amount: number, jobs: number) {
  const money = poundsFromCents(amount)
  await supabase.from('notifications').insert({
    user_id: userId, notification_type: 'payout_sent',
    title: `${money} sent to your bank`,
    body: `Payment for ${jobs} job${jobs === 1 ? '' : 's'} has cleared and is on its way to your bank account. It usually arrives within 1 to 2 working days.`,
    data: { href: '/provider/earnings' },
  })
  const { data: u } = await supabase.auth.admin.getUserById(userId)
  if (!u?.user?.email) return
  await sendEmail(u.user.email, `${money} sent to your bank`, renderNotificationEmail({
    tone: 'success', badge: 'Paid to your bank', greeting: greetingFor(firstName),
    heading: `${money} is on its way to your bank`,
    body: `The clearing period has passed for ${jobs} job${jobs === 1 ? '' : 's'}, so Servios has sent the money to your bank account. It usually arrives within 1 to 2 working days, depending on your bank.`,
    details: [{ label: 'Amount', value: money }, { label: 'Jobs covered', value: String(jobs) }, { label: 'Sent on', value: escapeHtml(ukDate(new Date().toISOString().slice(0, 10))) }],
    ctaLabel: 'View earnings', ctaPath: '/provider/earnings',
    preheader: `${money} for ${jobs} job${jobs === 1 ? '' : 's'} has cleared`,
  }))
}

/** Tell every admin, by bell and email, that something needs looking at. */
export async function alertAdmins(subject: string, heading: string, body: string, details: { label: string; value: string }[]) {
  const admins = await adminUsers()
  await Promise.all(admins.map(a => supabase.from('notifications').insert({
    user_id: a.id, notification_type: 'payout_problem', title: subject, body: body.replace(/<[^>]+>/g, ''), data: { href: '/admin/payouts' },
  })))
  await Promise.all(admins.filter(a => a.email).map(a => sendEmail(a.email as string, subject, renderNotificationEmail({
    tone: 'problem', badge: 'Payouts need attention', heading, body, details,
    ctaLabel: 'Open Payouts', ctaPath: '/admin/payouts', preheader: subject,
  }))))
}

async function processProvider(pp: { id: string; user_id: string; first_name: string | null; last_name: string | null; business_name: string | null; stripe_account_id: string; payout_delay_days: number | null }, runId: string, today: string): Promise<ProviderResult> {
  const name = pp.business_name?.trim() || `${pp.first_name ?? ''} ${pp.last_name ?? ''}`.trim() || 'Provider'
  const result: ProviderResult = { profileId: pp.id, name, adopted: false, sent: null, waiting: 0, waitingAmount: 0, stuck: 0, failed: null }
  const acct = pp.stripe_account_id
  const opts = { stripeAccount: acct }

  const { data: rows, error } = await supabase.from('payments')
    .select('id, booking_id, captured_at, transferred_amount, reversed_amount, payment_status, payout_method, payout_due_on, bank_paid_at, bank_payout_id, bank_payout_status, booking:bookings!inner(provider_id)')
    .eq('booking.provider_id', pp.id)
    .in('payment_status', ['succeeded', 'partially_refunded'])
    .gt('transferred_amount', 0)
  if (error) throw new Error(`reading payments: ${error.message}`)
  const net = (r: PayRow) => Number(r.transferred_amount ?? 0) - Number(r.reversed_amount ?? 0)
  let unpaid = ((rows ?? []) as unknown as PayRow[]).filter(r => !r.bank_paid_at && net(r) > 0 && (!r.payout_method || r.payout_method === 'stripe'))

  // First time for this account: take over from Stripe's automatic schedule.
  const account = await stripe.accounts.retrieve(acct)
  if (account.settings?.payouts?.schedule?.interval !== 'manual') {
    await stripe.accounts.update(acct, { settings: { payouts: { schedule: { interval: 'manual' } } } })
    result.adopted = true
    // Stripe has already paid out everything except what is still in the
    // balance. Keep the newest payments that the balance covers as "still to
    // pay" and record the older ones as already paid, so nothing is sent twice.
    const bal = await stripe.balance.retrieve({}, opts)
    let cover = gbp(bal.available) + gbp(bal.pending)
    const newestFirst = [...unpaid].sort((a, b) => String(b.captured_at).localeCompare(String(a.captured_at)))
    const stillOwed: PayRow[] = []
    for (const r of newestFirst) {
      if (net(r) <= cover) { cover -= net(r); stillOwed.push(r); continue }
      await supabase.from('payments').update({ bank_paid_at: new Date().toISOString(), bank_paid_amount: net(r), bank_payout_status: 'paid_before_switch' }).eq('id', r.id)
    }
    unpaid = stillOwed
  }

  // Stamp the clearing date once, from the provider's delay as it stands
  const delay = Number(pp.payout_delay_days ?? 7)
  for (const r of unpaid.filter(u => !u.payout_due_on)) {
    r.payout_due_on = payoutDueOn(r.captured_at, delay)
    if (r.payout_due_on) await supabase.from('payments').update({ payout_due_on: r.payout_due_on }).eq('id', r.id)
  }

  // Due today or earlier, and nothing in dispute on the job
  const { data: openCases } = await supabase.from('disputes').select('booking_id').eq('filed_against', pp.user_id).in('status', OPEN_DISPUTE)
  const contested = new Set((openCases ?? []).map(d => d.booking_id))
  const due = unpaid.filter(r => r.payout_due_on && r.payout_due_on <= today && !contested.has(r.booking_id))
    .sort((a, b) => String(a.payout_due_on).localeCompare(String(b.payout_due_on)))
  if (!due.length) return result

  // Only what Stripe has actually released can be sent; the rest waits a day
  const available = gbp((await stripe.balance.retrieve({}, opts)).available)
  const picked: PayRow[] = []
  let total = 0
  for (const r of due) { if (total + net(r) <= available) { picked.push(r); total += net(r) } }
  const waiting = due.filter(r => !picked.includes(r))

  if (picked.length && total >= MIN_PAYOUT_PENCE) {
    try {
      const payout = await stripe.payouts.create(
        { amount: total, currency: 'gbp', metadata: { servios_run: runId, provider_profile: pp.id, payments: String(picked.length) } },
        { stripeAccount: acct, idempotencyKey: `servios_payout_${runId}_${pp.id}` },
      )
      const now = new Date().toISOString()
      for (const r of picked) {
        await supabase.from('payments').update({ bank_payout_id: payout.id, bank_paid_at: now, bank_paid_amount: net(r), bank_payout_status: 'sent', bank_payout_error: null }).eq('id', r.id)
      }
      result.sent = { amount: total, payments: picked.length, payoutId: payout.id }
      try { await tellProviderSent(pp.user_id, pp.first_name, total, picked.length) } catch (e) { console.error('payout-sent notice failed:', e) }
    } catch (e) {
      const msg = e instanceof Stripe.errors.StripeError ? e.message : e instanceof Error ? e.message : String(e)
      result.failed = msg
      for (const r of picked) await supabase.from('payments').update({ bank_payout_status: 'failed', bank_payout_error: msg.slice(0, 400) }).eq('id', r.id)
    }
  } else if (picked.length) {
    waiting.push(...picked) // under Stripe's minimum payout: goes with the next one
  }

  for (const r of waiting) {
    const lateDays = Math.round((new Date(`${today}T12:00:00Z`).getTime() - new Date(`${r.payout_due_on}T12:00:00Z`).getTime()) / 86_400_000)
    if (lateDays >= STUCK_AFTER_DAYS) result.stuck += 1
    result.waiting += 1
    result.waitingAmount += net(r)
    if (r.bank_payout_status !== 'failed') {
      await supabase.from('payments').update({ bank_payout_status: 'waiting_funds', bank_payout_error: 'Stripe has not released this money to the provider’s available balance yet.' }).eq('id', r.id)
    }
  }
  return result
}

/** A newly connected provider goes onto manual payouts straight away, so
 *  Stripe never pays them on its own schedule. Only for an account with
 *  nothing transferred yet: one that already holds or was paid money is taken
 *  over by the daily check, which reconciles what Stripe has already paid.
 *  If this fails the daily check does the same job and reports the failure. */
export async function ensureManualPayouts(providerProfileId: string, stripeAccountId: string): Promise<'manual' | 'left for the daily check'> {
  const { count } = await supabase.from('payments').select('id, booking:bookings!inner(provider_id)', { count: 'exact', head: true })
    .eq('booking.provider_id', providerProfileId).gt('transferred_amount', 0)
  if ((count ?? 0) > 0) return 'left for the daily check'
  const account = await stripe.accounts.retrieve(stripeAccountId)
  if (account.settings?.payouts?.schedule?.interval !== 'manual') {
    await stripe.accounts.update(stripeAccountId, { settings: { payouts: { schedule: { interval: 'manual' } } } })
  }
  return 'manual'
}

export interface RunSummary {
  runId: string; ok: boolean; sentCount: number; sentAmount: number; waitingCount: number; failedCount: number
  providers: ProviderResult[]; error: string | null; missedBefore: boolean
}

/** One pass over every provider with a connected bank. Safe to run more than
 *  once a day: a payment is only ever sent once. */
export async function runBankPayouts(trigger: 'cron' | 'manual', actorId?: string | null): Promise<RunSummary> {
  const { data: last } = await supabase.from('payout_runs').select('finished_at').eq('ok', true).not('finished_at', 'is', null).order('finished_at', { ascending: false }).limit(1).maybeSingle()
  const { data: run, error: runError } = await supabase.from('payout_runs').insert({ trigger, triggered_by: actorId ?? null }).select('id').single()
  if (runError || !run) throw new Error(`Bank payouts are not set up yet (run the 20261214_bank_payouts migration): ${runError?.message ?? 'no run row'}`)
  // The scheduled check went missing if the previous good one is over a day and a half old
  const missedBefore = trigger === 'cron' && !!last?.finished_at && Date.now() - new Date(last.finished_at).getTime() > 36 * 3600_000

  const today = londonDate(new Date())
  const providers: ProviderResult[] = []
  let fatal: string | null = null
  try {
    const { data: pps, error } = await supabase.from('provider_profiles')
      .select('id, user_id, first_name, last_name, business_name, stripe_account_id, payout_delay_days')
      .eq('stripe_account_status', 'active').not('stripe_account_id', 'is', null)
    if (error) throw new Error(error.message)
    for (const pp of (pps ?? []) as any[]) {
      try {
        providers.push(await processProvider(pp, run.id, today))
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        providers.push({ profileId: pp.id, name: pp.business_name?.trim() || `${pp.first_name ?? ''} ${pp.last_name ?? ''}`.trim() || 'Provider', adopted: false, sent: null, waiting: 0, waitingAmount: 0, stuck: 0, failed: msg })
      }
    }
  } catch (e) {
    fatal = e instanceof Error ? e.message : String(e)
  }

  const sent = providers.filter(p => p.sent)
  const failed = providers.filter(p => p.failed)
  const summary: RunSummary = {
    runId: run.id, ok: !fatal && failed.length === 0,
    sentCount: sent.reduce((n, p) => n + (p.sent?.payments ?? 0), 0),
    sentAmount: sent.reduce((n, p) => n + (p.sent?.amount ?? 0), 0),
    waitingCount: providers.reduce((n, p) => n + p.waiting, 0),
    failedCount: failed.length,
    providers: providers.filter(p => p.sent || p.failed || p.waiting || p.adopted),
    error: fatal, missedBefore,
  }
  await supabase.from('payout_runs').update({
    finished_at: new Date().toISOString(), ok: summary.ok, sent_count: summary.sentCount, sent_amount: summary.sentAmount,
    waiting_count: summary.waitingCount, failed_count: summary.failedCount, summary: { providers: summary.providers, missedBefore }, error: fatal,
  }).eq('id', run.id)

  // Anything an admin has to act on goes to them straight away
  const stuck = providers.filter(p => p.stuck > 0)
  if (fatal || failed.length || stuck.length || missedBefore) {
    const lines = [
      fatal ? `The check stopped early: ${escapeHtml(fatal)}.` : '',
      failed.length ? `${failed.length} provider payout${failed.length === 1 ? '' : 's'} could not be sent: ${failed.map(p => `${escapeHtml(p.name)} (${escapeHtml(p.failed ?? '')})`).join('; ')}.` : '',
      stuck.length ? `${stuck.reduce((n, p) => n + p.stuck, 0)} payment${stuck.reduce((n, p) => n + p.stuck, 0) === 1 ? ' is' : 's are'} more than ${STUCK_AFTER_DAYS} days past the clearing date and still not released by Stripe: ${stuck.map(p => escapeHtml(p.name)).join(', ')}.` : '',
      missedBefore ? `The daily check had not run since ${escapeHtml(ukDate(String(last?.finished_at).slice(0, 10)))}. It has run now.` : '',
    ].filter(Boolean)
    try {
      await alertAdmins(
        fatal || failed.length ? 'Provider payouts: a payout failed' : stuck.length ? 'Provider payouts: payments overdue' : 'Provider payouts: the daily check was missed',
        'Provider payouts need attention',
        `${lines.join(' ')} Providers are not paid until this is sorted. Open Payouts to see each one and send again.`,
        [{ label: 'Sent this run', value: `${summary.sentCount} payment${summary.sentCount === 1 ? '' : 's'}, ${poundsFromCents(summary.sentAmount)}` }, { label: 'Failed', value: String(summary.failedCount) }, { label: 'Waiting on Stripe', value: String(summary.waitingCount) }],
      )
    } catch (e) { console.error('payout alert failed:', e) }
  }
  return summary
}

/** Stripe reports later that a payout reached the bank, or bounced. */
export async function handlePayoutEvent(type: string, payout: Stripe.Payout): Promise<string> {
  const { data: rows } = await supabase.from('payments').select('id, booking_id, bank_paid_amount').eq('bank_payout_id', payout.id)
  if (!rows?.length) return 'not a Servios-sent payout'
  if (type === 'payout.paid') {
    await supabase.from('payments').update({ bank_payout_status: 'paid' }).eq('bank_payout_id', payout.id)
    return 'payout paid'
  }
  if (type === 'payout.failed' || type === 'payout.canceled') {
    const reason = payout.failure_message || (type === 'payout.canceled' ? 'The payout was cancelled.' : 'The bank rejected the payout.')
    // Stripe puts the money back in the provider's balance, so it becomes sendable again
    await supabase.from('payments').update({ bank_paid_at: null, bank_paid_amount: null, bank_payout_status: 'failed', bank_payout_error: String(reason).slice(0, 400) }).eq('bank_payout_id', payout.id)
    const { data: b } = await supabase.from('bookings').select('provider_id').eq('id', rows[0].booking_id).maybeSingle()
    const { data: pp } = b?.provider_id ? await supabase.from('provider_profiles').select('business_name, first_name, last_name').eq('id', b.provider_id).maybeSingle() : { data: null }
    const name = pp?.business_name?.trim() || `${pp?.first_name ?? ''} ${pp?.last_name ?? ''}`.trim() || 'A provider'
    try {
      await alertAdmins(`Provider payout bounced: ${name}`, 'A bank payout was returned',
        `${poundsFromCents(payout.amount)} sent to ${escapeHtml(name)}’s bank was returned: ${escapeHtml(String(reason))} The money is back in their Stripe balance. They may need to correct their bank details in Stripe; the next daily check will try again.`,
        [{ label: 'Provider', value: escapeHtml(name) }, { label: 'Amount', value: poundsFromCents(payout.amount) }, { label: 'Payments', value: String(rows.length) }])
    } catch (e) { console.error('payout bounce alert failed:', e) }
    return 'payout failed'
  }
  return 'recorded'
}

export interface PayoutHealth {
  ready: boolean
  lastRun: { startedAt: string; finishedAt: string | null; ok: boolean | null; trigger: string; sentCount: number; sentAmount: number; waitingCount: number; failedCount: number; error: string | null } | null
  lastGoodRunAt: string | null
  stale: boolean
  failedPayments: number
  overduePayments: number
}

/** What an admin needs at a glance: did the check run, and is anything stuck. */
export async function payoutHealth(): Promise<PayoutHealth> {
  const { data: runs, error } = await supabase.from('payout_runs').select('*').order('started_at', { ascending: false }).limit(1)
  if (error) return { ready: false, lastRun: null, lastGoodRunAt: null, stale: true, failedPayments: 0, overduePayments: 0 }
  const { data: good } = await supabase.from('payout_runs').select('finished_at').eq('ok', true).not('finished_at', 'is', null).order('finished_at', { ascending: false }).limit(1).maybeSingle()
  const overdueBefore = addDays(londonDate(new Date()), -STUCK_AFTER_DAYS)
  const [{ count: failedPayments }, { count: overduePayments }] = await Promise.all([
    supabase.from('payments').select('id', { count: 'exact', head: true }).eq('bank_payout_status', 'failed').is('bank_paid_at', null),
    supabase.from('payments').select('id', { count: 'exact', head: true }).is('bank_paid_at', null).gt('transferred_amount', 0).in('payment_status', ['succeeded', 'partially_refunded']).lte('payout_due_on', overdueBefore),
  ])
  const r = runs?.[0]
  const lastGoodRunAt = good?.finished_at ?? null
  return {
    ready: true,
    lastRun: r ? { startedAt: r.started_at, finishedAt: r.finished_at, ok: r.ok, trigger: r.trigger, sentCount: r.sent_count, sentAmount: r.sent_amount, waitingCount: r.waiting_count, failedCount: r.failed_count, error: r.error } : null,
    lastGoodRunAt,
    stale: !lastGoodRunAt || Date.now() - new Date(lastGoodRunAt).getTime() > STALE_AFTER_HOURS * 3600_000,
    failedPayments: failedPayments ?? 0,
    overduePayments: overduePayments ?? 0,
  }
}
