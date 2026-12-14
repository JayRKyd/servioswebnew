import { NextResponse } from 'next/server'
import { withAdmin, logAdminAction, AdminInputError } from '@/server/lib/admin'
import { runBankPayouts } from '@/server/lib/bank-payouts'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** "Run the check now": the same pass the daily job makes, started by an
 *  admin — for when the daily one was missed or a failed payout has been fixed. */
export const POST = withAdmin(async ({ user, db }) => {
  let summary
  try {
    summary = await runBankPayouts('manual', user.id)
  } catch (e) {
    throw new AdminInputError(e instanceof Error ? e.message : 'The check could not run')
  }
  await logAdminAction(db, user.id, {
    action: 'payout.bank_check_run', targetTable: 'payout_runs', targetId: summary.runId,
    after: { sent: summary.sentCount, amount: summary.sentAmount, waiting: summary.waitingCount, failed: summary.failedCount },
  })
  return NextResponse.json({ ok: true, summary })
})
