import { hashApiKey, isApiKeyFormat } from '@extport/shared'
import { and, eq, isNull } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { createDb, apiKeys, tenants, type Db, type Tenant, type User } from '../db'
import { SESSION_COOKIE, resolveSession } from '../lib/session'

export interface AuthVariables {
  db: Db
  tenant: Tenant
  /** Present for session auth; null for API-key auth. */
  user: User | null
  authType: 'session' | 'api_key'
}

export type AppEnv = { Bindings: Env; Variables: AuthVariables }

/** Attaches a per-request Drizzle client. Runs before every route. */
export const withDb: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('db', createDb(c.env.DB))
  await next()
}

// Throttle last_used_at updates on API-key auth — extension backends call
// server-side entitlement checks hundreds of times per day, and second-level
// precision isn't worth a D1 write on every single request. Mirrors licensing's
// HEARTBEAT_WRITE_INTERVAL_MS (12h).
export const API_KEY_LAST_USED_WRITE_INTERVAL_MS = 12 * 60 * 60 * 1000

async function tryApiKey(c: Context<AppEnv>): Promise<boolean> {
  const header = c.req.header('authorization')
  if (!header?.startsWith('Bearer ')) return false
  const key = header.slice('Bearer '.length).trim()
  if (!isApiKeyFormat(key)) return false

  const db = c.get('db')
  const keyHash = await hashApiKey(key)
  const rows = await db
    .select({ apiKey: apiKeys, tenant: tenants })
    .from(apiKeys)
    .innerJoin(tenants, eq(apiKeys.tenantId, tenants.id))
    .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
    .limit(1)
  const row = rows[0]
  if (!row) return false

  c.set('tenant', row.tenant)
  c.set('user', null)
  c.set('authType', 'api_key')
  const lastUsedMs = row.apiKey.lastUsedAt ? new Date(row.apiKey.lastUsedAt).getTime() : 0
  if (Date.now() - lastUsedMs >= API_KEY_LAST_USED_WRITE_INTERVAL_MS) {
    c.executionCtx.waitUntil(
      db.update(apiKeys).set({ lastUsedAt: new Date().toISOString() }).where(eq(apiKeys.id, row.apiKey.id)),
    )
  }
  return true
}

async function trySession(c: Context<AppEnv>): Promise<boolean> {
  const token = getCookie(c, SESSION_COOKIE)
  if (!token) return false
  const resolved = await resolveSession(c.get('db'), token)
  if (!resolved) return false
  c.set('tenant', resolved.tenant)
  c.set('user', resolved.user)
  c.set('authType', 'session')
  return true
}

/** Accepts either a dashboard session cookie or a tenant API key. */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if ((await tryApiKey(c)) || (await trySession(c))) return next()
  return c.json({ error: 'unauthorized' }, 401)
}

/** Session-only routes (e.g. API key management must not be reachable with an API key). */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (await trySession(c)) return next()
  return c.json({ error: 'unauthorized' }, 401)
}

/**
 * Closed-beta gate — blocks every business route for a tenant still awaiting
 * manual approval. Deliberately layered on top of requireAuth/requireSession
 * rather than folded into them: GET /v1/me must stay reachable while
 * 'pending' so the dashboard can read the status and render its waiting
 * screen instead of the app.
 */
export const requireActiveTenant: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('tenant').status === 'pending') {
    return c.json({ error: 'tenant pending approval' }, 403)
  }
  return next()
}
