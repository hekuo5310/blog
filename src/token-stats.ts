import type { Context } from 'hono'
import type { Env } from './index'
import { hashEqual } from './auth'
import { isConfigured } from './config'
import { publicChatGPTStatsData } from './chatgpt-stats'

export const TOKEN_STATS_PROVIDERS = ['antigravity', 'claude', 'commandcode'] as const
export type TokenStatsProvider = typeof TOKEN_STATS_PROVIDERS[number]

const SCALARS = ['totalTokens', 'inputTokens', 'outputTokens', 'requests', 'creditsUsed', 'creditsRemaining', 'costUsd'] as const
const FIELDS: readonly string[] = [...SCALARS, 'windows']
const UNITS = ['percent', 'credits', 'tokens', 'usd', 'requests'] as const

export type TokenStatsWindow = {
  id: string
  label: string
  usedPercent?: number
  used?: number
  cap?: number
  unit?: typeof UNITS[number]
  resetAt?: string
}
export type ProviderTokenStats = Partial<Record<typeof SCALARS[number], number>> & { windows?: TokenStatsWindow[] }
export type StoredProviderTokenStats = ProviderTokenStats & { updatedAt: string }

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
function cleanText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
}
function isoTime(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value) && Number.isFinite(Date.parse(value))
}

export function isTokenStatsProvider(value: string): value is TokenStatsProvider {
  return (TOKEN_STATS_PROVIDERS as readonly string[]).includes(value)
}

/**
 * Normalized provider payload shared by the Antigravity / Claude / Command Code
 * userscripts. Providers expose different meters (Claude and Antigravity only
 * publish quota percentages, Command Code publishes billing-period tokens and
 * credits), so every metric is optional but at least one must be present.
 * Unknown fields are rejected and the object is rebuilt before storage, so no
 * credential, account id, or raw upstream response can reach KV.
 */
export function validateProviderTokenStats(value: unknown): ProviderTokenStats | null {
  if (!object(value) || Object.keys(value).some(key => !FIELDS.includes(key))) return null
  const result: ProviderTokenStats = {}
  for (const key of SCALARS) {
    if (key in value) {
      if (!nonnegative(value[key])) return null
      result[key] = value[key]
    }
  }
  if ('windows' in value) {
    const rows = value.windows
    if (!Array.isArray(rows) || rows.length > 12) return null
    const seen = new Set<string>()
    const windows: TokenStatsWindow[] = []
    for (const row of rows) {
      if (!object(row) || Object.keys(row).some(k => !['id', 'label', 'usedPercent', 'used', 'cap', 'unit', 'resetAt'].includes(k))) return null
      if (!cleanText(row.id, 64) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.id) || seen.has(row.id)) return null
      if (!cleanText(row.label, 80)) return null
      const window: TokenStatsWindow = { id: row.id, label: row.label.trim() }
      if ('usedPercent' in row) {
        if (!nonnegative(row.usedPercent) || row.usedPercent > 1000) return null
        window.usedPercent = row.usedPercent
      }
      if ('used' in row) {
        if (!nonnegative(row.used)) return null
        window.used = row.used
      }
      if ('cap' in row) {
        if (!nonnegative(row.cap) || row.cap === 0) return null
        window.cap = row.cap
      }
      if ('unit' in row) {
        if (!(UNITS as readonly string[]).includes(row.unit as string)) return null
        window.unit = row.unit as TokenStatsWindow['unit']
      }
      if ('resetAt' in row) {
        if (!isoTime(row.resetAt)) return null
        window.resetAt = new Date(row.resetAt).toISOString()
        // 归一化后必须是四位年份，否则写入成功却读不回来
        if (!/^\d{4}-/.test(window.resetAt)) return null
      }
      if (window.usedPercent === undefined && window.used === undefined) return null
      seen.add(row.id)
      windows.push(window)
    }
    result.windows = windows
  }
  const hasMetric = SCALARS.some(key => key in result) || (result.windows?.length ?? 0) > 0
  return hasMetric ? result : null
}

class InputError extends Error { constructor(readonly status: 400 | 413) { super('Invalid input') } }
const BODY_LIMIT = 64 * 1024
async function readPayload(request: Request): Promise<unknown> {
  const length = request.headers.get('Content-Length')
  if (length && /^\d+$/.test(length) && Number(length) > BODY_LIMIT) throw new InputError(413)
  const reader = request.body?.getReader()
  if (!reader) throw new InputError(400)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > BODY_LIMIT) { await reader.cancel(); throw new InputError(413) }
      chunks.push(part.value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError(400)
  } finally { reader.releaseLock() }
}

function storageKey(provider: TokenStatsProvider): string {
  return `provider:${provider}`
}

export async function updateProviderTokenStats(c: Context<{ Bindings: Env }>) {
  c.header('Cache-Control', 'no-store')
  const provider = c.req.param('provider') ?? ''
  if (!isTokenStatsProvider(provider)) return c.json({ error: '未知统计来源' }, 404)
  if (!isConfigured(c.env.SYNC_TOKEN)) return c.json({ error: '统计同步尚未配置' }, 503)
  const auth = c.req.header('Authorization') || ''
  const match = /^Bearer (\S+)$/i.exec(auth)
  if (!match || !await hashEqual(match[1], c.env.SYNC_TOKEN!)) return c.json({ error: 'Unauthorized' }, 401)
  if (!c.env.CHATGPT_STATS) return c.json({ error: '统计存储尚未配置' }, 503)
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') || '')) return c.json({ error: '请求必须为 JSON' }, 400)
  let payload: unknown
  try { payload = await readPayload(c.req.raw) }
  catch (error) { return c.json({ error: error instanceof InputError && error.status === 413 ? '请求体超过 64 KiB' : '无效 JSON' }, error instanceof InputError ? error.status : 400) }
  const stats = validateProviderTokenStats(payload)
  if (!stats) return c.json({ error: '统计字段无效' }, 400)
  const stored: StoredProviderTokenStats = { ...stats, updatedAt: new Date().toISOString() }
  try { await c.env.CHATGPT_STATS.put(storageKey(provider), JSON.stringify(stored)) }
  catch { return c.json({ error: '统计保存失败，请稍后重试' }, 503) }
  return c.json({ ok: true, provider, updatedAt: stored.updatedAt })
}

async function readProvider(c: Context<{ Bindings: Env }>, provider: TokenStatsProvider): Promise<StoredProviderTokenStats | null> {
  const raw = await c.env.CHATGPT_STATS!.get(storageKey(provider))
  if (raw === null) return null
  const stored: unknown = JSON.parse(raw)
  if (!object(stored)) throw new Error('invalid stored stats')
  const { updatedAt, ...payload } = stored
  const stats = validateProviderTokenStats(payload)
  if (!stats || typeof updatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt))) {
    throw new Error('invalid stored stats')
  }
  return { ...stats, updatedAt }
}

export async function publicProviderTokenStats(c: Context<{ Bindings: Env }>) {
  c.header('Cache-Control', 'no-store')
  const provider = c.req.param('provider') ?? ''
  if (!isTokenStatsProvider(provider)) return c.json({ error: '未知统计来源' }, 404)
  if (!c.env.CHATGPT_STATS) return c.json({ error: '统计存储尚未配置' }, 503)
  try {
    const stats = await readProvider(c, provider)
    c.header('Cache-Control', 'public, max-age=300')
    return c.json(stats)
  } catch { return c.json({ error: '统计读取失败，请稍后重试' }, 503) }
}

export async function publicAllTokenStats(c: Context<{ Bindings: Env }>) {
  c.header('Cache-Control', 'no-store')
  if (!c.env.CHATGPT_STATS) return c.json({ error: '统计存储尚未配置' }, 503)
  // 单个平台的记录损坏或读取失败不能拖垮其余平台：保留读取成功的结果，
  // 失败的平台在 errors 中单独标记，客户端据此显示读取失败而非空状态。
  const names = ['chatgpt', ...TOKEN_STATS_PROVIDERS] as const
  const results = await Promise.allSettled([
    publicChatGPTStatsData(c.env),
    readProvider(c, 'antigravity'),
    readProvider(c, 'claude'),
    readProvider(c, 'commandcode'),
  ])
  if (results.every(result => result.status === 'rejected')) {
    return c.json({ error: '统计读取失败，请稍后重试' }, 503)
  }
  const body: Record<string, unknown> = {}
  const errors: Record<string, true> = {}
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') body[names[index]] = result.value
    else { body[names[index]] = null; errors[names[index]] = true }
  })
  if (Object.keys(errors).length) {
    // 部分失败的结果不缓存，避免失败状态被 CDN 固定 5 分钟。
    body.errors = errors
  } else {
    c.header('Cache-Control', 'public, max-age=300')
  }
  return c.json(body)
}
