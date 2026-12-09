import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { type Role, ROLE_ROUTES, SHARED_ROUTES, getDefaultRoute, isAdminUser } from '@/lib/permissions'

// Feature flags — read at edge runtime
const LANDLORD_TENANT_ENABLED = process.env.NEXT_PUBLIC_LANDLORD_TENANT_ENABLED === 'true'

const PUBLIC_ROUTES = [
  '/',
  '/login',
  '/signup',
  '/join-provider',
  '/forgot-password',
  '/verify-email',
  '/reset-password',
  '/auth',
  '/coming-soon',
  '/admin/login',
  '/terms',
  '/privacy',
  '/cookies',
  // Browse-before-signup funnel: search, profiles and the quote wizard are
  // open to visitors — booking and messaging still require an account
  '/search',
  '/providers',
  '/book',
  '/api/v1',
  '/api/webhooks/stripe',
  '/api/webhooks/twilio',
  '/api/health',
  '/api/search/sync',
]

/** Public routes that stay reachable even when already authenticated —
 *  the auth callback must run its code exchange, a logged-in user clicking a
 *  recovery link still needs the reset form, and browse pages serve both. */
const AUTHED_ACCESSIBLE_PUBLIC = ['/coming-soon', '/auth', '/reset-password', '/search', '/providers', '/book', '/terms', '/privacy', '/cookies']

function isPublicRoute(pathname: string) {
  return PUBLIC_ROUTES.some((r) => pathname === r || pathname.startsWith(r + '/'))
}

function isLandlordTenantRoute(pathname: string) {
  return pathname.startsWith('/landlord') || pathname.startsWith('/tenant')
}

/** The role used for routing. `user_metadata.active_role` is user-editable,
 *  so a claimed "admin" only counts when `app_metadata` (service-role only)
 *  backs it up — otherwise the user is routed as a customer. */
function effectiveRole(user: { user_metadata?: Record<string, unknown> | null; app_metadata?: Record<string, unknown> | null }): Role {
  const claimed = (user.user_metadata?.active_role ?? 'customer') as Role
  if (claimed === 'admin' && !isAdminUser(user)) return 'customer'
  return claimed
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Static files, Next internals
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon') ||
    pathname.startsWith('/assets') ||
    pathname.includes('.')
  ) {
    return NextResponse.next()
  }

  // Safety net: Supabase auth links that land on the homepage with a ?code=
  // (the project Site URL default) get routed to the callback for exchange.
  if (pathname === '/' && request.nextUrl.searchParams.has('code')) {
    const callbackUrl = request.nextUrl.clone()
    callbackUrl.pathname = '/auth/callback'
    return NextResponse.redirect(callbackUrl)
  }

  // API routes handle their own auth — never block or redirect them
  if (pathname.startsWith('/api/')) {
    return NextResponse.next()
  }

  // Block landlord/tenant routes entirely when flag is off (before auth check)
  if (!LANDLORD_TENANT_ENABLED && isLandlordTenantRoute(pathname)) {
    return NextResponse.redirect(new URL('/coming-soon', request.url))
  }

  let response = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value)
          })
          response = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) => {
            response.cookies.set(name, value, options)
          })
        },
      },
    }
  )

  let user = null
  let authTimedOut = false
  try {
    // Give the sign-in check a few seconds. Without a limit a slow reply held
    // the whole request until the platform cut it off with a 504.
    const result = await Promise.race([
      supabase.auth.getUser(),
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 6000)),
    ])
    if (result === 'timeout') authTimedOut = true
    else user = result.data.user
  } catch {
    // Supabase unreachable — treat as unauthenticated so middleware doesn't crash
  }

  // We don't know who this is yet: for a protected page, ask the browser to
  // try again in a moment rather than bounce a signed-in person to the login
  if (authTimedOut && !isPublicRoute(pathname)) {
    return new NextResponse(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Servios</title></head><body style="font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;color:#374151"><p>Taking a little longer than usual… retrying.</p></body></html>',
      { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '2', 'cache-control': 'no-store' } },
    )
  }

  // Not authenticated
  if (!user) {
    if (isPublicRoute(pathname)) return response
    // Staff land on the admin sign-in, everyone else on the normal one
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = pathname.startsWith('/admin') ? '/admin/login' : '/login'
    loginUrl.search = ''
    loginUrl.searchParams.set('redirectTo', `${pathname}${request.nextUrl.search}`)
    return NextResponse.redirect(loginUrl)
  }

  // Signed-in admin on the admin login page → straight to the panel; a
  // non-admin stays so the page can tell them why they can't get in
  if (pathname === '/admin/login') {
    return isAdminUser(user) ? NextResponse.redirect(new URL('/admin', request.url)) : response
  }

  // Authenticated user hitting auth/public pages → redirect to their dashboard
  if (isPublicRoute(pathname) && !pathname.startsWith('/api')) {
    // Some public routes stay reachable when logged in (callback, reset form)
    if (AUTHED_ACCESSIBLE_PUBLIC.some((r) => pathname === r || pathname.startsWith(r + '/'))) {
      return response
    }
    return NextResponse.redirect(new URL(getDefaultRoute(effectiveRole(user)), request.url))
  }

  // A signed-in non-admin asking for the admin area is told so, rather than
  // silently landing on their own dashboard
  if (pathname.startsWith('/admin') && !isAdminUser(user)) {
    const adminLogin = request.nextUrl.clone()
    adminLogin.pathname = '/admin/login'
    adminLogin.search = ''
    adminLogin.searchParams.set('denied', '1')
    return NextResponse.redirect(adminLogin)
  }

  // An admin gets into the admin area whatever role they last used elsewhere
  // (an account that is both a customer and an admin was being bounced to
  // the customer dashboard)
  if (pathname.startsWith('/admin')) return response

  // Shared routes are accessible to all authenticated users
  const isShared = SHARED_ROUTES.some(
    (r) => pathname === r || pathname.startsWith(r + '/')
  )
  if (isShared) return response

  // Role-based access check
  const activeRole = effectiveRole(user)
  const roleRoutes = ROLE_ROUTES[activeRole] ?? []
  const hasAccess =
    roleRoutes.some((r) => pathname === r || pathname.startsWith(r + '/'))

  if (!hasAccess) {
    return NextResponse.redirect(new URL(getDefaultRoute(activeRole), request.url))
  }

  return response
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
