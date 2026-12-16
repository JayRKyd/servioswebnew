'use client'
import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { supabase } from '@/lib/auth'
import { apiClient } from '@/lib/api-client'
import { formatDate, formatCurrency, formatTime, titleCase } from '@/lib/utils'
import { BookingPhotos } from '@/components/shared/BookingPhotos'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { Lock, CheckCircle, Shield, AlertTriangle, MessageCircle } from 'lucide-react'
import { StripePaymentForm } from '@/components/payments/StripePaymentForm'
import { DisputePanel } from '@/components/shared/DisputePanel'
import { BookingStepper } from '@/components/shared/BookingStepper'


function ReviewModal({ bookingId, revieweeId, serviceTitle, onClose }: { bookingId: string; revieweeId?: string | null; serviceTitle?: string | null; onClose: () => void }) {
  const [rating, setRating] = useState(0)
  const [comment, setComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    if (rating === 0) return
    if (!revieweeId) { setError('This booking has no provider attached, so it can’t be reviewed.'); return }
    setSubmitting(true)
    setError(null)
    const { data: { user } } = await supabase.auth.getUser()
    const { error: insertError } = await supabase.from('reviews').insert({
      booking_id: bookingId,
      reviewer_id: user?.id,
      reviewee_id: revieweeId,
      rating,
      review_text: comment || null,
    })
    if (insertError) {
      setSubmitting(false)
      setError(insertError.code === '23505' ? 'You’ve already reviewed this booking.' : insertError.message)
      return
    }
    await supabase.from('notifications').insert({
      user_id: revieweeId,
      notification_type: 'review_new',
      title: 'New review received',
      body: `You received a ${rating}-star review for ${serviceTitle ?? 'a recent job'}.`,
      data: { booking_id: bookingId },
    })
    setDone(true)
    setSubmitting(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl space-y-4">
        {done ? (
          <>
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-green-50">
              <CheckCircle size={26} className="text-green-600" />
            </div>
            <h2 className="text-center text-lg font-bold text-gray-900">Review submitted!</h2>
            <p className="text-center text-sm text-gray-500">Thank you for your feedback.</p>
            <button onClick={onClose} className="w-full rounded-xl bg-primary py-2.5 text-sm font-semibold text-white hover:bg-primary-dark">Close</button>
          </>
        ) : (
          <>
            <h2 className="text-lg font-bold text-gray-900">Leave a review</h2>
            <p className="text-sm text-gray-500">How was the service?</p>
            <div className="flex gap-2">
              {[1,2,3,4,5].map(n => (
                <button key={n} onClick={() => setRating(n)} className="text-3xl">
                  <span className={n <= rating ? 'text-amber-400' : 'text-gray-200'}>★</span>
                </button>
              ))}
            </div>
            <textarea
              rows={3}
              value={comment}
              onChange={e => setComment(e.target.value)}
              placeholder="Share your experience (optional)"
              className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
            {error && <p className="text-xs text-red-600">{error}</p>}
            <div className="flex gap-2">
              <button onClick={onClose} className="flex-1 rounded-lg border border-gray-200 py-2.5 text-sm text-gray-600 hover:bg-gray-50">Skip</button>
              <button
                onClick={submit}
                disabled={rating === 0 || submitting}
                className="flex-1 rounded-lg bg-primary py-2.5 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50"
              >
                {submitting ? 'Submitting…' : 'Submit'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function ClaimModal({ bookingId, onClose }: { bookingId: string; onClose: () => void }) {
  const [description, setDescription] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    if (description.trim().length < 10) { setError('Please provide at least 10 characters describing the issue.'); return }
    setSubmitting(true); setError(null)
    const { data: cp } = await supabase.from('customer_profiles').select('id').eq('user_id', (await supabase.auth.getUser()).data.user?.id ?? '').single()
    const { error: err } = await supabase.from('claims').insert({ booking_id: bookingId, customer_id: cp?.id ?? null, description: description.trim() })
    if (err) { setError(err.message) } else { setDone(true) }
    setSubmitting(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl space-y-4">
        {done ? (
          <>
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-orange-50">
              <Shield size={26} className="text-orange-600" />
            </div>
            <h2 className="text-center text-lg font-bold text-gray-900">Claim submitted</h2>
            <p className="text-center text-sm text-gray-500">Our team will review your workmanship claim and follow up within 3–5 business days.</p>
            <button onClick={onClose} className="w-full rounded-xl bg-primary py-2.5 text-sm font-semibold text-white hover:bg-primary-dark">Close</button>
          </>
        ) : (
          <>
            <div>
              <h2 className="text-lg font-bold text-gray-900">File a Workmanship Claim</h2>
              <p className="text-sm text-gray-500 mt-1">Claims can be filed within 90 days of job completion.</p>
            </div>
            <textarea rows={5} value={description} onChange={e => setDescription(e.target.value)}
              placeholder="Describe the issue with the work done. Be specific about what was not completed correctly or needs to be redone."
              className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary" />
            {error && <p className="text-xs text-red-600">{error}</p>}
            <div className="flex gap-2">
              <button onClick={onClose} className="flex-1 rounded-lg border border-gray-200 py-2.5 text-sm text-gray-600 hover:bg-gray-50">Cancel</button>
              <button onClick={submit} disabled={submitting}
                className="flex-1 rounded-lg bg-orange-600 py-2.5 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50">
                {submitting ? 'Submitting…' : 'Submit Claim'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default function CustomerBookingDetailPage() {
  const { id } = useParams()
  const router = useRouter()
  const [booking, setBooking] = useState<any>(null)
  const [payment, setPayment] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [cancelling, setCancelling] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [openingMessage, setOpeningMessage] = useState(false)
  // Which action is awaiting its inline confirmation step
  const [pendingAction, setPendingAction] = useState<'confirm_complete' | 'cancel' | null>(null)
  const [paying, setPaying] = useState(false)
  const [payError, setPayError] = useState<string | null>(null)
  // Set once Stripe has an intent for this booking — renders the card form
  const [checkout, setCheckout] = useState<{ clientSecret: string; paymentId: string } | null>(null)
  // An open problem report freezes confirmation — support decides instead
  const [disputeState, setDisputeState] = useState<{ hasOpenDispute: boolean; canReport: boolean; nothingHeld?: boolean }>({ hasOpenDispute: false, canReport: false })
  const [openReport, setOpenReport] = useState(false)
  const [showReview, setShowReview] = useState(false)
  const [showClaim, setShowClaim] = useState(false)

  useEffect(() => {
    Promise.all([
      supabase.from('bookings')
        .select('*, service:services(title), provider_profile:provider_profiles(id, user_id, first_name, last_name, business_name, profile_image_url), customer_profile:customer_profiles(id, user_id, first_name, last_name)')
        .eq('id', id).single(),
      supabase.from('payments')
        .select('id, payment_status, amount, captured_at, paid_at, payment_method, refund_amount')
        .eq('booking_id', id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]).then(([{ data: b }, { data: p }]) => {
      setBooking(b)
      setPayment(p)
      setLoading(false)
    })
  }, [id])

  async function handlePay() {
    if (!booking) return
    setPaying(true)
    setPayError(null)
    try {
      const { data, error } = await apiClient<{ paymentId: string; clientSecret: string | null; simulated: boolean; status: string }>('/api/v1/payments/intent', {
        method: 'POST',
        body: JSON.stringify({ bookingId: booking.id }),
      })
      if (error || !data) {
        setPayError(error ?? 'We couldn’t start the payment. Please try again.')
        setPaying(false)
        return
      }
      // Already authorised (refresh mid-flow) or simulation mode (no Stripe key)
      if (data.simulated || data.status === 'authorized' || data.status === 'succeeded') {
        setPayment((p: any) => ({ ...(p ?? {}), id: data.paymentId, payment_status: data.status }))
        setPaying(false)
        return
      }
      if (!data.clientSecret) {
        setPayError('We couldn’t start the payment. Please try again.')
        setPaying(false)
        return
      }
      setCheckout({ clientSecret: data.clientSecret, paymentId: data.paymentId })
    } catch (e: any) {
      setPayError(e.message ?? 'Unexpected error.')
    }
    setPaying(false)
  }

  // Stripe accepted the card — pull the authoritative state from the server
  // (the webhook also does this, but the page shouldn't wait on it)
  async function handleAuthorised() {
    if (!checkout) return
    const { data } = await apiClient<{ payment: any }>(`/api/v1/payments/sync/${checkout.paymentId}`, { method: 'POST' })
    setPayment(data?.payment ?? { id: checkout.paymentId, payment_status: 'authorized' })
    setCheckout(null)
  }

  async function handleConfirmComplete() {
    // Two-step inline confirm — no native dialogs (they block the page
    // invisibly when suppressed and read as a browser freeze)
    setConfirming(true)

    // customer_confirmed_at is the escrow gate. The provider must already have
    // marked the job complete and the card must be authorised — the database
    // enforces both, so a stale page can't slip through (Round 6 blockers 1/2)
    const confirmedAt = new Date().toISOString()
    const { error } = await supabase.from('bookings')
      .update({ customer_confirmed_at: confirmedAt, completed_at: booking?.completed_at ?? confirmedAt })
      .eq('id', id)
    if (error) {
      setConfirming(false)
      setPayError(error.message.includes('authorise') ? 'Authorise the payment first — then you can confirm the job.'
        : error.message.includes('mark the job complete') ? 'Your provider hasn’t marked this job complete yet.'
        : 'We couldn’t confirm the job — please refresh and try again.')
      return
    }

    setBooking((b: any) => ({ ...b, status: 'completed', customer_confirmed_at: confirmedAt }))

    // Capture the held funds — the server re-checks customer_confirmed_at
    if (payment?.payment_status === 'authorized') {
      const { data: captured, error: captureError } = await apiClient<{ payment: any }>(`/api/v1/payments/capture/${id}`, { method: 'POST' })
      if (captured?.payment) setPayment(captured.payment)
      else if (captureError) setPayError(`Job confirmed, but the payment couldn’t be released automatically: ${captureError}. Support has been notified.`)
    }

    // Notify provider
    if (booking?.provider_profile?.user_id) {
      await supabase.from('notifications').insert({
        user_id: booking.provider_profile.user_id,
        notification_type: 'booking_completed',
        title: `Job confirmed — ${booking.service?.title ?? 'your job'}${booking.scheduled_date ? `, ${formatDate(booking.scheduled_date)}` : ''}`,
        body: `${[booking.customer_profile?.first_name, booking.customer_profile?.last_name ? `${String(booking.customer_profile.last_name).charAt(0)}.` : ''].filter(Boolean).join(' ') || 'The customer'} confirmed the work is complete${booking.booking_number ? ` (${booking.booking_number})` : ''}. Your payment is being released.`,
        data: { booking_id: id },
      })
    }

    setConfirming(false)
    setShowReview(true)
  }

  async function handleOpenMessage() {
    if (!booking || openingMessage) return
    setOpeningMessage(true)
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) { setOpeningMessage(false); return }
    // Conversations store USER ids, not profile ids — inserting profile ids
    // failed RLS silently and the button never navigated
    const customerUserId = booking.customer_profile?.user_id
    const providerUserId = booking.provider_profile?.user_id
    if (!customerUserId || !providerUserId) { setOpeningMessage(false); return }
    // Find or create conversation linked to this booking
    const { data: existing } = await supabase.from('conversations').select('id').eq('booking_id', id).maybeSingle()
    if (existing) { router.push(`/messages/${existing.id}`); return }
    const { data: conv, error: convError } = await supabase.from('conversations').insert({
      booking_id: id, customer_id: customerUserId, provider_id: providerUserId, conversation_type: 'booking', status: 'active',
    }).select('id').single()
    if (conv) { router.push(`/messages/${conv.id}`); return }
    console.error('Conversation create failed:', convError)
    setOpeningMessage(false)
  }

  async function handleCancel() {
    setCancelling(true)
    const { data: { user: me } } = await supabase.auth.getUser()
    const { error: cancelError } = await supabase.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: me?.id ?? null }).eq('id', id)
    if (cancelError) { setCancelling(false); setPendingAction(null); return }
    router.refresh()
    setBooking((b: any) => ({ ...b, status: 'cancelled', payment_status: b?.payment_status === 'authorized' ? 'unpaid' : b?.payment_status }))
    // The card hold is released as part of the cancellation — don't leave
    // "held in escrow" on screen until the next reload
    setPayment((p: any) => p && p.payment_status === 'authorized' ? { ...p, payment_status: 'cancelled' } : p)
    setCheckout(null)
    setCancelling(false)
    setPendingAction(null)
  }

  if (loading) return <div className="flex h-64 items-center justify-center"><div className="text-gray-400">Loading…</div></div>
  if (!booking) return <div className="text-gray-400">Booking not found.</div>

  // Customer can confirm while work is underway, or after the provider marks
  // complete — until they do, nothing is released (finding A)
  // Payment authorised (or nothing to pay)
  const paidUp = !(Number(booking.total_amount) > 0)
    || ['authorized', 'succeeded', 'partially_refunded'].includes(payment?.payment_status)
  // The customer confirms only after the provider has marked the job complete
  // (client, Round 6) and only once the card is authorised
  const awaitingConfirmation = booking.status === 'completed' && !booking.customer_confirmed_at
  // Who ended it, for the cancelled / declined panel
  const cancelledByProvider = !!booking.cancelled_by && booking.cancelled_by === booking.provider_profile?.user_id
  const cancelledByMe = !!booking.cancelled_by && booking.cancelled_by === booking.customer_profile?.user_id
  const providerFirst = booking.provider_profile?.business_name?.trim() || titleCase(booking.provider_profile?.first_name ?? '') || 'Your provider'
  const canConfirm = awaitingConfirmation && paidUp && !disputeState.hasOpenDispute
  const canPay = Number(booking.total_amount) > 0 && !checkout
    && (['accepted', 'in_progress'].includes(booking.status) || awaitingConfirmation)
    && !['authorized', 'succeeded', 'refunded', 'partially_refunded'].includes(payment?.payment_status)
  const canCancel = ['pending', 'accepted'].includes(booking.status)
  const canReview = booking.status === 'completed' && !!booking.customer_confirmed_at && !disputeState.hasOpenDispute
    && payment?.payment_status !== 'refunded'
  const addressText = (() => {
    const sa = booking.service_address
    if (!sa) return null
    if (typeof sa === 'string') return sa
    return sa.formatted_address ?? ([sa.line1, sa.line2, sa.city, sa.postcode].filter(Boolean).join(', ') || null)
  })()
  const canClaim = booking.status === 'completed' && (() => {
    if (!booking.completed_at) return true
    const days = (Date.now() - new Date(booking.completed_at).getTime()) / (1000 * 60 * 60 * 24)
    return days <= 90
  })()

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      {showReview && (
        <ReviewModal
          bookingId={id as string}
          revieweeId={booking?.provider_profile?.user_id ?? null}
          serviceTitle={booking?.service?.title ?? null}
          onClose={() => setShowReview(false)}
        />
      )}
      {showClaim && (
        <ClaimModal
          bookingId={id as string}
          onClose={() => setShowClaim(false)}
        />
      )}

      <div className="flex items-start gap-3">
        <button onClick={() => router.back()} className="mt-1 text-sm text-primary hover:underline">← Back</button>
        <div>
          <h1 className="text-xl font-bold text-gray-900">
            {booking.service?.title ?? 'Booking'}
            {(booking.provider_profile?.business_name?.trim() || booking.provider_profile?.first_name?.trim())
              ? ` — ${booking.provider_profile.business_name?.trim() || booking.provider_profile.first_name?.trim()}`
              : ''}
          </h1>
          <p className="text-xs text-gray-400 mt-0.5">
            {booking.booking_number ? `Booking reference: ${booking.booking_number}` : `Job "${booking.service?.title ?? 'Booking'}"`}
          </p>
        </div>
      </div>

      <BookingStepper status={booking.status} paymentStatus={payment?.payment_status ?? booking.payment_status} confirmed={!!booking.customer_confirmed_at} hasAmount={Number(booking.total_amount) > 0} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-gray-100 space-y-4">
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-500">Status</span>
          <StatusBadge status={booking.status} />
        </div>
        {booking.service?.title && (
          <div className="flex items-center justify-between border-t pt-4">
            <span className="text-sm text-gray-500">Service</span>
            <span className="text-sm font-medium">{booking.service.title}</span>
          </div>
        )}
        {booking.provider_profile && (
          <div className="flex items-center justify-between border-t pt-4">
            <span className="text-sm text-gray-500">Provider</span>
            <div className="flex items-center gap-2">
              {booking.provider_profile.profile_image_url ? (
                <img src={booking.provider_profile.profile_image_url} alt="" className="h-7 w-7 rounded-full object-cover" />
              ) : (
                <div className="h-7 w-7 rounded-full bg-primary flex items-center justify-center text-white text-xs font-bold">
                  {(booking.provider_profile.first_name?.[0] ?? '?').toUpperCase()}
                </div>
              )}
              <span className="text-sm font-medium">
                {booking.provider_profile.business_name
                  ? titleCase(booking.provider_profile.business_name)
                  : `${titleCase(booking.provider_profile.first_name)} ${titleCase(booking.provider_profile.last_name)}`}
              </span>
            </div>
          </div>
        )}
        <div className="flex items-center justify-between border-t pt-4">
          <span className="text-sm text-gray-500">Date</span>
          <span className="text-sm font-medium">{formatDate(booking.scheduled_date)}</span>
        </div>
        <div className="flex items-center justify-between border-t pt-4">
          <span className="text-sm text-gray-500">Time</span>
          <span className="text-sm font-medium">{formatTime(booking.scheduled_time_start)}</span>
        </div>
        {addressText && (
          <div className="flex items-start justify-between gap-6 border-t pt-4">
            <span className="shrink-0 text-sm text-gray-500">Address</span>
            <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addressText)}`} target="_blank" rel="noopener noreferrer"
              className="text-right text-sm font-medium text-gray-900 hover:text-primary hover:underline">{addressText}</a>
          </div>
        )}
        <div className="flex items-center justify-between border-t pt-4">
          <span className="text-sm text-gray-500">Amount</span>
          <span className="text-sm font-semibold text-gray-900">{formatCurrency(booking.total_amount / 100)}</span>
        </div>
        {booking.is_emergency && (
          <div className="flex items-center gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700 border border-red-200">
            <AlertTriangle size={14} className="shrink-0" /> Emergency booking — 15% commission applies
          </div>
        )}
        {/* Payment status panel — driven by real payments row */}
        {booking.total_amount > 0 && (
          <div className="border-t pt-4">
            {(() => {
              const ps = payment?.payment_status
              // An open problem report freezes everything — say so instead of
              // "released" sitting above "on hold" (client Round 6 #10)
              // Cancelled or declined: nothing is held any more
              if (['cancelled', 'rejected'].includes(booking.status) && !['refunded', 'partially_refunded', 'succeeded'].includes(ps)) {
                return (
                  <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 flex items-start gap-3">
                    <Lock size={16} className="mt-0.5 shrink-0 text-gray-400" />
                    <div>
                      <p className="text-[13px] font-semibold text-gray-700">
                        {booking.status === 'rejected' ? `${providerFirst} declined this request`
                          : cancelledByProvider ? `${providerFirst} cancelled this booking`
                          : cancelledByMe ? 'You cancelled this booking'
                          : booking.cancelled_by ? 'Servios support cancelled this booking' : 'Booking cancelled'}
                        {' '}— nothing charged
                      </p>
                      {booking.cancellation_reason && (
                        <p className="text-[12px] text-gray-700 mt-1"><span className="font-medium">Reason given:</span> “{booking.cancellation_reason}”</p>
                      )}
                      <p className="text-[12px] text-gray-500 mt-0.5">
                        {ps === 'cancelled' ? 'The hold on your card has been released. A pending amount can take a few days to disappear from your statement.' : 'No payment was taken for this booking.'}
                      </p>
                      {(cancelledByProvider || booking.status === 'rejected') && (
                        <Link href="/search" className="mt-2 inline-block rounded-lg bg-primary px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-primary-dark">Find another provider</Link>
                      )}
                    </div>
                  </div>
                )
              }
              // "Put it right" asks for no money, so nothing is on hold
              if (disputeState.hasOpenDispute && disputeState.nothingHeld) {
                return (
                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 flex items-start gap-3">
                    <Lock size={16} className="mt-0.5 shrink-0 text-amber-600" />
                    <div>
                      <p className="text-[13px] font-semibold text-amber-900">Problem reported — provider asked to put it right</p>
                      <p className="text-[12px] text-amber-700 mt-0.5">You haven’t asked for money back, so no payment is on hold. If it isn’t sorted, say so on the case below and you can ask for a refund.</p>
                    </div>
                  </div>
                )
              }
              if (disputeState.hasOpenDispute) {
                return (
                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 flex items-start gap-3">
                    <Lock size={16} className="mt-0.5 shrink-0 text-amber-600" />
                    <div>
                      <p className="text-[13px] font-semibold text-amber-900">Payment on hold — problem under review</p>
                      <p className="text-[12px] text-amber-700 mt-0.5">
                        {['succeeded', 'authorized', 'partially_refunded'].includes(ps)
                          ? `Servios is holding the amount in question until support has reviewed both sides. Any refund comes from your ${formatCurrency((Number(payment?.amount ?? booking.total_amount) - Number(payment?.refund_amount ?? 0)) / 100)} payment.`
                          : 'No payment has been taken for this job. Support will review both sides and be in touch.'}
                      </p>
                    </div>
                  </div>
                )
              }
              // Refunds win over everything else
              if (ps === 'refunded' || ps === 'partially_refunded') {
                const refunded = Number(payment?.refund_amount ?? booking.total_amount)
                return (
                  <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 flex items-start gap-3">
                    <span className="text-lg">↩</span>
                    <div>
                      <p className="text-[13px] font-semibold text-gray-700">{ps === 'refunded' ? 'Payment refunded' : 'Partially refunded'}</p>
                      <p className="text-[12px] text-gray-500 mt-0.5">{formatCurrency(refunded / 100)} has been returned to your card — allow 5–10 working days to appear.</p>
                    </div>
                  </div>
                )
              }
              // Released — only once the CUSTOMER has confirmed (or the
              // payment was actually captured), never on the provider's word
              if (ps === 'succeeded' || booking.customer_confirmed_at) {
                // Commission model: customer pays the listed price; the 12%
                // comes out of the provider's side. Rate is stored as a
                // fraction (0.12) — display as a percentage.
                const ratePct = Math.round(((booking.commission_rate ?? 0.12) < 1 ? (booking.commission_rate ?? 0.12) * 100 : booking.commission_rate))
                return (
                  <div className="rounded-lg bg-green-50 border border-green-200 px-4 py-3 flex items-start gap-3">
                    <span className="text-lg">✓</span>
                    <div>
                      <p className="text-[13px] font-semibold text-green-900">Payment released</p>
                      <p className="text-[12px] text-green-700 mt-0.5">
                        {formatCurrency((booking.total_amount ?? 0) / 100)} released to your provider
                        (Servios keeps a {ratePct}% service fee from the provider&apos;s side — you pay no fees).
                      </p>
                    </div>
                  </div>
                )
              }
              // Provider says done — customer confirmation is the gate
              if (booking.status === 'completed' && !booking.customer_confirmed_at) {
                return (
                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 flex items-start gap-3">
                    <Lock size={16} className="mt-0.5 shrink-0 text-amber-600" />
                    <div>
                      <p className="text-[13px] font-semibold text-amber-900">Provider marked this job complete</p>
                      <p className="text-[12px] text-amber-700 mt-0.5">
                        {paidUp
                          ? 'Happy with the work? Confirm below to release payment. Not right? Report a problem and the payment stays held.'
                          : `Authorise ${formatCurrency(booking.total_amount / 100)} below first — then confirm the job to release it, or report a problem.`}
                      </p>
                    </div>
                  </div>
                )
              }
              // Held / authorized
              if (ps === 'authorized') {
                return (
                  <div className="rounded-lg bg-primary/[0.06] border border-primary/20 px-4 py-3 flex items-start gap-3">
                    <Lock size={16} className="mt-0.5 shrink-0 text-primary" />
                    <div>
                      <p className="text-[13px] font-semibold text-primary">Card hold in place — nothing charged yet</p>
                      <p className="text-[12px] text-primary/70 mt-0.5">
                        {formatCurrency(booking.total_amount / 100)} is reserved on your card. You’re only charged when you confirm the job is complete; if the booking is cancelled, the hold is released.
                      </p>
                    </div>
                  </div>
                )
              }
              // Failed
              if (ps === 'failed') {
                return (
                  <div className="rounded-lg bg-red-50 border border-red-200 px-4 py-3 flex items-start gap-3">
                    <span className="text-lg">⚠</span>
                    <div>
                      <p className="text-[13px] font-semibold text-red-800">Your card wasn’t accepted</p>
                      <p className="text-[12px] text-red-700 mt-0.5">Nothing was charged. Try again below with the same or a different card.</p>
                    </div>
                  </div>
                )
              }
              // Hold released (booking cancelled or declined)
              if (ps === 'cancelled') {
                return (
                  <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 flex items-start gap-3">
                    <span className="text-lg">↩</span>
                    <div>
                      <p className="text-[13px] font-semibold text-gray-700">Card hold released</p>
                      <p className="text-[12px] text-gray-500 mt-0.5">Nothing was charged. If a pending amount shows on your statement it will drop off within a few days.</p>
                    </div>
                  </div>
                )
              }
              // Awaiting payment (no payment yet, or a checkout that wasn't finished)
              if (['pending', 'accepted', 'in_progress'].includes(booking.status)) {
                return (
                  <div className="rounded-lg bg-[#fafbfa] border border-border px-4 py-3 flex items-start gap-3">
                    <span className="text-lg">⏳</span>
                    <div>
                      <p className="text-[13px] font-semibold text-dark">{booking.status === 'pending' ? 'Payment opens once accepted' : 'Awaiting payment'}</p>
                      <p className="text-[12px] text-muted mt-0.5">
                        {booking.status === 'pending'
                          ? `${formatCurrency(booking.total_amount / 100)} will be authorised on your card once the provider accepts — nothing is charged until you confirm the job is done.`
                          : `${formatCurrency(booking.total_amount / 100)} is authorised on your card before work begins and only charged when you confirm the job is complete.`}
                      </p>
                    </div>
                  </div>
                )
              }
              return null
            })()}
          </div>
        )}
        {booking.customer_notes && (
          <div className="border-t pt-4">
            <p className="text-sm text-gray-500 mb-1">Your notes</p>
            <p className="text-sm text-gray-700">{booking.customer_notes}</p>
          </div>
        )}
        {booking.provider_notes && (
          <div className="border-t pt-4">
            <p className="text-sm text-gray-500 mb-1">Provider notes</p>
            <p className="text-sm text-gray-700">{booking.provider_notes}</p>
          </div>
        )}
      </div>

      <BookingPhotos
        bookingId={id as string}
        bookingStatus={booking.status}
        isProvider={false}
      />

      {payError && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{payError}</div>
      )}

      {checkout && (
        <StripePaymentForm
          clientSecret={checkout.clientSecret}
          amountLabel={formatCurrency(booking.total_amount / 100)}
          onAuthorised={handleAuthorised}
          onCancel={() => setCheckout(null)}
        />
      )}

      {/* Inline confirmation steps — native confirm() dialogs block the page
          invisibly when suppressed, which reads as a browser freeze */}
      {pendingAction === 'confirm_complete' && (
        <div className="rounded-xl border border-green-200 bg-green-50 px-4 py-3">
          <p className="text-sm font-medium text-green-900">Confirm the job is complete?</p>
          <p className="mt-0.5 text-xs text-green-700">
            This releases {booking.total_amount > 0 ? formatCurrency(booking.total_amount / 100) : 'the payment'} to your provider. Only confirm when you&apos;re happy with the work.
            {disputeState.canReport && (
              <> Not happy? <button type="button" onClick={() => { setPendingAction(null); setOpenReport(true) }} className="font-semibold text-red-600 underline underline-offset-2">Report a problem instead</button> — the payment stays held.</>
            )}
          </p>
          <div className="mt-2.5 flex gap-2">
            <button
              onClick={() => { setPendingAction(null); handleConfirmComplete() }}
              disabled={confirming}
              className="rounded-lg bg-green-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
            >
              {confirming ? 'Confirming…' : 'Yes — release payment'}
            </button>
            <button onClick={() => setPendingAction(null)} className="rounded-lg border border-green-300 px-3.5 py-1.5 text-xs font-medium text-green-800 hover:bg-green-100">
              Not yet
            </button>
          </div>
        </div>
      )}

      {pendingAction === 'cancel' && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
          <p className="text-sm font-medium text-red-900">Cancel this booking?</p>
          <p className="mt-0.5 text-xs text-red-700">
            The provider will be notified. This can&apos;t be undone.
            {(payment?.payment_status === 'authorized' || booking.payment_status === 'authorized')
              ? <> The {formatCurrency(booking.total_amount / 100)} hold on your card is released straight away — nothing is charged. The pending amount can take a few days to disappear from your statement.</>
              : <> No payment has been taken, so there is nothing to refund.</>}
          </p>
          <div className="mt-2.5 flex gap-2">
            <button
              onClick={handleCancel}
              disabled={cancelling}
              className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {cancelling ? 'Cancelling…' : 'Yes — cancel booking'}
            </button>
            <button onClick={() => setPendingAction(null)} className="rounded-lg border border-red-300 px-3.5 py-1.5 text-xs font-medium text-red-800 hover:bg-red-100">
              Keep booking
            </button>
          </div>
        </div>
      )}

      {/* One primary action per state; message and cancel sit underneath,
          quieter (client Round 6 design note 11) */}
      <div className="space-y-2.5">
        {canPay && (
          <button onClick={handlePay} disabled={paying}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50">
            {paying ? 'Starting secure checkout…' : <><Lock size={14} /> {payment?.payment_status === 'failed' ? 'Try payment again' : `Pay £${(booking.total_amount / 100).toFixed(2)} securely`}</>}
          </button>
        )}
        {canConfirm && pendingAction !== 'confirm_complete' && (
          <button onClick={() => setPendingAction('confirm_complete')} disabled={confirming}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50">
            {confirming ? 'Confirming…' : <><CheckCircle size={14} /> Confirm job complete</>}
          </button>
        )}
        {canReview && (
          <button onClick={() => setShowReview(true)}
            className="w-full rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-white hover:bg-primary-dark">
            Leave a review
          </button>
        )}
        {(['pending','accepted','in_progress'].includes(booking.status) || (canCancel && pendingAction !== 'cancel')) && (
          <div className="flex items-center gap-2">
            {['pending','accepted','in_progress'].includes(booking.status) && (
              <button onClick={handleOpenMessage} disabled={openingMessage}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60">
                <MessageCircle size={14} /> {openingMessage ? 'Opening…' : 'Message provider'}
              </button>
            )}
            {canCancel && pendingAction !== 'cancel' && (
              <button onClick={() => setPendingAction('cancel')} disabled={cancelling}
                className="rounded-xl px-4 py-2.5 text-sm font-medium text-gray-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50">
                {cancelling ? 'Cancelling…' : 'Cancel booking'}
              </button>
            )}
          </div>
        )}
      </div>
      <DisputePanel
        bookingId={id as string}
        totalPence={Number(booking.total_amount) || 0}
        openForm={openReport}
        onFormClosed={() => setOpenReport(false)}
        onState={setDisputeState}
        refreshKey={`${booking.status}|${booking.customer_confirmed_at ?? ''}|${payment?.payment_status ?? ''}`}
      />

      {/* Workmanship-claim entry point hidden until a real guarantee policy
          and claims process exist (client, 2026-09-12) — backend claim
          routes and the admin queue stay in place for when it returns.
          {canClaim && ( <button onClick={() => setShowClaim(true)} ...>File a Workmanship Claim</button> )} */}
    </div>
  )
}
