import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import { withAdmin, logAdminAction, AdminInputError } from '@/server/lib/admin'
import { DisputeError } from '@/server/lib/disputes'
import { loadEvidenceDraft, sendEvidence, EVIDENCE_SLOTS, type EvidenceSlot } from '@/server/lib/chargeback-evidence'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Turn the errors this feature can raise into something an admin can act on. */
function explain(err: unknown): never {
  if (err instanceof DisputeError) throw err // withAdmin answers with its own status
  if (err instanceof Stripe.errors.StripeError) throw new AdminInputError(`Stripe refused it: ${err.message}`)
  throw err
}

/** What Stripe holds for this chargeback, a suggested statement, and the
 *  files on the case that could be sent. */
export const GET = withAdmin<{ params: Promise<{ id: string }> }>(async ({ ctx }) => {
  const { id } = await ctx.params
  try {
    return NextResponse.json(await loadEvidenceDraft(id))
  } catch (err) { explain(err) }
})

/** Save the evidence in Stripe as a draft (`submit: false`) or send it to the
 *  bank (`submit: true`, final). */
export const POST = withAdmin<{ params: Promise<{ id: string }> }>(async ({ user, db, req, ctx }) => {
  const { id } = await ctx.params
  const body: any = await req.json().catch(() => ({}))
  const submit = body?.submit === true
  const files: Partial<Record<EvidenceSlot, string>> = {}
  for (const slot of Object.keys(EVIDENCE_SLOTS) as EvidenceSlot[]) {
    const key = body?.files?.[slot]
    if (typeof key === 'string' && key) files[slot] = key
  }
  // Submitting can't be undone, so the page has to say so explicitly
  if (submit && body?.confirm !== 'submit-final') throw new AdminInputError('Confirm that you want to send this to the bank')

  try {
    const result = await sendEvidence({ disputeId: id, actorId: user.id, text: String(body?.text ?? ''), files, submit })
    await logAdminAction(db, user.id, {
      action: submit ? 'dispute.evidence_submitted' : 'dispute.evidence_draft_saved',
      targetTable: 'disputes', targetId: id,
      after: { stripeStatus: result.stripe.status, files: result.files, textLength: result.textLength },
      reason: submit ? 'Evidence sent to the bank through Stripe' : 'Evidence draft saved in Stripe',
    })
    return NextResponse.json({ ok: true, ...result })
  } catch (err) { explain(err) }
})
