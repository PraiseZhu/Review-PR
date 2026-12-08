// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/app-token.mjs
// GitHub App 安装令牌：按私钥签 JWT → 换令牌 → 缓存（600）→ 过期前刷新，并发进程只刷新一次（锁）。
// 有两种令牌：读令牌（config.tokenPermissions，只许 read，缓存 token.json）和写令牌（每个类别一张，按 WRITE_CATEGORY_PERMISSIONS 申请，
// 缓存 token-write-<类别>.json），两者的缓存与锁文件互不相同，彼此不会覆盖。
//
// 本目录会被整份拷到 Mini 部署，只能 import node 内置模块。
// 换令牌走 /usr/bin/curl（`-K -` 经 stdin 传配置，JWT 不进 argv）：Cindy 脚本运行器下
// node fetch 访问外网会超时，写法照 scripts/loops/issue-agent/transport.mjs 的 curlFetch。

import { randomBytes, sign as cryptoSign } from 'node:crypto'
import {
  closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export const REFRESH_MARGIN_MS = 10 * 60 * 1000
export const DEFAULT_TOKEN_PERMISSIONS = Object.freeze({
  actions: 'read', actions_variables: 'read', checks: 'read', contents: 'read',
  issues: 'read', metadata: 'read', pull_requests: 'read', statuses: 'read',
})

// 写令牌的类别：同时是 config.writePermissions 的键。每个类别一张写令牌，申请的权限见 WRITE_CATEGORY_PERMISSIONS。
export const WRITE_CATEGORIES = Object.freeze(['actions', 'actions_variables', 'issues', 'pull_requests'])

// 每类写令牌换令牌时请求的权限。issues 类额外带 pull_requests: write：对 PR 编号调 issues 端点（加 / 删标签、发评论），
// 只有 issues: write 的令牌会被 GitHub 拒（403 Resource not accessible by integration，2026-11-06 对 PR #1828 实测），
// 分流器又分不出编号是 issue 还是 PR，所以 issues 类统一两项都申请。其它类别仍只申请自己那一项。
export const WRITE_CATEGORY_PERMISSIONS = Object.freeze({
  actions: Object.freeze({ actions: 'write' }),
  actions_variables: Object.freeze({ actions_variables: 'write' }),
  issues: Object.freeze({ issues: 'write', pull_requests: 'write' }),
  pull_requests: Object.freeze({ pull_requests: 'write' }),
})

const CURL = '/usr/bin/curl'
const LOCK_WRITE_GRACE_MS = 5000
const META = '\n__GH_APP_ROUTER_HTTP__'

export class TokenError extends Error {
  constructor(code) {
    super(code)
    this.name = 'TokenError'
    this.code = code
  }
}

// helpers
export function permissionsKey(perms) {
  const sorted = {}
  for (const key of Object.keys(perms).sort()) sorted[key] = perms[key]
  return JSON.stringify(sorted)
}

const b64url = (input) => Buffer.from(input).toString('base64url')

const isPositiveSafeInt = (n) => Number.isSafeInteger(n) && n > 0

const curlQuote = (value) =>
  `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// JWT
export function signAppJwt({ appId, privateKeyPem, nowMs }) {
  const nowSec = Math.floor(nowMs / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  // iat 往前拨 60 秒容忍时钟漂移；exp 距 iat 600 秒、距 now 540 秒（GitHub 要求 exp 不超过 10 分钟后）。
  const payload = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }))
  const signature = cryptoSign('sha256', Buffer.from(`${header}.${payload}`), privateKeyPem)
  return `${header}.${payload}.${b64url(signature)}`
}

// mint
export function mintInstallationToken({
  appId, installationId, privateKeyPem, permissions, nowMs = Date.now(), spawnImpl = spawnSync,
}) {
  if (!isPositiveSafeInt(appId) || !isPositiveSafeInt(installationId)) throw new TokenError('mint_bad_id')
  const jwt = signAppJwt({ appId, privateKeyPem, nowMs })
  const body = JSON.stringify({ permissions })
  const config = [
    `url = ${curlQuote(`https://api.github.com/app/installations/${installationId}/access_tokens`)}`,
    'request = "POST"',
    `header = ${curlQuote('Accept: application/vnd.github+json')}`,
    `header = ${curlQuote(`Authorization: Bearer ${jwt}`)}`,
    `header = ${curlQuote('X-GitHub-Api-Version: 2022-11-28')}`,
    `header = ${curlQuote('Content-Type: application/json')}`,
    `header = ${curlQuote('User-Agent: gh-app-router')}`,
    `data-binary = ${curlQuote(body)}`,
  ].join('\n')
  const p = spawnImpl(
    CURL,
    ['-sS', '--max-time', '15', '--proto', '=https', '-K', '-', '-w', `${META}%{http_code}`],
    { input: config, encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 20 },
  )
  if (p.error || p.status !== 0) throw new TokenError('mint_transport')
  const out = String(p.stdout ?? '')
  const at = out.lastIndexOf(META)
  const httpCode = at === -1 ? '' : out.slice(at + META.length).trim()
  if (httpCode !== '201') throw new TokenError(`mint_http_${/^\d{3}$/.test(httpCode) ? httpCode : 'unknown'}`)
  let parsed
  try { parsed = JSON.parse(out.slice(0, at)) } catch { throw new TokenError('mint_response') }
  const expiresAtMs = Date.parse(parsed?.expires_at)
  if (typeof parsed?.token !== 'string' || parsed.token === '' || !Number.isFinite(expiresAtMs)) {
    throw new TokenError('mint_response')
  }
  // 响应里的权限不能比请求的多：读令牌必须全是 read；写令牌只有请求里写了 write 的那几项可以是 write，其它（含自动附带的 metadata）必须是 read。
  const writable = new Set(Object.entries(permissions).filter(([, v]) => v === 'write').map(([k]) => k))
  if (Object.entries(parsed.permissions ?? {}).some(([k, v]) => v !== 'read' && !(writable.has(k) && v === 'write'))) {
    throw new TokenError('mint_write_scope')
  }
  return { token: parsed.token, expiresAtMs }
}

// checks
const isOwnedAndPrivate = (st, uid) => (uid === undefined || st.uid === uid) && (st.mode & 0o077) === 0

// 私钥每次调用都查（有缓存也查）：不是普通文件 / 不是自己的 / 权限宽于 600 一律拒用。
function readPrivateKey(keyPath, uid) {
  let st
  try { st = lstatSync(keyPath) } catch { return { reason: 'key_missing' } }
  if (!st.isFile()) return { reason: 'key_not_file' }
  if (uid !== undefined && st.uid !== uid) return { reason: 'key_owner' }
  if ((st.mode & 0o077) !== 0) return { reason: 'key_permissions' }
  try { return { pem: readFileSync(keyPath, 'utf8') } } catch { return { reason: 'key_missing' } }
}

function checkStateDir(stateDir, uid) {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const st = lstatSync(stateDir)
    if (!st.isDirectory() || !isOwnedAndPrivate(st, uid)) return 'state_dir_permissions'
  } catch {
    return 'state_dir_permissions'
  }
  return null
}

// cache
function readCache(cachePath, id, uid) {
  try {
    const st = lstatSync(cachePath)
    if (!st.isFile() || !isOwnedAndPrivate(st, uid)) return null
    const data = JSON.parse(readFileSync(cachePath, 'utf8'))
    if (data?.schemaVersion !== 1 || data.appId !== id.appId || data.installationId !== id.installationId
      || data.permissionsKey !== id.permissionsKey) return null
    if (typeof data.token !== 'string' || data.token === '' || !Number.isFinite(data.expiresAt)) return null
    return data
  } catch {
    return null
  }
}

const isFresh = (cache, now) => cache !== null && cache.expiresAt - now >= REFRESH_MARGIN_MS

function writeCache(cachePath, id, minted) {
  const data = { schemaVersion: 1, ...id, token: minted.token, expiresAt: minted.expiresAtMs }
  const tmp = `${cachePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, cachePath)
}

// category 省略 = 读令牌；给了就只删那一类的写令牌缓存（读令牌 401 不碰写缓存，反之亦然）。
function tokenFiles(category) {
  return category === undefined
    ? { cache: 'token.json', lock: 'token.lock' }
    : { cache: `token-write-${category}.json`, lock: `token-write-${category}.lock` }
}

export function invalidateToken(stateDir, category) {
  if (category !== undefined && !WRITE_CATEGORIES.includes(category)) return
  try { unlinkSync(join(stateDir, tokenFiles(category).cache)) } catch { /* 尽力而为 */ }
}

// lock
function tryLock(lockPath, lockFs = {}) {
  const open = lockFs.openSync ?? openSync
  const write = lockFs.writeSync ?? writeSync
  const close = lockFs.closeSync ?? closeSync
  const unlink = lockFs.unlinkSync ?? unlinkSync
  let fd
  try {
    fd = open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST') return null
    throw error
  }
  const owner = { pid: process.pid, at: Date.now(), nonce: randomBytes(8).toString('hex') }
  const data = Buffer.from(JSON.stringify(owner))
  let offset = 0
  let failure = null
  try {
    while (offset < data.length) {
      const written = write(fd, data, offset, data.length - offset)
      if (!Number.isInteger(written) || written <= 0) {
        const error = new Error('incomplete lock write')
        error.code = 'EIO'
        throw error
      }
      offset += written
    }
  } catch (error) {
    failure = error
  }
  try { close(fd) } catch (error) { failure ??= error }
  if (failure) {
    try { unlink(lockPath) } catch { /* 尽力清理未完成的锁 */ }
    throw failure
  }
  return owner
}

function releaseLock(lockPath, owner) {
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (current?.nonce === owner.nonce) unlinkSync(lockPath) // 不删别人抢到的锁
  } catch { /* 锁已不在 */ }
}

function lockIsStale(lockPath, staleLockMs) {
  let owner
  try {
    owner = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch {
    // 刚创建还没写入内容的锁读出来是空的，不能当成过期；只有空/损坏了一阵子才算。
    try { return Date.now() - statSync(lockPath).mtimeMs > LOCK_WRITE_GRACE_MS } catch { return false }
  }
  if (!Number.isSafeInteger(owner?.pid) || !Number.isFinite(owner?.at)) return true
  if (Date.now() - owner.at > staleLockMs) return true
  try {
    process.kill(owner.pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

// acquire
// 已知边界：两个进程同时判定旧锁过期，可能各换一次令牌；两张都有效，后写的覆盖，无害。
// category 省略 = 读令牌（config.tokenPermissions）；给了 WRITE_CATEGORIES 之一 = 那一类的写令牌，按 WRITE_CATEGORY_PERMISSIONS 申请。
// 类别不认识、或 config.writePermissions 没有开这一类，直接拒绝，不读私钥。
export function acquireToken({
  config, stateDir, category, nowMs = Date.now, mint = mintInstallationToken, lockWaitMs = 20000,
  staleLockMs = 60000, sleepMs = sleepSync, uid = process.getuid?.(), lockFs = {},
}) {
  let permissions = config.tokenPermissions ?? DEFAULT_TOKEN_PERMISSIONS
  if (category !== undefined) {
    if (!WRITE_CATEGORIES.includes(category)) return { ok: false, reason: 'write_category_invalid' }
    if (config.writePermissions !== undefined && config.writePermissions[category] !== 'write') {
      return { ok: false, reason: 'write_category_disabled' }
    }
    permissions = { ...WRITE_CATEGORY_PERMISSIONS[category] }
  }
  const id = { appId: config.appId, installationId: config.installationId, permissionsKey: permissionsKey(permissions) }

  const key = readPrivateKey(config.keyPath, uid)
  if (key.reason) return { ok: false, reason: key.reason }
  const dirProblem = checkStateDir(stateDir, uid)
  if (dirProblem) return { ok: false, reason: dirProblem }

  const files = tokenFiles(category)
  const cachePath = join(stateDir, files.cache)
  const lockPath = join(stateDir, files.lock)
  const cached = readCache(cachePath, id, uid)
  if (isFresh(cached, nowMs())) return { ok: true, token: cached.token, source: 'cache' }

  const deadline = Date.now() + lockWaitMs
  for (;;) {
    let owner
    try {
      owner = tryLock(lockPath, lockFs)
    } catch (error) {
      return { ok: false, reason: `lock_failed:${error?.code ?? 'error'}` }
    }
    if (owner) {
      try {
        const again = readCache(cachePath, id, uid)
        if (isFresh(again, nowMs())) return { ok: true, token: again.token, source: 'cache' }
        const minted = mint({
          appId: config.appId, installationId: config.installationId, privateKeyPem: key.pem,
          permissions, nowMs: nowMs(),
        })
        writeCache(cachePath, id, minted)
        return { ok: true, token: minted.token, source: 'minted' }
      } catch (error) {
        return { ok: false, reason: `mint_failed:${error?.code ?? 'error'}` }
      } finally {
        releaseLock(lockPath, owner)
      }
    }
    if (existsSync(lockPath) && lockIsStale(lockPath, staleLockMs)) {
      try { unlinkSync(lockPath) } catch { /* 别人已经删了 */ }
      continue
    }
    const waited = readCache(cachePath, id, uid)
    if (isFresh(waited, nowMs())) return { ok: true, token: waited.token, source: 'cache' }
    if (Date.now() >= deadline) return { ok: false, reason: 'lock_timeout' }
    sleepMs(100)
  }
}
