import { NextResponse } from 'next/server'
import { runBankPayouts } from '@/server/lib/bank-payouts'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** The daily bank-payout check (see vercel.json → crons). Vercel calls this
 *  with `Authorization: Bearer <CRON_SECRET>`; the database's own secret is
 *  accepted too so the check can be triggered from there if ever needed. */
export async function GET(req: Request) {
  const cron = process.env.CRON_SECRET?.trim()
  const sync = process.env.SYNC_SECRET?.trim()
  const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
  const header = req.headers.get('x-webhook-secret')?.trim()
  const allowed = (!!cron && bearer === cron) || (!!sync && header === sync)
  if (!allowed) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const summary = await runBankPayouts('cron')
    return NextResponse.json({ ok: summary.ok, sent: summary.sentCount, amount: summary.sentAmount, waiting: summary.waitingCount, failed: summary.failedCount, error: summary.error })
  } catch (e) {
    console.error('bank payout check failed:', e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'failed' }, { status: 500 })
  }
}
