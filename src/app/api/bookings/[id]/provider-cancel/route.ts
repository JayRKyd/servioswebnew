import { NextResponse } from 'next/server'
import { withUser } from '@/server/lib/route-user'
import { supabase } from '@/server/db/client'

/** "Can't make this job": the provider pulls out of a booking they accepted,
 *  before work has started. A reason is required and shown to the customer.
 *  Setting the booking to cancelled is all this does — the booking trigger
 *  then releases the customer's card hold, emails both sides and puts a
 *  notification in the customer's bell. The reason and who cancelled stay on
 *  the booking, which is what the admin Providers page counts. */
export const POST = withUser<{ params: Promise<{ id: string }> }>(async ({ user, req, ctx }) => {
  const { id } = await ctx.params
  const body: any = await req.json().catch(() => ({}))
  const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 500) : ''
  if (reason.length < 10) return NextResponse.json({ error: 'Tell the customer why in a sentence (10 characters or more)' }, { status: 400 })

  const { data: booking } = await supabase.from('bookings').select('id, status, provider_id').eq('id', id).maybeSingle()
  if (!booking) return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  const { data: pp } = booking.provider_id
    ? await supabase.from('provider_profiles').select('user_id').eq('id', booking.provider_id).maybeSingle()
    : { data: null }
  if (pp?.user_id !== user.id) return NextResponse.json({ error: 'This isn’t your booking' }, { status: 403 })

  if (booking.status === 'pending') return NextResponse.json({ error: 'You haven’t accepted this request — use Decline instead' }, { status: 409 })
  if (booking.status !== 'accepted') {
    return NextResponse.json({
      error: booking.status === 'in_progress'
        ? 'Work has already started on this job. Message the customer, or contact Servios support if you can’t finish it.'
        : `This booking is ${booking.status.replace('_', ' ')} and can’t be cancelled here.`,
    }, { status: 409 })
  }

  const { error } = await supabase.from('bookings')
    .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: user.id, cancellation_reason: reason })
    .eq('id', id).eq('status', 'accepted')
  if (error) {
    console.error('provider cancel failed:', error)
    return NextResponse.json({ error: 'Could not cancel the booking — please try again' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
})
