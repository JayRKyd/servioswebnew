'use client'
import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { supabase } from '@/lib/auth'
import { formatDate, formatCurrency, formatTime, titleCase, localISODate } from '@/lib/utils'
import { apiClient } from '@/lib/api-client'
import { BookingPhotos } from '@/components/shared/BookingPhotos'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { JobOfferPanel } from '@/components/shared/JobOfferPanel'
import { MilestoneTracker } from '@/components/shared/MilestoneTracker'
import { DisputePanel } from '@/components/shared/DisputePanel'
import { BookingStepper } from '@/components/shared/BookingStepper'
import Link from 'next/link'
import { MessageCircle, Lock, CheckCircle2 } from 'lucide-react'

export default function ProviderBookingDetailPage() {
  const { id } = useParams()
  const router = useRouter()
  const [booking, setBooking]           = useState<any>(null)
  const [loading, setLoading]           = useState(true)
  const [acting, setActing]             = useState(false)
  const [afterPhotoCount, setAfterPhotoCount] = useState<number | null>(null)
  // Inline replacements for native alert()/confirm() — browser dialogs can be
  // suppressed or rendered invisibly, blocking the page in a way that looks
  // exactly like a hard freeze (Round 5 blocker 1)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [confirmingComplete, setConfirmingComplete] = useState(false)
  const [conversation, setConversation] = useState<any>(null)
  const [offer, setOffer]               = useState<any>(null)
  const [milestones, setMilestones]     = useState<any[]>([])
  const [disputeOpen, setDisputeOpen]   = useState(false)
  const [disputeInfo, setDisputeInfo]   = useState<{ chargeback: boolean; heldPence: number }>({ chargeback: false, heldPence: 0 })
  const [nudge, setNudge]               = useState<'idle' | 'sending' | 'sent' | string>('idle')
  const [payment, setPayment]           = useState<any>(null)
  const [rejecting, setRejecting]       = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  // "Can't make this job" — pulling out of an accepted booking
  const [pullingOut, setPullingOut] = useState(false)
  const [pullOutReason, setPullOutReason] = useState('')
  const [pullOutError, setPullOutError] = useState<string | null>(null)

  useEffect(() => {
    async function load() {
      const { data: bk } = await supabase
        .from('bookings')
        .select('*, service:services(title, duration_minutes), customer_profile:customer_profiles(id, user_id, first_name, last_name, profile_image_url), provider_profile:provider_profiles(id, user_id, stripe_account_status)')
        .eq('id', id)
        .single()

      setBooking(bk)

      if (bk) {
        // What was actually paid, refunded and is owed — the payout cards
        // read this, not the booking's original price
        const { data: pay } = await supabase.from('payments')
          .select('payment_status, amount, refund_amount, platform_fee_amount, provider_payout_amount')
          .eq('booking_id', id).order('created_at', { ascending: false }).limit(1).maybeSingle()
        setPayment(pay)

        // Find linked conversation
        const { data: conv } = await supabase
          .from('conversations')
          .select('id, customer_id, provider_id, status')
          .eq('booking_id', id)
          .maybeSingle()

        if (conv) {
          // Build conversation object with full booking data for the panel
          setConversation({
            ...conv,
            booking: {
              id: bk.id,
              booking_number: bk.booking_number,
              status: bk.status,
              service: bk.service,
              base_amount: bk.base_amount,
              total_amount: bk.total_amount,
              platform_fee: bk.platform_fee,
              scheduled_date: bk.scheduled_date,
              scheduled_time_start: bk.scheduled_time_start,
            },
          })

          // Fetch offer via server API (bypasses RLS)
          const { data } = await apiClient<{ offer: any }>(`/api/v1/conversations/${conv.id}/offers`)
          setOffer(data?.offer ?? null)
        }

        // Fetch booking milestones
        const { data: ms } = await supabase
          .from('booking_milestones')
          .select('*')
          .eq('booking_id', bk.id)
          .order('milestone_number')
        setMilestones(ms ?? [])
      }

      setLoading(false)
    }
    load()
  }, [id])

  async function handleMilestoneStatusChange(milestoneId: string, newStatus: string) {
    await supabase.from('booking_milestones').update({ status: newStatus }).eq('id', milestoneId)
    setMilestones(prev => prev.map(m => m.id === milestoneId ? { ...m, status: newStatus } : m))
  }

  async function handleMilestoneEdit(milestoneId: string, updates: { title: string; amount: number; due_date: string | null }) {
    await supabase.from('booking_milestones').update(updates).eq('id', milestoneId)
    setMilestones(prev => prev.map(m => m.id === milestoneId ? { ...m, ...updates } : m))
  }

  // Card authorised (or nothing to pay) — work can't start without it
  const paidUp = !(Number(booking?.total_amount) > 0)
    || ['authorized', 'paid', 'partially_refunded'].includes(booking?.payment_status ?? '')

  async function cantMakeIt() {
    if (pullOutReason.trim().length < 10) { setPullOutError('Tell the customer why in a sentence (10 characters or more).'); return }
    setActing(true); setPullOutError(null)
    const res = await fetch(`/api/bookings/${id}/provider-cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: pullOutReason }) })
    const json: any = await res.json().catch(() => ({}))
    setActing(false)
    if (!res.ok) { setPullOutError(json?.error ?? 'Could not cancel the booking — please try again.'); return }
    setPullingOut(false)
    setBooking((b: any) => ({ ...b, status: 'cancelled', cancellation_reason: pullOutReason.trim() }))
    setConversation((c: any) => c ? { ...c, booking: { ...c.booking, status: 'cancelled' } } : c)
    setActionNotice('Booking cancelled. The customer has been told and any hold on their card has been released.')
  }

  async function askForPayment() {
    setNudge('sending')
    const res = await fetch(`/api/bookings/${id}/payment-nudge`, { method: 'POST' })
    const json: any = await res.json().catch(() => ({}))
    setNudge(res.ok ? 'sent' : (json?.error ?? 'Could not send the reminder'))
  }

  async function updateStatus(status: string) {
    setActing(true)
    setActionNotice(null)
    if (['in_progress', 'completed'].includes(status) && !paidUp) {
      setActionNotice('The customer hasn’t authorised payment yet — work can start once their card is secured. Use “Ask them to pay” below.')
      setActing(false)
      return
    }
    const updates: Record<string, any> = { status }
    if (status === 'accepted') updates.accepted_at = new Date().toISOString()
    if (status === 'in_progress') updates.started_at = new Date().toISOString()
    if (status === 'completed') updates.completed_at = new Date().toISOString()
    if (status === 'rejected') {
      updates.cancellation_reason = rejectReason.trim() || null
      updates.cancelled_by = booking?.provider_profile?.user_id ?? null
    }
    const { error } = await supabase.from('bookings').update(updates).eq('id', id)
    if (error) {
      console.error('Status update failed:', error)
      setActionNotice(error.message.includes('Connect your bank')
        ? 'Connect your bank account on the Payouts page before accepting paid jobs.'
        : error.message.includes('authorise')
        ? 'The customer hasn’t authorised payment yet — work can start once their card is secured.'
        : 'Could not update the booking — please try again.')
      setActing(false)
      return
    }
    setBooking((b: any) => ({ ...b, status }))
    // Keep booking ref in conversation object in sync
    setConversation((c: any) => c ? { ...c, booking: { ...c.booking, status } } : c)

    const customerUserId = booking?.customer_profile?.user_id
    if (customerUserId) {
      // Name the job and say what happens next — "Booking accepted!" told a
      // customer with two bookings nothing (client retest, 22 Nov)
      const svcName = booking?.service?.title ?? 'your booking'
      const dateText = booking?.scheduled_date ? ` on ${formatDate(booking.scheduled_date)}` : ''
      const price = Number(booking?.total_amount) > 0 ? formatCurrency(Number(booking.total_amount) / 100) : ''
      const notifMap: Record<string, { title: string; body: string }> = {
        accepted:    { title: `Booking accepted — ${svcName}${dateText}`, body: price && !paidUp ? `Next step: authorise ${price} on your card so work can start. It is a hold, not a charge.` : 'You’re all set. We’ll let you know when work starts.' },
        rejected:    { title: `Booking declined — ${svcName}${dateText}`, body: `The provider can’t take this job${rejectReason.trim() ? `: “${rejectReason.trim().slice(0, 120)}”` : ''}. Nothing has been charged — you can book someone else.` },
        in_progress: { title: `Work started — ${svcName}`,              body: 'Your provider has started the job.' },
        completed:   { title: `Job marked complete — ${svcName}`,       body: price ? `Happy with the work? Confirm it to release ${price} to your provider.` : 'Please confirm the job is complete.' },
      }
      const notif = notifMap[status]
      if (notif) {
        await supabase.from('notifications').insert({
          user_id: customerUserId,
          notification_type: `booking_${status}`,
          title: notif.title,
          body: notif.body,
          data: { booking_id: id },
        })
      }
    }
    setActing(false)
  }

  async function handleOpenMessage() {
    if (!booking) return
    const customerUserId = booking.customer_profile?.user_id
    const providerUserId = booking.provider_profile?.user_id
    if (!customerUserId || !providerUserId) return
    const { data: existing } = await supabase.from('conversations').select('id').eq('booking_id', id).maybeSingle()
    if (existing) { router.push(`/messages/${existing.id}`); return }
    const { data: conv } = await supabase.from('conversations').insert({
      booking_id: id, customer_id: customerUserId, provider_id: providerUserId, conversation_type: 'booking', status: 'active',
    }).select('id').single()
    if (conv) router.push(`/messages/${conv.id}`)
  }

  if (loading) return (
    <div className="flex h-64 items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
    </div>
  )
  if (!booking) return <div className="text-gray-400 p-6">Booking not found.</div>

  // Once money has been captured, the payment row is the truth (refunds
  // rescale the fee and the payout); before that, the booking's price
  const captured = ['succeeded', 'partially_refunded', 'refunded'].includes(payment?.payment_status ?? '')
  const refundedPence = captured ? Number(payment?.refund_amount ?? 0) : 0
  const feePence = captured ? Number(payment?.platform_fee_amount ?? 0) : Number(booking.platform_fee ?? 0)
  const payoutPence = captured
    ? Number(payment?.provider_payout_amount ?? 0)
    : Number(booking.base_amount ?? booking.total_amount) - Number(booking.platform_fee ?? 0)

  // Paid jobs are paid out through Stripe, so accepting one needs a connected bank
  const needsBank = booking.status === 'pending' && Number(booking.total_amount) > 0 && booking.provider_profile?.stripe_account_status !== 'active'
  // Work can't start before the day it is booked for
  const tooEarly = !!booking.scheduled_date && booking.scheduled_date > localISODate()

  const cp = booking.customer_profile
  const initials = cp ? (cp.first_name?.[0] ?? '?').toUpperCase() : '?'

  const addressDisplay = (() => {
    const sa = booking.service_address
    if (!sa) return null
    if (typeof sa === 'string') return sa
    if (typeof sa === 'object') return sa.formatted_address ?? sa.line1 ?? JSON.stringify(sa)
    return null
  })()

  return (
    <div className="flex flex-col lg:flex-row gap-6 min-h-0">
      {/* ── Main booking details ─────────────────────────────────────────── */}
      <div className="flex-1 min-w-0 space-y-6">
        <div className="flex items-start gap-3">
          <button onClick={() => router.back()} className="mt-1 text-sm text-primary hover:underline">← Back</button>
          <div>
            <h1 className="text-xl font-bold text-gray-900">
              {booking.service?.title ?? 'Booking'}
              {cp && `${cp.first_name ?? ''}${cp.last_name ?? ''}`.trim()
                ? ` — ${titleCase(cp.first_name)} ${titleCase(cp.last_name)}`.trimEnd()
                : ''}
            </h1>
            <p className="text-xs text-gray-400 mt-0.5">
              {booking.booking_number ? `Booking reference: ${String(booking.booking_number)}` : ''}
              {booking.booking_number && booking.scheduled_date ? ' · ' : ''}
              {booking.scheduled_date ? formatDate(booking.scheduled_date) : ''}
            </p>
          </div>
        </div>

        <BookingStepper status={booking.status} paymentStatus={payment?.payment_status ?? booking.payment_status} confirmed={!!booking.customer_confirmed_at} hasAmount={Number(booking.total_amount) > 0} />

        <div className="rounded-2xl bg-white shadow-sm ring-1 ring-gray-100 overflow-hidden">

          {/* ── Header: service name + status ── */}
          <div className="flex items-center justify-between px-6 py-5 border-b border-gray-100">
            <div>
              <p className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-1">Booking</p>
              <h2 className="text-lg font-bold text-gray-900">{booking.service?.title ?? 'Service'}</h2>
              {booking.booking_number && (
                <p className="text-xs text-gray-400 mt-0.5">Ref {String(booking.booking_number)}</p>
              )}
            </div>
            <StatusBadge status={booking.status} />
          </div>

          {/* ── Job details grid ── */}
          <div className="px-6 py-5 space-y-0">

            {/* Customer */}
            {cp && (
              <div className="flex items-center justify-between py-3.5 border-b border-gray-50">
                <span className="text-sm text-gray-400">Customer</span>
                <div className="flex items-center gap-2.5">
                  {cp.profile_image_url ? (
                    <img src={cp.profile_image_url} alt="" className="h-7 w-7 rounded-full object-cover ring-1 ring-gray-200" />
                  ) : (
                    <div className="h-7 w-7 rounded-full bg-primary flex items-center justify-center text-white text-xs font-bold shrink-0">{initials}</div>
                  )}
                  <div>
                    <span className="text-sm font-semibold text-gray-900">{titleCase(cp.first_name)} {titleCase(cp.last_name)}</span>
                  </div>
                </div>
              </div>
            )}

            {/* Address */}
            {addressDisplay && (
              <div className="flex items-start justify-between py-3.5 border-b border-gray-50 gap-8">
                <span className="text-sm text-gray-400 shrink-0">Address</span>
                <span className="text-sm font-medium text-gray-900 text-right">{addressDisplay}</span>
              </div>
            )}

            {/* Date & Time on same row */}
            <div className="flex items-center justify-between py-3.5 border-b border-gray-50">
              <span className="text-sm text-gray-400">Scheduled</span>
              <span className="text-sm font-medium text-gray-900">
                {formatDate(booking.scheduled_date)}
                {booking.scheduled_time_start && (
                  <span className="text-gray-400 ml-2">at {formatTime(booking.scheduled_time_start)}</span>
                )}
              </span>
            </div>

            {/* Duration */}
            {booking.service?.duration_minutes && (
              <div className="flex items-center justify-between py-3.5 border-b border-gray-50">
                <span className="text-sm text-gray-400">Duration</span>
                <span className="text-sm font-medium text-gray-900">{booking.service.duration_minutes} min</span>
              </div>
            )}

            {booking.is_emergency && (
              <div className="py-3.5 border-b border-gray-50">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-red-50 border border-red-200 px-3 py-1 text-xs font-semibold text-red-600">
                  Emergency booking — 15% commission
                </span>
              </div>
            )}
          </div>

          {/* ── Financial breakdown ── */}
          <div className="mx-6 mb-5 rounded-xl bg-gray-50 border border-gray-100 overflow-hidden">
            <div className="px-5 py-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-500">Job amount</span>
                <span className="text-sm font-medium text-gray-900">
                  {formatCurrency((booking.base_amount ?? booking.total_amount) / 100)}
                </span>
              </div>
              {refundedPence > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-gray-500">Refunded to customer</span>
                  <span className="text-sm font-medium text-red-500">−{formatCurrency(refundedPence / 100)}</span>
                </div>
              )}
              {booking.commission_rate && !(feePence === 0 && refundedPence > 0) && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-gray-500">
                    Platform fee ({Math.round(booking.commission_rate * 100)}%{refundedPence > 0 ? ' of what you keep' : ''})
                  </span>
                  <span className="text-sm font-medium text-red-500">
                    −{formatCurrency(feePence / 100)}
                  </span>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between bg-white border-t border-gray-100 px-5 py-4">
              <span className="text-sm font-bold text-gray-900">Your payout</span>
              <span className="text-xl font-bold text-green-600">
                {formatCurrency(payoutPence / 100)}
              </span>
            </div>
          </div>

          {/* ── Payment state — the provider needs to know whether the card is
                 secured before they turn up (Round 6 #11) ── */}
          {disputeOpen && (
            <div className="mx-6 mb-5 rounded-xl bg-amber-50 border border-amber-200 px-5 py-4 flex items-start gap-3">
              <Lock size={16} className="mt-0.5 text-amber-600 shrink-0" />
              <div>
                <p className="text-sm font-semibold text-amber-900">
                  {disputeInfo.heldPence > 0 ? `${formatCurrency(disputeInfo.heldPence / 100)} of your payout is on hold` : 'Payout on hold'} — {disputeInfo.chargeback ? 'bank chargeback' : 'problem under review'}
                </p>
                <p className="text-xs text-amber-700 mt-0.5">
                  {disputeInfo.chargeback
                    ? 'The customer’s bank has disputed this payment. It stays on hold until the bank decides. Add your evidence on the case below.'
                    : 'The amount in question is held until Servios support has reviewed both sides. See the case below.'}
                </p>
              </div>
            </div>
          )}
          {!disputeOpen && ['pending', 'accepted', 'in_progress'].includes(booking.status) && booking.total_amount > 0 && (
            paidUp ? (
              <div className="mx-6 mb-5 rounded-xl bg-green-50 border border-green-200 px-5 py-4 flex items-start gap-3">
                <CheckCircle2 size={16} className="mt-0.5 text-green-600 shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-green-900">Customer’s payment authorised — {formatCurrency((booking.total_amount ?? 0) / 100)} secured</p>
                  <p className="text-xs text-green-700 mt-0.5">Held by Servios and paid to you when the customer confirms the job is done. You’re good to go.</p>
                </div>
              </div>
            ) : (
              <div className="mx-6 mb-5 rounded-xl bg-amber-50 border border-amber-200 px-5 py-4">
                <div className="flex items-start gap-3">
                  <Lock size={16} className="mt-0.5 text-amber-600 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-amber-900">Awaiting customer payment</p>
                    <p className="text-xs text-amber-700 mt-0.5">
                      {booking.status === 'pending'
                        ? 'Once you accept, the customer is asked to authorise their card. Work can start when it’s secured.'
                        : 'The customer hasn’t authorised their card yet. You can’t start the job until it’s secured — nothing is charged to them until they confirm the work.'}
                    </p>
                    {booking.status !== 'pending' && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button onClick={askForPayment} disabled={nudge === 'sending' || nudge === 'sent'}
                          className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60">
                          {nudge === 'sending' ? 'Sending…' : nudge === 'sent' ? 'Reminder sent' : 'Ask them to pay'}
                        </button>
                        {nudge !== 'idle' && nudge !== 'sending' && nudge !== 'sent' && <span className="text-xs text-amber-800">{nudge}</span>}
                        {nudge === 'sent' && <span className="text-xs text-amber-800">We’ve emailed the customer an Authorise button.</span>}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )
          )}

          {/* Marking complete does NOT release payment — the customer confirms
              first (finding A: escrow released on the provider's word) */}
          {!disputeOpen && booking.status === 'completed' && !booking.customer_confirmed_at && (
            <div className="mx-6 mb-5 rounded-xl bg-amber-50 border border-amber-200 px-5 py-4 flex items-start gap-3">
              <Lock size={16} className="mt-0.5 text-amber-600 shrink-0" />
              <div>
                <p className="text-sm font-semibold text-amber-900">Awaiting customer confirmation</p>
                <p className="text-xs text-amber-700 mt-0.5">
                  Your payout of {formatCurrency(payoutPence / 100)} is
                  released once the customer confirms the job is complete.
                </p>
              </div>
            </div>
          )}

          {!disputeOpen && booking.status === 'completed' && booking.customer_confirmed_at && (
            payment?.payment_status === 'refunded' ? (
              <div className="mx-6 mb-5 rounded-xl bg-gray-50 border border-gray-200 px-5 py-4 flex items-start gap-3">
                <Lock size={16} className="mt-0.5 text-gray-500 shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-gray-900">Customer refunded in full</p>
                  <p className="text-xs text-gray-600 mt-0.5">The customer was refunded {formatCurrency(refundedPence / 100)}, so no payout is due for this job. See the case below for the decision.</p>
                </div>
              </div>
            ) : (
              <div className="mx-6 mb-5 rounded-xl bg-green-50 border border-green-200 px-5 py-4 flex items-start gap-3">
                <CheckCircle2 size={16} className="mt-0.5 text-green-600 shrink-0" />
                <div>
                  <p className="text-sm font-semibold text-green-900">Payment released</p>
                  <p className="text-xs text-green-700 mt-0.5">
                    {formatCurrency(payoutPence / 100)} has been released to you{refundedPence > 0 ? ` (after a ${formatCurrency(refundedPence / 100)} refund to the customer)` : ''}.
                    If you&apos;ve connected your bank on the Payouts page it clears to your account after the clearing period;
                    otherwise the Servios team pays it out.
                  </p>
                </div>
              </div>
            )
          )}

          {/* ── Customer notes ── */}
          {booking.customer_notes && (
            <div className="px-6 pb-6 border-t border-gray-50 pt-4">
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Customer notes</p>
              <p className="text-sm text-gray-700 leading-relaxed">{booking.customer_notes}</p>
            </div>
          )}
        </div>

        {/* Inline notices — never native dialogs (they block the page
            invisibly when suppressed, which reads as a browser freeze) */}
        {actionNotice && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {actionNotice}
          </div>
        )}

        {rejecting && booking.status === 'pending' && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
            <p className="text-sm font-medium text-red-900">Decline this request?</p>
            <p className="mt-0.5 text-xs text-red-700">The customer is told straight away and can book someone else. This can&apos;t be undone.</p>
            <textarea rows={2} value={rejectReason} onChange={e => setRejectReason(e.target.value)}
              placeholder="Optional — a short reason the customer will see (e.g. fully booked that week)"
              className="mt-2 w-full resize-none rounded-lg border border-red-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-200" />
            <div className="mt-2 flex gap-2">
              <button onClick={() => { setRejecting(false); updateStatus('rejected') }} disabled={acting}
                className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50">Yes — decline</button>
              <button onClick={() => setRejecting(false)} className="rounded-lg border border-red-300 px-3.5 py-1.5 text-xs font-medium text-red-800 hover:bg-red-100">Keep it</button>
            </div>
          </div>
        )}

        {confirmingComplete && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
            <p className="text-sm font-medium text-amber-900">No after photos uploaded yet</p>
            <p className="mt-0.5 text-xs text-amber-700">
              After photos protect you if the customer disputes the work. You can still complete without them.
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                onClick={() => { setConfirmingComplete(false); updateStatus('completed') }}
                disabled={acting}
                className="rounded-lg bg-green-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
              >
                Complete without photos
              </button>
              <button
                onClick={() => setConfirmingComplete(false)}
                className="rounded-lg border border-amber-300 px-3.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100"
              >
                I&apos;ll add photos first
              </button>
            </div>
          </div>
        )}

        {needsBank && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
            <p className="text-sm font-semibold text-amber-900">Connect your bank account to accept this job</p>
            <p className="mt-0.5 text-xs text-amber-800">
              Servios pays you through Stripe the moment the customer confirms the work, so a connected bank account is needed before you can accept paid jobs. It takes about five minutes, and this request will still be here when you’re done.
            </p>
            <Link href="/provider/payouts" className="mt-2 inline-block rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-700">Connect bank account</Link>
          </div>
        )}

        {pullingOut && booking.status === 'accepted' && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
            <p className="text-sm font-medium text-red-900">Can’t make this job?</p>
            <p className="mt-0.5 text-xs text-red-700">
              The booking is cancelled, the customer is told straight away with your reason, and any hold on their card is released so they can book someone else. This can’t be undone. If you only need a different time, message the customer instead.
            </p>
            <textarea rows={2} value={pullOutReason} onChange={e => { setPullOutReason(e.target.value); setPullOutError(null) }}
              placeholder="Why you can’t make it — the customer will see this (e.g. van broke down, off sick)"
              className="mt-2 w-full resize-none rounded-lg border border-red-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-200" />
            {pullOutError && <p className="mt-1 text-xs font-medium text-red-700">{pullOutError}</p>}
            <div className="mt-2 flex gap-2">
              <button onClick={cantMakeIt} disabled={acting} className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50">{acting ? 'Cancelling…' : 'Yes — cancel this booking'}</button>
              <button onClick={() => { setPullingOut(false); setPullOutError(null) }} disabled={acting} className="rounded-lg border border-red-300 px-3.5 py-1.5 text-xs font-medium text-red-800 hover:bg-red-100">Keep the job</button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2.5">
          {booking.status === 'pending' && <>
            <button
              onClick={() => {
                // A booking whose date has passed can't be accepted — the
                // slot is gone; the customer needs to rebook
                if (booking.scheduled_date && booking.scheduled_date < localISODate()) {
                  setActionNotice('This booking’s date has already passed — it can no longer be accepted. Ask the customer to rebook a new date.')
                  return
                }
                updateStatus('accepted')
              }}
              disabled={acting || needsBank}
              title={needsBank ? 'Connect your bank account first' : undefined}
              className="w-full rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-white hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:flex-1">{acting ? 'Saving…' : needsBank ? 'Accept booking (connect bank first)' : 'Accept booking'}</button>
            <button onClick={() => setRejecting(true)} disabled={acting || rejecting} className="rounded-xl px-4 py-2.5 text-sm font-medium text-gray-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50">Decline</button>
          </>}
          {booking.status === 'accepted' && (
            <button
              onClick={() => {
                // Status follows the calendar: work can't start before the
                // scheduled day (client: started a job a week early)
                const today = localISODate()
                if (booking.scheduled_date && booking.scheduled_date > today) {
                  setActionNotice(`This job is scheduled for ${new Date(booking.scheduled_date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} — you can mark it in progress on the day.`)
                  return
                }
                updateStatus('in_progress')
              }}
              disabled={acting || !paidUp || tooEarly}
              title={!paidUp ? 'Available once the customer has authorised payment' : tooEarly ? 'Available on the day of the job' : undefined}
              className="w-full rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-white hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:flex-1">{acting ? 'Saving…' : !paidUp ? 'Start job (waiting for payment)' : tooEarly ? `Start job (from ${new Date(booking.scheduled_date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })})` : 'Start job'}</button>
          )}
          {booking.status === 'in_progress' && !confirmingComplete && (
            <button
              onClick={() => {
                if (afterPhotoCount === 0) { setConfirmingComplete(true); return }
                updateStatus('completed')
              }}
              disabled={acting}
              className="w-full rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50 sm:w-auto sm:flex-1"
            >
              {acting ? 'Saving…' : 'Mark job complete'}
            </button>
          )}
          {['pending', 'accepted', 'in_progress'].includes(booking.status) && (
            <button onClick={handleOpenMessage} className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 sm:flex-none">
              <MessageCircle size={14} /> Message customer
            </button>
          )}
          {booking.status === 'accepted' && !pullingOut && (
            <button onClick={() => { setPullingOut(true); setActionNotice(null) }} disabled={acting}
              className="rounded-xl px-4 py-2.5 text-sm font-medium text-gray-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50">
              Can’t make this job
            </button>
          )}
        </div>

        <DisputePanel bookingId={id as string} totalPence={Number(booking.total_amount) || 0}
          refreshKey={`${booking.status}|${booking.customer_confirmed_at ?? ''}`}
          onState={s => { setDisputeOpen(s.hasOpenDispute); setDisputeInfo({ chargeback: !!s.chargeback, heldPence: s.heldPence ?? 0 }) }} />

        <BookingPhotos
          bookingId={id as string}
          bookingStatus={booking.status}
          isProvider={true}
          onAfterPhotoCount={setAfterPhotoCount}
        />

        {milestones.length > 0 && (
          <div id="milestones" className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100 scroll-mt-6">
            <h2 className="text-sm font-semibold text-gray-900 mb-5">Milestones</h2>
            <MilestoneTracker
              milestones={milestones}
              isProvider={true}
              onStatusChange={handleMilestoneStatusChange}
              onEdit={handleMilestoneEdit}
            />
          </div>
        )}
      </div>

      {/* ── Offer panel (desktop right column) ───────────────────────────── */}
      <div className="hidden lg:flex w-[360px] shrink-0 flex-col border border-gray-100 rounded-xl bg-white shadow-sm overflow-hidden">
        {conversation ? (
          <JobOfferPanel
            conversationId={conversation.id}
            conversation={conversation}
            offer={offer}
            isProvider={true}
            milestones={milestones}
            onOfferAction={(action) => {
              setOffer((prev: any) => ({ ...prev, status: action === 'accept' ? 'accepted' : 'declined' }))
            }}
          />
        ) : (
          <div className="p-5 space-y-3">
            <h2 className="text-xs font-bold text-gray-900 uppercase tracking-wider">Active Offer</h2>
            <p className="text-sm text-gray-500">No conversation started yet.</p>
            <button
              onClick={handleOpenMessage}
              className="w-full rounded-lg bg-primary py-2 text-sm font-semibold text-white hover:bg-primary-dark"
            >
              Start Conversation
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
