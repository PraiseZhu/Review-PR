// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/app-token.test.mjs
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, test } from './test-assertions.mjs'
import {
  acquireToken, DEFAULT_TOKEN_PERMISSIONS, invalidateToken, mintInstallationToken, permissionsKey,
  REFRESH_MARGIN_MS, signAppJwt, TokenError, WRITE_CATEGORIES, WRITE_CATEGORY_PERMISSIONS,
} from './app-token.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const posixTest = test.skipIf(process.platform === 'win32')
const permissionTest = test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)
const MIN = 60 * 1000

let privateKeyPem
let publicKeyPem
beforeAll(() => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' })
})

const roots = []
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true })
})

const makeEnv = ({ keyMode = 0o600 } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'gh-token-'))
  roots.push(root)
  const keyPath = join(root, 'app.pem')
  writeFileSync(keyPath, privateKeyPem, { mode: keyMode })
  chmodSync(keyPath, keyMode)
  const stateDir = join(root, 'state')
  const config = { appId: 1234, installationId: 5678, keyPath }
  return { root, keyPath, stateDir, config }
}

const writeCache = (stateDir, config, { token = 'FAKEKEY-cached', expiresAt, mode = 0o600, perms = DEFAULT_TOKEN_PERMISSIONS, appId } = {}) => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, 'token.json')
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1, appId: appId ?? config.appId, installationId: config.installationId,
    permissionsKey: permissionsKey(perms), token, expiresAt,
  }), { mode })
  chmodSync(file, mode)
  return file
}

const countingMint = (token = 'FAKEKEY-minted') => {
  const calls = []
  const mint = (args) => {
    calls.push(args)
    return { token, expiresAtMs: Date.now() + 60 * MIN }
  }
  return { mint, calls }
}

describe('signAppJwt', () => {
  test('RS256 头、iss/iat/exp 与签名', () => {
    const nowMs = 1_800_000_000_000
    const jwt = signAppJwt({ appId: 1234, privateKeyPem, nowMs })
    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
    expect(payload.iss).toBe('1234')
    expect(payload.iat).toBe(nowMs / 1000 - 60)
    expect(payload.exp - payload.iat).toBe(600)
    expect(payload.exp).toBeLessThanOrEqual(nowMs / 1000 + 600)
    const ok = verify('sha256', Buffer.from(`${h}.${p}`), createPublicKey(publicKeyPem), Buffer.from(s, 'base64url'))
    expect(ok).toBe(true)
  })
})

describe('mintInstallationToken', () => {
  const META = '\n__GH_APP_ROUTER_HTTP__'
  const fakeCurl = (stdout, extra = {}) => {
    const calls = []
    const impl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { status: 0, stdout, ...extra }
    }
    return { impl, calls }
  }
  const mintWith = (curl, overrides = {}) => mintInstallationToken({
    appId: 1234, installationId: 5678, privateKeyPem, permissions: { contents: 'read' },
    nowMs: 1_800_000_000_000, spawnImpl: curl.impl, ...overrides,
  })
  const okBody = JSON.stringify({
    token: 'FAKEKEY-minted', expires_at: '2030-01-01T00:00:00Z', permissions: { contents: 'read' },
  })

  test('命令与输入：curl、JWT 和令牌不进 argv、权限全是 read', () => {
    const curl = fakeCurl(`${okBody}${META}201`)
    const result = mintWith(curl)
    expect(result).toEqual({ token: 'FAKEKEY-minted', expiresAtMs: Date.parse('2030-01-01T00:00:00Z') })
    const [call] = curl.calls
    expect(call.cmd).toBe('/usr/bin/curl')
    const argv = call.args.join(' ')
    expect(argv).not.toContain('Bearer')
    expect(argv).not.toContain('FAKEKEY')
    expect(call.args).toContain('-K')
    expect(call.opts.input).toMatch(/Authorization: Bearer [\w-]+\.[\w-]+\.[\w-]+/)
    expect(call.opts.input).toContain('/app/installations/5678/access_tokens')
    const dataLine = call.opts.input.split('\n').find((l) => l.startsWith('data-binary'))
    expect(dataLine).toContain('contents')
    expect(dataLine).not.toContain('write')
  })

  test('HTTP 非 201 → mint_http_<code>', () => {
    expect(() => mintWith(fakeCurl(`{"message":"x"}${META}422`))).toThrow(expect.objectContaining({ code: 'mint_http_422' }))
  })

  test('curl 退出码非 0 → mint_transport', () => {
    expect(() => mintWith(fakeCurl('', { status: 7 }))).toThrow(expect.objectContaining({ code: 'mint_transport' }))
  })

  test('响应坏 → mint_response；权限含 write → mint_write_scope', () => {
    expect(() => mintWith(fakeCurl(`not json${META}201`))).toThrow(expect.objectContaining({ code: 'mint_response' }))
    const wide = JSON.stringify({ token: 'FAKEKEY-w', expires_at: '2030-01-01T00:00:00Z', permissions: { contents: 'write' } })
    expect(() => mintWith(fakeCurl(`${wide}${META}201`))).toThrow(expect.objectContaining({ code: 'mint_write_scope' }))
  })

  test('installationId 非法 → 抛错且不起 curl', () => {
    const curl = fakeCurl('')
    expect(() => mintWith(curl, { installationId: '1/../x' })).toThrow(TokenError)
    expect(curl.calls).toHaveLength(0)
  })

  test('错误信息不含 JWT 或令牌', () => {
    try {
      mintWith(fakeCurl(`{"token":"FAKEKEY-leak"}${META}500`))
    } catch (error) {
      expect(String(error.message)).not.toContain('FAKEKEY-leak')
      expect(String(error.message)).not.toContain('Bearer')
    }
  })
})

describe('acquireToken', () => {
  posixTest('新鲜缓存命中，不调 mint', () => {
    const env = makeEnv()
    const now = Date.now()
    writeCache(env.stateDir, env.config, { expiresAt: now + 50 * MIN })
    const { mint, calls } = countingMint()
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint })
    expect(r).toEqual({ ok: true, token: 'FAKEKEY-cached', source: 'cache' })
    expect(calls).toHaveLength(0)
  })

  posixTest('剩余不足 10 分钟 → 刷新并重写缓存，token.json 权限 600、state 目录 700', () => {
    const env = makeEnv()
    writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 9 * MIN })
    const { mint, calls } = countingMint()
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint })
    expect(r).toEqual({ ok: true, token: 'FAKEKEY-minted', source: 'minted' })
    expect(calls).toHaveLength(1)
    expect(calls[0].permissions).toEqual(DEFAULT_TOKEN_PERMISSIONS)
    expect(statSync(join(env.stateDir, 'token.json')).mode & 0o777).toBe(0o600)
    expect(statSync(env.stateDir).mode & 0o777).toBe(0o700)
    expect(existsSync(join(env.stateDir, 'token.lock'))).toBe(false)
    expect(REFRESH_MARGIN_MS).toBe(10 * MIN)
  })

  posixTest('剩余刚好 10 分钟以上仍算新鲜', () => {
    const env = makeEnv()
    const now = 1_800_000_000_000
    writeCache(env.stateDir, env.config, { expiresAt: now + 10 * MIN })
    const { mint, calls } = countingMint()
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint, nowMs: () => now })
    expect(r.source).toBe('cache')
    expect(calls).toHaveLength(0)
  })

  posixTest('缓存的 appId 或权限集不同 → 重新换', () => {
    const env = makeEnv()
    writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 50 * MIN, appId: 999 })
    const first = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint: first.mint }).source).toBe('minted')
    const narrowed = { ...env.config, tokenPermissions: { contents: 'read' } }
    const second = countingMint('FAKEKEY-narrow')
    const r = acquireToken({ config: narrowed, stateDir: env.stateDir, mint: second.mint })
    expect(r).toEqual({ ok: true, token: 'FAKEKEY-narrow', source: 'minted' })
    expect(second.calls[0].permissions).toEqual({ contents: 'read' })
  })

  posixTest('缓存文件 644 → 不用，换完后被替换为 600', () => {
    const env = makeEnv()
    const file = writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 50 * MIN, mode: 0o644 })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint }).source).toBe('minted')
    expect(calls).toHaveLength(1)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  posixTest('私钥 644 → key_permissions，不调 mint，即使缓存新鲜也拒', () => {
    const env = makeEnv({ keyMode: 0o644 })
    writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 50 * MIN })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint })).toEqual({ ok: false, reason: 'key_permissions' })
    expect(calls).toHaveLength(0)
  })

  posixTest('私钥 400 可用；不存在 → key_missing；软链 → key_not_file', () => {
    const ro = makeEnv({ keyMode: 0o400 })
    expect(acquireToken({ config: ro.config, stateDir: ro.stateDir, mint: countingMint().mint }).ok).toBe(true)
    const missing = makeEnv()
    rmSync(missing.keyPath)
    expect(acquireToken({ config: missing.config, stateDir: missing.stateDir, mint: countingMint().mint }).reason).toBe('key_missing')
    const linked = makeEnv()
    const target = join(linked.root, 'real.pem')
    writeFileSync(target, privateKeyPem, { mode: 0o600 })
    rmSync(linked.keyPath)
    symlinkSync(target, linked.keyPath)
    expect(acquireToken({ config: linked.config, stateDir: linked.stateDir, mint: countingMint().mint }).reason).toBe('key_not_file')
  })

  posixTest('私钥属主不是自己 → key_owner', () => {
    const env = makeEnv()
    const r = acquireToken({
      config: env.config, stateDir: env.stateDir, mint: countingMint().mint, uid: (process.getuid?.() ?? 0) + 1,
    })
    expect(r.reason).toBe('key_owner')
  })

  posixTest('state 目录 755 → state_dir_permissions，不擅自 chmod', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { mode: 0o755 })
    chmodSync(env.stateDir, 0o755)
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint }).reason).toBe('state_dir_permissions')
    expect(calls).toHaveLength(0)
    expect(statSync(env.stateDir).mode & 0o777).toBe(0o755)
  })

  permissionTest('state 目录 500 → lock_failed:EACCES，不抛异常', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { mode: 0o700 })
    chmodSync(env.stateDir, 0o500)
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint })).toEqual({
      ok: false, reason: 'lock_failed:EACCES',
    })
    expect(calls).toHaveLength(0)
  })

  posixTest('锁元数据部分写入后失败 → lock_failed:<code> 并删除不完整锁', () => {
    const env = makeEnv()
    const { mint, calls } = countingMint()
    let writes = 0
    const lockFs = {
      writeSync(_fd, _buffer, _offset, length) {
        if (writes++ === 0) {
          const partialLength = Math.floor(length / 2)
          return writeSync(_fd, _buffer, _offset, partialLength)
        }
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
    }
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint, lockFs })).toEqual({
      ok: false, reason: 'lock_failed:ENOSPC',
    })
    expect(calls).toHaveLength(0)
    expect(existsSync(join(env.stateDir, 'token.lock'))).toBe(false)
  })

  posixTest('锁文件属于已退出的进程 → 照常换且只换一次', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { mode: 0o700 })
    writeFileSync(join(env.stateDir, 'token.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now(), nonce: 'x' }), { mode: 0o600 })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint }).source).toBe('minted')
    expect(calls).toHaveLength(1)
  })

  posixTest('锁被活进程占住 → lock_timeout', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { mode: 0o700 })
    writeFileSync(join(env.stateDir, 'token.lock'), JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'x' }), { mode: 0o600 })
    const { mint, calls } = countingMint()
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint, lockWaitMs: 300, sleepMs: () => {} })
    expect(r).toEqual({ ok: false, reason: 'lock_timeout' })
    expect(calls).toHaveLength(0)
  })

  posixTest('刚创建、还没写入内容的空锁不算过期（不能被别的进程删掉）', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { mode: 0o700 })
    const lock = join(env.stateDir, 'token.lock')
    writeFileSync(lock, '', { mode: 0o600 })
    const { mint, calls } = countingMint()
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint, lockWaitMs: 200, sleepMs: () => {} })
    expect(r.reason).toBe('lock_timeout')
    expect(calls).toHaveLength(0)
    expect(existsSync(lock)).toBe(true)
  })

  posixTest('mint 抛错 → mint_failed:<code>，缓存不变，锁已删', () => {
    const env = makeEnv()
    const file = writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 1 * MIN })
    const before = readFileSync(file, 'utf8')
    const mint = () => { throw new TokenError('mint_http_422') }
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, mint })
    expect(r).toEqual({ ok: false, reason: 'mint_failed:mint_http_422' })
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(existsSync(join(env.stateDir, 'token.lock'))).toBe(false)
  })

  posixTest('并发 6 个进程同时过期 → 只换一次令牌', async () => {
    const env = makeEnv()
    const countFile = join(env.root, 'mint-count.txt')
    writeFileSync(countFile, '')
    const code = `
      import { appendFileSync } from 'node:fs'
      const { acquireToken } = await import(process.env.AT_MOD)
      const r = acquireToken({
        config: JSON.parse(process.env.AT_CFG),
        stateDir: process.env.AT_STATE,
        mint: () => {
          appendFileSync(process.env.AT_COUNT, 'x\\n')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
          return { token: 'FAKEKEY-race', expiresAtMs: Date.now() + 3600000 }
        },
      })
      console.log(r.ok ? r.token : 'FAIL:' + r.reason)
    `
    const childEnv = {
      ...process.env,
      AT_MOD: pathToFileURL(join(here, 'app-token.mjs')).href,
      AT_CFG: JSON.stringify(env.config),
      AT_STATE: env.stateDir,
      AT_COUNT: countFile,
    }
    const runChild = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: childEnv })
      let out = ''
      child.stdout.on('data', (d) => { out += d })
      child.on('error', reject)
      child.on('close', () => resolve(out.trim()))
    })
    const outputs = await Promise.all(Array.from({ length: 6 }, runChild))
    expect(outputs).toEqual(Array(6).fill('FAKEKEY-race'))
    expect(readFileSync(countFile, 'utf8').split('\n').filter(Boolean)).toHaveLength(1)
  }, 30000)
})

describe('写令牌：mintInstallationToken', () => {
  const META = '\n__GH_APP_ROUTER_HTTP__'
  const fakeCurl = (stdout) => {
    const calls = []
    return { calls, impl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0, stdout } } }
  }
  const respond = (permissions) => `${JSON.stringify({ token: 'FAKEKEY-write', expires_at: '2030-01-01T00:00:00Z', permissions })}${META}201`
  const mintWrite = (curl, category = 'issues') => mintInstallationToken({
    appId: 1234, installationId: 5678, privateKeyPem, permissions: { ...WRITE_CATEGORY_PERMISSIONS[category] },
    nowMs: 1_800_000_000_000, spawnImpl: curl.impl,
  })
  // curl 配置里的 data-binary 行是带转义的字符串：还原成 JSON 再比较，不靠字符串子串。
  const requestedPermissions = (call) => {
    const line = call.opts.input.split('\n').find((l) => l.startsWith('data-binary'))
    const quoted = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'))
    return JSON.parse(quoted.replace(/\\"/g, '"')).permissions
  }

  test.each(WRITE_CATEGORIES)('%s：请求只含这一类的 write；响应里 metadata 是 read 可以接受', (category) => {
    const curl = fakeCurl(respond({ ...WRITE_CATEGORY_PERMISSIONS[category], metadata: 'read' }))
    expect(mintWrite(curl, category)).toEqual({ token: 'FAKEKEY-write', expiresAtMs: Date.parse('2030-01-01T00:00:00Z') })
    expect(requestedPermissions(curl.calls[0])).toEqual(WRITE_CATEGORY_PERMISSIONS[category])
  })

  // 写死期望，不从 WRITE_CATEGORY_PERMISSIONS 反射：issues 类要带 pull_requests: write（对 PR 编号调 issues 端点，只有 issues: write 会 403，
  // 2026-11-06 对 PR #1828 实测），其它类别仍只有自己那一项；metadata 不在请求里（GitHub 自动附带 read）。
  test('每类写令牌请求的权限：issues 恰好是 issues + pull_requests 两项 write，其它类别只有自己一项', () => {
    expect(WRITE_CATEGORY_PERMISSIONS).toEqual({
      actions: { actions: 'write' },
      actions_variables: { actions_variables: 'write' },
      issues: { issues: 'write', pull_requests: 'write' },
      pull_requests: { pull_requests: 'write' },
    })
    expect(Object.keys(WRITE_CATEGORY_PERMISSIONS).sort()).toEqual([...WRITE_CATEGORIES].sort())
    expect(Object.isFrozen(WRITE_CATEGORY_PERMISSIONS)).toBe(true)
    expect(Object.isFrozen(WRITE_CATEGORY_PERMISSIONS.issues)).toBe(true)
  })

  test('issues 类：响应里 issues、pull_requests 都是 write、metadata 是 read → 接受', () => {
    const curl = fakeCurl(respond({ issues: 'write', pull_requests: 'write', metadata: 'read' }))
    expect(mintWrite(curl, 'issues').token).toBe('FAKEKEY-write')
    expect(requestedPermissions(curl.calls[0])).toEqual({ issues: 'write', pull_requests: 'write' })
  })

  test.each([
    ['issues 类多出另一项 write', 'issues', { issues: 'write', pull_requests: 'write', contents: 'write', metadata: 'read' }],
    ['issues 类 metadata 是 write', 'issues', { issues: 'write', pull_requests: 'write', metadata: 'write' }],
    ['issues 类出现 admin 权限', 'issues', { issues: 'write', administration: 'admin' }],
    ['pull_requests 类多出 issues: write', 'pull_requests', { pull_requests: 'write', issues: 'write', metadata: 'read' }],
    ['另一类 write 取代了目标类别', 'pull_requests', { issues: 'write', metadata: 'read' }],
    ['actions 类多出 pull_requests: write', 'actions', { actions: 'write', pull_requests: 'write' }],
  ])('响应里权限比请求的多：%s → mint_write_scope', (_label, category, granted) => {
    expect(() => mintWrite(fakeCurl(respond(granted)), category)).toThrow(expect.objectContaining({ code: 'mint_write_scope' }))
  })

  test('读令牌的响应仍必须全是 read（写权限出现在读请求的响应里也拒）', () => {
    const curl = fakeCurl(respond({ contents: 'read', issues: 'write' }))
    expect(() => mintInstallationToken({
      appId: 1234, installationId: 5678, privateKeyPem, permissions: { contents: 'read', issues: 'read' },
      nowMs: 1_800_000_000_000, spawnImpl: curl.impl,
    })).toThrow(expect.objectContaining({ code: 'mint_write_scope' }))
  })

  test('错误信息不含 JWT 或令牌', () => {
    try {
      mintWrite(fakeCurl(respond({ issues: 'write', contents: 'write' })))
      throw new Error('should not reach')
    } catch (error) {
      expect(String(error.message)).not.toContain('FAKEKEY')
      expect(String(error.message)).not.toContain('Bearer')
    }
  })
})

describe('写令牌：acquireToken', () => {
  const writeCachePath = (stateDir, category) => join(stateDir, `token-write-${category}.json`)
  const seedWriteCache = (stateDir, config, category, { token = `FAKEKEY-cached-${category}`, expiresAt, perms = WRITE_CATEGORY_PERMISSIONS[category] } = {}) => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const file = writeCachePath(stateDir, category)
    writeFileSync(file, JSON.stringify({
      schemaVersion: 1, appId: config.appId, installationId: config.installationId,
      permissionsKey: permissionsKey(perms), token, expiresAt,
    }), { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  }

  test('类别就是这四类，且冻结不可改', () => {
    expect([...WRITE_CATEGORIES]).toEqual(['actions', 'actions_variables', 'issues', 'pull_requests'])
    expect(Object.isFrozen(WRITE_CATEGORIES)).toBe(true)
  })

  posixTest.each(WRITE_CATEGORIES)('%s：按这一类的权限换令牌，缓存写在 token-write-<类别>.json（600），锁已删', (category) => {
    const env = makeEnv()
    const { mint, calls } = countingMint(`FAKEKEY-w-${category}`)
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, category, mint })
    expect(r).toEqual({ ok: true, token: `FAKEKEY-w-${category}`, source: 'minted' })
    expect(calls).toHaveLength(1)
    expect(calls[0].permissions).toEqual(WRITE_CATEGORY_PERMISSIONS[category])
    expect(statSync(writeCachePath(env.stateDir, category)).mode & 0o777).toBe(0o600)
    expect(existsSync(join(env.stateDir, `token-write-${category}.lock`))).toBe(false)
    expect(existsSync(join(env.stateDir, 'token.json'))).toBe(false) // 没碰读令牌的缓存
    // 第二次命中缓存，不再换
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category, mint }).source).toBe('cache')
    expect(calls).toHaveLength(1)
  })

  posixTest('读写缓存互不覆盖：新鲜的读令牌不能当写令牌用，换写令牌也不动读缓存', () => {
    const env = makeEnv()
    const readFile = writeCache(env.stateDir, env.config, { expiresAt: Date.now() + 50 * MIN })
    const readBefore = readFileSync(readFile, 'utf8')
    const { mint, calls } = countingMint('FAKEKEY-write-new')
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'issues', mint }))
      .toEqual({ ok: true, token: 'FAKEKEY-write-new', source: 'minted' })
    expect(calls).toHaveLength(1)
    expect(readFileSync(readFile, 'utf8')).toBe(readBefore)
    // 读令牌照旧命中自己的缓存，不会拿到写令牌
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, mint })).toEqual({ ok: true, token: 'FAKEKEY-cached', source: 'cache' })
    expect(calls).toHaveLength(1)
  })

  posixTest('各类别缓存互不覆盖', () => {
    const env = makeEnv()
    seedWriteCache(env.stateDir, env.config, 'issues', { expiresAt: Date.now() + 50 * MIN })
    const { mint, calls } = countingMint('FAKEKEY-actions-new')
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'actions', mint }).source).toBe('minted')
    expect(calls).toHaveLength(1)
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'issues', mint }))
      .toEqual({ ok: true, token: 'FAKEKEY-cached-issues', source: 'cache' })
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'actions', mint }))
      .toEqual({ ok: true, token: 'FAKEKEY-actions-new', source: 'cache' })
    expect(calls).toHaveLength(1)
  })

  posixTest.each([
    ['权限变过', { issues: 'read' }],
    ['上一版只含 issues: write 的缓存（部署后不能继续用，否则对 PR 编号照样 403）', { issues: 'write' }],
  ])('写缓存里记的权限集和这一类现在要的不同（%s）→ 重新换', (_label, perms) => {
    const env = makeEnv()
    seedWriteCache(env.stateDir, env.config, 'issues', { expiresAt: Date.now() + 50 * MIN, perms })
    const { mint, calls } = countingMint('FAKEKEY-reminted')
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'issues', mint }))
      .toEqual({ ok: true, token: 'FAKEKEY-reminted', source: 'minted' })
    expect(calls[0].permissions).toEqual({ issues: 'write', pull_requests: 'write' })
  })

  // 整条路径：acquireToken → mintInstallationToken → 假 curl，断言真正发给 GitHub 的请求体。
  posixTest.each([
    ['issues', { issues: 'write', pull_requests: 'write' }],
    ['pull_requests', { pull_requests: 'write' }],
    ['actions', { actions: 'write' }],
    ['actions_variables', { actions_variables: 'write' }],
  ])('%s：换令牌请求体的 permissions 恰好是 %o', (category, expected) => {
    const env = makeEnv()
    const calls = []
    const stdout = `${JSON.stringify({ token: `FAKEKEY-e2e-${category}`, expires_at: '2030-01-01T00:00:00Z', permissions: { ...expected, metadata: 'read' } })}\n__GH_APP_ROUTER_HTTP__201`
    const spawnImpl = (cmd, args, opts) => { calls.push(opts.input); return { status: 0, stdout } }
    const mint = (args) => mintInstallationToken({ ...args, spawnImpl })
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category, mint }))
      .toEqual({ ok: true, token: `FAKEKEY-e2e-${category}`, source: 'minted' })
    expect(calls).toHaveLength(1)
    const line = calls[0].split('\n').find((l) => l.startsWith('data-binary'))
    const body = JSON.parse(line.slice(line.indexOf('"') + 1, line.lastIndexOf('"')).replace(/\\"/g, '"'))
    expect(body).toEqual({ permissions: expected })
  })

  posixTest('写缓存剩余不足 10 分钟 → 刷新', () => {
    const env = makeEnv()
    seedWriteCache(env.stateDir, env.config, 'pull_requests', { expiresAt: Date.now() + 9 * MIN })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'pull_requests', mint }).source).toBe('minted')
    expect(calls).toHaveLength(1)
  })

  posixTest.each([
    ['不认识的类别', 'contents'],
    ['读权限名', 'metadata'],
    ['路径穿越', '../token'],
    ['空串', ''],
    ['大小写不对', 'Issues'],
  ])('类别无效：%s → write_category_invalid；不读私钥（私钥 644 也不报 key_permissions）、不换令牌、不写文件', (_label, category) => {
    const env = makeEnv({ keyMode: 0o644 })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category, mint })).toEqual({ ok: false, reason: 'write_category_invalid' })
    expect(calls).toHaveLength(0)
    expect(existsSync(env.stateDir)).toBe(false)
  })

  posixTest('config.writePermissions 没开这一类 → write_category_disabled，同样不读私钥；开了的类别照常', () => {
    const env = makeEnv({ keyMode: 0o644 })
    const config = { ...env.config, writePermissions: { actions: 'write' } }
    const { mint, calls } = countingMint()
    expect(acquireToken({ config, stateDir: env.stateDir, category: 'issues', mint })).toEqual({ ok: false, reason: 'write_category_disabled' })
    expect(calls).toHaveLength(0)
    // 开了的类别走到读私钥这一步（644 → 照常被拒）
    expect(acquireToken({ config, stateDir: env.stateDir, category: 'actions', mint })).toEqual({ ok: false, reason: 'key_permissions' })
  })

  posixTest('config.writePermissions 省略 → 四类都允许（总开关在路由层）', () => {
    const env = makeEnv()
    const { mint, calls } = countingMint()
    for (const category of WRITE_CATEGORIES) {
      expect(acquireToken({ config: env.config, stateDir: env.stateDir, category, mint }).ok).toBe(true)
    }
    expect(calls.map((c) => c.permissions)).toEqual(WRITE_CATEGORIES.map((c) => WRITE_CATEGORY_PERMISSIONS[c]))
  })

  posixTest('写令牌也过私钥检查：私钥 644 → key_permissions，即使写缓存新鲜', () => {
    const env = makeEnv({ keyMode: 0o644 })
    seedWriteCache(env.stateDir, env.config, 'issues', { expiresAt: Date.now() + 50 * MIN })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'issues', mint })).toEqual({ ok: false, reason: 'key_permissions' })
    expect(calls).toHaveLength(0)
  })

  posixTest('mint 抛错 → mint_failed:<code>，不写写缓存，锁已删，原因里没有令牌', () => {
    const env = makeEnv()
    const mint = () => { throw new TokenError('mint_http_422') }
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, category: 'actions_variables', mint })
    expect(r).toEqual({ ok: false, reason: 'mint_failed:mint_http_422' })
    expect(existsSync(writeCachePath(env.stateDir, 'actions_variables'))).toBe(false)
    expect(existsSync(join(env.stateDir, 'token-write-actions_variables.lock'))).toBe(false)
  })

  posixTest('锁被活进程占住 → lock_timeout；读令牌的锁不挡写令牌', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(env.stateDir, 'token.lock'), JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'n' }), { mode: 0o600 })
    const { mint, calls } = countingMint()
    expect(acquireToken({ config: env.config, stateDir: env.stateDir, category: 'issues', mint }).source).toBe('minted') // 读锁不相干
    writeFileSync(join(env.stateDir, 'token-write-actions.lock'), JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'n' }), { mode: 0o600 })
    const r = acquireToken({ config: env.config, stateDir: env.stateDir, category: 'actions', mint, lockWaitMs: 200, sleepMs: () => {} })
    expect(r).toEqual({ ok: false, reason: 'lock_timeout' })
    expect(calls).toHaveLength(1)
  })
})

describe('invalidateToken', () => {
  const seed = (stateDir, name) => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stateDir, name), '{}', { mode: 0o600 })
  }

  posixTest('不带类别只删读缓存；带类别只删那一类的写缓存', () => {
    const env = makeEnv()
    for (const name of ['token.json', 'token-write-issues.json', 'token-write-actions.json']) seed(env.stateDir, name)
    invalidateToken(env.stateDir)
    expect(['token.json', 'token-write-issues.json', 'token-write-actions.json'].map((n) => existsSync(join(env.stateDir, n)))).toEqual([false, true, true])
    invalidateToken(env.stateDir, 'issues')
    expect(['token.json', 'token-write-issues.json', 'token-write-actions.json'].map((n) => existsSync(join(env.stateDir, n)))).toEqual([false, false, true])
  })

  posixTest('类别无效 → 什么都不删（不会拼出别的文件名）', () => {
    const env = makeEnv()
    seed(env.stateDir, 'token.json')
    invalidateToken(env.stateDir, '../token')
    invalidateToken(env.stateDir, 'contents')
    expect(existsSync(join(env.stateDir, 'token.json'))).toBe(true)
  })

  posixTest('文件不存在不抛错', () => {
    const env = makeEnv()
    mkdirSync(env.stateDir, { recursive: true, mode: 0o700 })
    expect(() => invalidateToken(env.stateDir, 'pull_requests')).not.toThrow()
  })
})
