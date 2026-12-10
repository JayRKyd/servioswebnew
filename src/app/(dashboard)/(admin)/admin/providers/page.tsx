'use client'
import { useState, useEffect } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/auth'

export default function AdminProvidersPage() {
  const [providers, setProviders] = useState<any[]>([])
  const [filter, setFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  // Bookings each provider accepted and then cancelled ("Can't make this job")
  const [pulledOut, setPulledOut] = useState<Record<string, { total: number; recent: number; last: string | null; lastReason: string | null }>>({})
  const [sortByCancels, setSortByCancels] = useState(false)

  useEffect(() => {
    supabase.from('bookings').select('cancelled_by, cancelled_at, cancellation_reason, accepted_at')
      .eq('status', 'cancelled').not('cancelled_by', 'is', null).not('accepted_at', 'is', null)
      .order('cancelled_at', { ascending: false }).limit(2000)
      .then(({ data }) => {
        const since = Date.now() - 90 * 86_400_000
        const out: Record<string, { total: number; recent: number; last: string | null; lastReason: string | null }> = {}
        for (const b of data ?? []) {
          const row = out[b.cancelled_by] ?? (out[b.cancelled_by] = { total: 0, recent: 0, last: b.cancelled_at, lastReason: b.cancellation_reason })
          row.total += 1
          if (b.cancelled_at && new Date(b.cancelled_at).getTime() >= since) row.recent += 1
        }
        setPulledOut(out)
      })
  }, [])

  useEffect(() => {
    setLoading(true)
    let q = supabase.from('provider_profiles').select('*').order('created_at', { ascending: false })
    if (filter === 'pending') q = q.eq('verification_status', 'pending')
    else if (filter === 'verified') q = q.eq('verification_status', 'verified')
    else if (filter === 'inactive') q = q.in('verification_status', ['unverified', 'rejected'])
    q.then(({ data }) => { setProviders(data ?? []); setLoading(false) })
  }, [filter])

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Providers</h1>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-gray-600"><input type="checkbox" checked={sortByCancels} onChange={e => setSortByCancels(e.target.checked)} className="accent-[#115e56]" /> Most cancellations first</label>
          <Link href="/admin/verification" className="rounded-lg bg-yellow-500 px-3 py-1.5 text-sm font-medium text-white hover:bg-yellow-600">Verification Queue</Link>
        </div>
      </div>
      <div className="flex gap-2">
        {['all', 'pending', 'verified', 'inactive'].map(f => (
          <button key={f} onClick={() => setFilter(f)} className={'rounded-full px-3 py-1.5 text-xs font-medium transition capitalize ' + (filter === f ? 'bg-primary text-white' : 'bg-white text-gray-600 ring-1 ring-gray-200 hover:ring-primary/30')}>{f}</button>
        ))}
      </div>
      {loading ? <div className="flex h-40 items-center justify-center text-gray-400">Loading…</div> : (
        <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-gray-100">
          <table className="w-full text-sm">
            <thead className="border-b bg-gray-50 text-left text-xs font-medium uppercase text-gray-500">
              <tr>
                <th className="px-4 py-3">Business</th>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Rating</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Bank</th>
                <th className="px-4 py-3" title="Bookings this provider accepted and then cancelled">Cancelled after accepting</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {(sortByCancels ? [...providers].sort((a, b) => (pulledOut[b.user_id]?.total ?? 0) - (pulledOut[a.user_id]?.total ?? 0)) : providers).map(p => (
                <tr key={p.id} className="hover:bg-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">{p.business_name || '—'}</td>
                  <td className="px-4 py-3 text-gray-500">{p.first_name} {p.last_name}</td>
                  <td className="px-4 py-3 text-gray-500">{Number(p.rating_average) > 0 ? Number(p.rating_average).toFixed(1) + ' (' + (p.total_reviews ?? 0) + ')' : '—'}</td>
                  <td className="px-4 py-3"><span className={'rounded-full px-2 py-0.5 text-xs font-medium ' + (p.verification_status === 'verified' ? 'bg-green-100 text-green-700' : p.verification_status === 'rejected' ? 'bg-red-100 text-red-700' : p.verification_status === 'pending' ? 'bg-yellow-100 text-yellow-700' : 'bg-gray-100 text-gray-600')}>{p.verification_status === 'verified' ? 'Verified' : p.verification_status === 'rejected' ? 'Rejected' : p.verification_status === 'pending' ? 'Awaiting review' : 'Not submitted'}</span></td>
                  <td className="px-4 py-3">
                    <span className={'rounded-full px-2 py-0.5 text-xs font-medium ' + (p.stripe_account_status === 'active' ? 'bg-green-100 text-green-700' : p.stripe_account_status === 'pending' || p.stripe_account_status === 'restricted' ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-600')}>
                      {p.stripe_account_status === 'active' ? 'Connected' : p.stripe_account_status === 'pending' || p.stripe_account_status === 'restricted' ? 'Setup unfinished' : 'Not connected'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-gray-500">
                    {pulledOut[p.user_id] ? (
                      <span title={pulledOut[p.user_id].lastReason ? 'Latest reason: ' + pulledOut[p.user_id].lastReason : undefined}>
                        <span className={'font-semibold ' + (pulledOut[p.user_id].recent >= 3 ? 'text-red-600' : 'text-gray-900')}>{pulledOut[p.user_id].total}</span>
                        <span className="text-xs text-gray-400"> · {pulledOut[p.user_id].recent} in 90 days{pulledOut[p.user_id].last ? ' · last ' + new Date(pulledOut[p.user_id].last as string).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''}</span>
                      </span>
                    ) : '—'}
                  </td>
                  <td className="px-4 py-3"><Link href={'/admin/providers/' + p.user_id} className="text-primary hover:underline">View</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
