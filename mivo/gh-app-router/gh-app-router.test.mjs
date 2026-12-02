// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/gh-app-router.test.mjs
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, test } from './test-assertions.mjs'
import { DEFAULT_TOKEN_PERMISSIONS, permissionsKey, WRITE_CATEGORIES, WRITE_CATEGORY_PERMISSIONS } from './app-token.mjs'
import { GATE_DEFAULTS } from './user-gate.mjs'
import { appEnv, fallbackCause, loadConfig, runRouter, toWrittenExit, userEnv, writeBuffered, writesDisabled } from './gh-app-router.mjs'
import { REVIEW_ADD_ARGS, REVIEW_ADMIN_ARGS, REVIEW_REMOVE_ARGS, REVIEW_REPO, REVIEW_ROUTES } from './review-repo-fixtures.mjs'

const ROUTER_DIR = dirname(fileURLToPath(import.meta.url))
const posixTest = test.skipIf(process.platform === 'win32')
const REPO = 'xindong/mivo-canvas-plugin'
const APP_TOKEN = 'FAKEKEY-app-token-0001'
const writeTokenFor = (category) => `FAKEKEY-write-token-${category}`
const READ_ARGS = ['api', `repos/${REPO}/pulls/1/files`] // 单个 PR 对象带 mergeable_state，走 PraiseZhu；子资源走 App
const RATE_LIMIT_ERR = 'GraphQL: API rate limit already exceeded for user ID 290989140. (HTTP 403)\n'

let privateKeyPem
beforeAll(() => {
  privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
})

const roots = []
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true })
})

// fixture
// 假 gh：记录每次调用（argv、收到的令牌、stdin），按有无 GH_TOKEN 选 scenario.app / scenario.user 输出。
const fakeGhSource = (root) => `
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const root = ${JSON.stringify(root)}
const scenario = JSON.parse(readFileSync(root + '/scenario.json', 'utf8'))
const isApp = Boolean(process.env.GH_TOKEN)
const rawSide = isApp ? scenario.app : scenario.user
// sequence：按「同一边已被调用的次数」依次取不同输出（用于第一次限流、第二次成功）。
const prior = existsSync(root + '/calls.jsonl')
  ? readFileSync(root + '/calls.jsonl', 'utf8').split('\\n').filter(Boolean).filter((l) => (JSON.parse(l).ghToken !== null) === isApp).length
  : 0
const side = rawSide.sequence ? rawSide.sequence[Math.min(prior, rawSide.sequence.length - 1)] : rawSide
const startMs = Date.now()
let stdin = null
if (side.readStdin) { try { stdin = readFileSync(0) } catch { stdin = Buffer.alloc(0) } }
appendFileSync(root + '/calls.jsonl', JSON.stringify({
  argv: process.argv.slice(2),
  ghToken: process.env.GH_TOKEN ?? null,
  githubToken: process.env.GITHUB_TOKEN ?? null,
  stdinB64: stdin ? stdin.toString('base64') : null,
}) + '\\n')
process.on('SIGTERM', () => {
  appendFileSync(root + '/signals.txt', 'SIGTERM\\n')
  process.removeAllListeners('SIGTERM')
  process.kill(process.pid, 'SIGTERM')
})
if (side.sleepMs) await new Promise((resolve) => setTimeout(resolve, side.sleepMs))
appendFileSync(root + '/spans.jsonl', JSON.stringify({ app: isApp, start: startMs, end: Date.now() }) + '\\n')
if (side.stdout) process.stdout.write(side.stdout)
if (side.stderr) process.stderr.write(side.stderr)
if (side.sleepAfterMs) await new Promise((resolve) => setTimeout(resolve, side.sleepAfterMs))
process.exitCode = side.code ?? 0
`

// shareWith：与另一个 App 共用同一个 root（共用假 gh、场景、调用记录和 pz-slots 父目录），模拟 ~/mivo-gh-router 下并列的几个 App 目录。
function makeApp({ keyMode = 0o600, config = true, token = true, scenario = {}, userGate, routes, writePermissions, writeTokens = [], repos = [REPO], shareWith, name = 'praisebuild' } = {}) {
  const root = shareWith ? shareWith.root : realpathSync(mkdtempSync(join(tmpdir(), 'gh-router-')))
  if (!shareWith) roots.push(root)
  const appDir = join(root, name)
  cpSync(ROUTER_DIR, appDir, { recursive: true, filter: (src) => !src.endsWith('.test.mjs') })

  const setScenario = (next) => writeFileSync(join(root, 'scenario.json'), JSON.stringify(next))
  if (!shareWith) {
    mkdirSync(join(root, 'fake'))
    writeFileSync(join(root, 'fake', 'gh.mjs'), fakeGhSource(root))
    writeFileSync(join(root, 'fake', 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${root}/fake/gh.mjs" "$@"\n`)
    chmodSync(join(root, 'fake', 'gh'), 0o755)
    setScenario({ app: { stdout: 'app-out', stderr: 'app-err', code: 3 }, user: { stdout: 'user-out', stderr: 'user-err', code: 0 }, ...scenario })
  }

  const keyPath = join(root, `key-${name}.pem`)
  writeFileSync(keyPath, privateKeyPem, { mode: keyMode })
  chmodSync(keyPath, keyMode)

  const cfg = {
    schemaVersion: 1, app: 'praisebuild', appId: 1234, installationId: 5678, keyPath,
    realGh: join(root, 'fake', 'gh'), repos,
    ...(userGate ? { userGate } : {}),
    ...(routes === undefined ? {} : { routes }),
    ...(writePermissions === undefined ? {} : { writePermissions }),
  }
  if (config) {
    writeFileSync(join(appDir, 'config.json'), JSON.stringify(cfg), { mode: 0o600 })
    chmodSync(join(appDir, 'config.json'), 0o600)
  }
  const stateDir = join(appDir, 'state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  chmodSync(stateDir, 0o700)
  if (token) {
    writeFileSync(join(stateDir, 'token.json'), JSON.stringify({
      schemaVersion: 1, appId: 1234, installationId: 5678,
      permissionsKey: permissionsKey(DEFAULT_TOKEN_PERMISSIONS), token: APP_TOKEN,
      expiresAt: Date.now() + 50 * 60 * 1000,
    }), { mode: 0o600 })
    chmodSync(join(stateDir, 'token.json'), 0o600)
  }
  // 预置各类别的写令牌缓存（换令牌要走真 curl，测试里不碰网络）。
  for (const category of writeTokens) {
    const file = join(stateDir, `token-write-${category}.json`)
    writeFileSync(file, JSON.stringify({
      schemaVersion: 1, appId: 1234, installationId: 5678,
      permissionsKey: permissionsKey(WRITE_CATEGORY_PERMISSIONS[category]), token: writeTokenFor(category),
      expiresAt: Date.now() + 50 * 60 * 1000,
    }), { mode: 0o600 })
    chmodSync(file, 0o600)
  }

  const baseEnv = (extra = {}) => ({
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, ...extra,
  })
  const run = (args, { input, env } = {}) => {
    const r = spawnSync('/bin/sh', [join(appDir, 'bin', 'gh'), ...args], { input, env: baseEnv(env) })
    return { code: r.status, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8'), raw: r }
  }
  const calls = () => {
    const file = join(root, 'calls.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  }
  const logs = () => {
    const dir = join(stateDir, 'logs')
    if (!existsSync(dir)) return []
    return readdirSync(dir).flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  }
  // 并发用：不阻塞，返回 Promise<{code, stdout, stderr}>。
  const runAsync = (args, { input, env } = {}) => new Promise((resolve) => {
    const child = spawn('/bin/sh', [join(appDir, 'bin', 'gh'), ...args], { env: baseEnv(env) })
    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
  // 假 gh 自己记的起止时间（user 边 = 没带 GH_TOKEN），用来算同一时刻有几个 gh 在跑。
  const spans = ({ app = false } = {}) => {
    const file = join(root, 'spans.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.app === app)
  }
  return { root, appDir, stateDir, keyPath, run, runAsync, calls, logs, spans, setScenario, baseEnv }
}

posixTest('#268: 新仓的 App 令牌不可用或 HTTP 403 时，三条调用均报错且不回落个人 gh', () => {
  const options = { repos: [REPO, REVIEW_REPO], routes: REVIEW_ROUTES, writeTokens: ['issues'] }
  const unavailable = makeApp({ ...options, keyMode: 0o644 })
  const denied = makeApp({ ...options, scenario: {
    app: { stderr: 'gh: Resource not accessible by integration (HTTP 403)\n', code: 1 },
    user: { stdout: 'personal-gh-would-have-succeeded', code: 0 },
  } })
  for (const argv of [REVIEW_ADMIN_ARGS, REVIEW_ADD_ARGS, REVIEW_REMOVE_ARGS]) {
    let result = unavailable.run(argv)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('key_permissions')
    expect(result.stderr).toContain('没有改用 PraiseZhu')
    result = denied.run(argv)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('HTTP 403')
    expect(result.stderr).toContain('没有改用 PraiseZhu')
  }
  expect(unavailable.calls()).toEqual([])
  expect(denied.calls().map(({ argv, ghToken }) => [argv, ghToken])).toEqual([
    [REVIEW_ADMIN_ARGS, APP_TOKEN], [REVIEW_ADD_ARGS, writeTokenFor('issues')], [REVIEW_REMOVE_ARGS, writeTokenFor('issues')],
  ])
}, 20000)

// 同一时刻最多几个在跑；起止同一毫秒时先算结束（保守不会低估重叠的反方向：只会少数一个）。
const peakOverlap = (spans) => {
  const events = spans.flatMap((e) => [[e.start, 1], [e.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let current = 0
  let peak = 0
  for (const [, delta] of events) {
    current += delta
    peak = Math.max(peak, current)
  }
  return peak
}

describe('分流（端到端，经 sh 入口）', () => {
  posixTest('App 路径：令牌只给 gh 子进程；输出与退出码原样返回', () => {
    const app = makeApp()
    const r = app.run(READ_ARGS, { env: { GITHUB_TOKEN: 'FAKEKEY-caller' } })
    const calls = app.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0].ghToken).toBe(APP_TOKEN)
    expect(calls[0].githubToken).toBeNull()
    expect(r.stdout).toBe('app-out')
    expect(r.stderr).toBe('app-err')
    expect(r.code).toBe(3)
  })

  posixTest('PraiseZhu 路径：剥离 GH_TOKEN / GITHUB_TOKEN', () => {
    const app = makeApp()
    const r = app.run(['api', 'user'], { env: { GH_TOKEN: 'FAKEKEY-caller', GITHUB_TOKEN: 'FAKEKEY-caller2' } })
    const [call] = app.calls()
    expect(app.calls()).toHaveLength(1)
    expect(call.ghToken).toBeNull()
    expect(call.githubToken).toBeNull()
    expect(r.stdout).toBe('user-out')
    expect(r.code).toBe(0)
  })

  posixTest('stdin 逐字节转发（含中文、emoji、CRLF、NUL）', () => {
    const payload = Buffer.concat([Buffer.from('评论 🚀\r\nline2\r\n'), Buffer.from([0, 1, 2, 255]), Buffer.from('尾')])
    const app = makeApp({ scenario: { user: { readStdin: true, stdout: 'ok' } } })
    app.run(['pr', 'comment', '1', '-R', REPO, '--body-file', '-'], { input: payload })
    expect(Buffer.from(app.calls()[0].stdinB64, 'base64').equals(payload)).toBe(true)
  })

  posixTest('graphql mutation 走 --input -：包装器读出分类后原样转给 PraiseZhu', () => {
    const body = Buffer.from(JSON.stringify({ query: 'mutation{x}', variables: { n: '评论' } }))
    const app = makeApp({ scenario: { user: { readStdin: true, stdout: 'ok' } } })
    app.run(['api', 'graphql', '--input', '-'], { input: body })
    const calls = app.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0].ghToken).toBeNull()
    expect(Buffer.from(calls[0].stdinB64, 'base64').equals(body)).toBe(true)
  })

  posixTest('graphql 读请求走 App，stdin 也原样转给 gh', () => {
    const body = Buffer.from(JSON.stringify({ query: '{repository(owner:"xindong",name:"mivo-canvas-plugin"){id}}' }))
    const app = makeApp({ scenario: { app: { readStdin: true, stdout: 'gql', code: 0 } } })
    const r = app.run(['api', 'graphql', '--input', '-'], { input: body })
    const [call] = app.calls()
    expect(call.ghToken).toBe(APP_TOKEN)
    expect(Buffer.from(call.stdinB64, 'base64').equals(body)).toBe(true)
    expect(r.stdout).toBe('gql')
  })

  posixTest('graphql 嵌套跨仓 repositories 查询直接走 PraiseZhu', () => {
    const body = Buffer.from(JSON.stringify({
      query: '{repository(owner:"xindong",name:"mivo-canvas-plugin"){owner{repositories(first:100){nodes{nameWithOwner}}}}}',
    }))
    const app = makeApp({ scenario: { user: { readStdin: true, stdout: 'user-out' } } })
    const r = app.run(['api', 'graphql', '--input', '-'], { input: body })
    const [call] = app.calls()
    expect(app.calls()).toHaveLength(1)
    expect(call.ghToken).toBeNull()
    expect(Buffer.from(call.stdinB64, 'base64').equals(body)).toBe(true)
    expect(r.stdout).toBe('user-out')
  })

  test('appEnv / userEnv 返回新对象，不改入参，也不碰 process.env', () => {
    const input = { PATH: '/x', GH_TOKEN: 'FAKEKEY-a', GITHUB_TOKEN: 'FAKEKEY-b', GH_ENTERPRISE_TOKEN: 'FAKEKEY-c', KEEP: '1' }
    const snapshot = { ...input }
    const user = userEnv(input)
    const app = appEnv(input, 'FAKEKEY-new')
    expect(input).toEqual(snapshot)
    expect(user).toEqual({ PATH: '/x', KEEP: '1' })
    expect(app).toMatchObject({ PATH: '/x', KEEP: '1', GH_TOKEN: 'FAKEKEY-new', GH_PROMPT_DISABLED: '1' })
    expect(app.GITHUB_TOKEN).toBeUndefined()
    expect(process.env.GH_TOKEN).not.toBe('FAKEKEY-new')
  })
})

describe('App 读失败回落 PraiseZhu', () => {
  const cases = [
    ['403 integration', READ_ARGS, { stderr: 'gh: Resource not accessible by integration (HTTP 403)', code: 1 }],
    ['404', READ_ARGS, { stderr: 'gh: Not Found (HTTP 404)', code: 1 }],
    ['--include 状态行 404', [...READ_ARGS, '--include'], { stdout: 'HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"message":"Not Found"}', code: 1 }],
    ['graphql 解析不到仓', ['api', 'graphql', '-f', 'query={repository(owner:"xindong",name:"mivo-canvas-plugin"){id}}'],
      { stdout: '{"errors":[{"message":"Could not resolve to a Repository with the name x"}]}', code: 1 }],
    ['pr view GraphQL 无权限', ['pr', 'view', '1', '-R', REPO, '--json', 'state'],
      { stderr: 'GraphQL: Resource not accessible by integration (repository.pullRequest)', code: 1 }],
    ['403 限流', READ_ARGS, { stderr: 'gh: API rate limit exceeded (HTTP 403)', code: 1 }],
  ]
  posixTest.each(cases)('%s', (_label, args, appSide) => {
    const app = makeApp({ scenario: { app: appSide, user: { stdout: 'user-out', code: 0 } } })
    const r = app.run(args)
    const calls = app.calls()
    expect(calls.map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect(r.stdout).toBe('user-out')
    expect(r.stderr).not.toContain('Resource not accessible')
    expect(r.stderr).not.toContain('Not Found')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1).route).toBe('app>user')
  })

  posixTest('401 → 回落并删掉缓存令牌', () => {
    const app = makeApp({ scenario: { app: { stderr: 'gh: Bad credentials (HTTP 401)', code: 1 } } })
    const r = app.run(READ_ARGS)
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect(r.stdout).toBe('user-out')
    expect(existsSync(join(app.stateDir, 'token.json'))).toBe(false)
  })

  posixTest('私钥权限 644 → 不碰 App，直接用 PraiseZhu，日志写明原因', () => {
    const app = makeApp({ keyMode: 0o644 })
    const r = app.run(READ_ARGS)
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1)).toMatchObject({ route: 'app>user', reason: 'fallback:token_unavailable:key_permissions' })
  })

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('锁创建 EACCES → token unavailable 分支回落 PraiseZhu', () => {
    const app = makeApp({ token: false })
    chmodSync(app.stateDir, 0o500)
    const r = app.run(READ_ARGS)
    expect(app.calls().map((call) => call.ghToken)).toEqual([null])
    expect(r.stdout).toBe('user-out')
    expect(r.code).toBe(0)
  })

  posixTest.each([
    ['502', { stderr: 'gh: Bad Gateway (HTTP 502)', code: 1 }, READ_ARGS],
    ['422', { stderr: 'gh: Validation Failed (HTTP 422)', code: 1 }, READ_ARGS],
    ['pr checks 退出 8', { stdout: 'pending', code: 8 }, ['pr', 'checks', '1', '-R', REPO]],
  ])('不回落：%s 原样返回 App 结果', (_label, appSide, args) => {
    const app = makeApp({ scenario: { app: appSide } })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(1)
    expect(r.code).toBe(appSide.code)
    expect(r.stdout).toBe(appSide.stdout ?? '')
    expect(r.stderr).toBe(appSide.stderr ?? '')
  })

  posixTest('App 子进程被 SIGTERM 终止：不回落 PraiseZhu，退出码 143，只跑了一次', async () => {
    const app = makeApp({
      userGate: { retryBaseMs: 300, retryJitterMs: 0, retryMaxWaitMs: 2000 },
      scenario: {
        app: { stderr: RATE_LIMIT_ERR, code: 1, sleepAfterMs: 3000 }, // App 已写出限流文字、仍在跑
        user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] }, // 回落就会再发两次请求
      },
    })
    const child = spawn('/bin/sh', [join(app.appDir, 'bin', 'gh'), ...READ_ARGS], { env: app.baseEnv() })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 500)) // App 已经写出限流错误，还在运行
    child.kill('SIGTERM')
    const result = await closed
    expect(result.code === 143 || result.signal === 'SIGTERM').toBe(true)
    await new Promise((r) => setTimeout(r, 1200)) // 回落的话 300ms 退避之后就会再发 PraiseZhu 请求
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN]) // 只有 App 那一次，没有回落
    expect(app.logs().at(-1)).toMatchObject({ route: 'app', exit: 143 })
  }, 20000)

  test('fallbackCause：pr/issue 命令不看 stdout 业务内容', () => {
    const result = { code: 1, stdout: Buffer.from('issue 正文里碰巧写了 Could not resolve to a Repository'), stderr: Buffer.from('boom') }
    expect(fallbackCause(result, { cmd: 'issue view' })).toBeNull()
    expect(fallbackCause(result, { cmd: 'api graphql' })).toBe('app_not_found')
    expect(fallbackCause({ ...result, code: 0 }, { cmd: 'api graphql' })).toBeNull()
    expect(fallbackCause({ code: 4, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, { cmd: 'pr view' })).toBe('app_unauthorized')
  })
})

describe('GraphQL node 查询', () => {
  const NODE_DECISION = { cmd: 'api graphql', reason: 'graphql_node' }
  const NOT_FOUND_BODY = '{"data":{"nodes":[{"id":"PR_a"},null]},"errors":[{"type":"NOT_FOUND","path":["nodes",1],"message":"Could not resolve to a node with the global id of \'PR_b\'"}]}'
  const NULL_OTHER_BODY = '{"data":{"pr":null},"errors":[{"message":"Something went wrong"}]}'
  const NO_DATA_BODY = '{"errors":[{"message":"Something went wrong"}]}'
  const failed = (stdout, stderr = 'gh: x\n', code = 1) => ({ code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) })

  test.each([
    ['错误文字 + NOT_FOUND', failed(NOT_FOUND_BODY, "gh: Could not resolve to a node with the global id of 'PR_b'\n"), NODE_DECISION, 'app_not_found'],
    ['只靠 NOT_FOUND 类型', failed('{"data":{"node":null},"errors":[{"type":"NOT_FOUND","message":"x"}]}'), NODE_DECISION, 'app_not_found'],
    ['FORBIDDEN 类型', failed('{"data":{"node":null},"errors":[{"type":"FORBIDDEN","message":"x"}]}'), NODE_DECISION, 'app_denied'],
    ['根字段 null + 其它错误', failed(NULL_OTHER_BODY), NODE_DECISION, 'app_node_null'],
    ['--include 状态行和头', failed(`HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${NULL_OTHER_BODY}`), NODE_DECISION, 'app_node_null'],
    ['没有 data', failed(NO_DATA_BODY), NODE_DECISION, null],
    ['stdout 不是 JSON', failed('not json', 'gh: boom\n'), NODE_DECISION, null],
    ['退出 0', failed(NOT_FOUND_BODY, '', 0), NODE_DECISION, null],
    ['repository 查询不看响应体', failed(NULL_OTHER_BODY), { cmd: 'api graphql', reason: 'graphql_query' }, null],
  ])('fallbackCause：%s', (_label, result, decision, expected) => {
    expect(fallbackCause(result, decision)).toBe(expected)
  })

  posixTest('nodes 部分 null → 回落 PraiseZhu，调用方只拿到回落结果，stdin 原样重放', () => {
    const input = JSON.stringify({ query: '{nodes(ids:["PR_a","PR_b"]){id}}' })
    const app = makeApp({ scenario: {
      app: { readStdin: true, stdout: NOT_FOUND_BODY, stderr: "gh: Could not resolve to a node with the global id of 'PR_b'\n", code: 1 },
      user: { readStdin: true, stdout: 'user-out', code: 0 },
    } })
    const r = app.run(['api', 'graphql', '--input', '-'], { input })
    const calls = app.calls()
    expect(calls.map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect(Buffer.from(calls[1].stdinB64, 'base64').toString('utf8')).toBe(input)
    expect(r.stdout).toBe('user-out')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'app>user', cmd: 'api graphql', reason: 'fallback:app_not_found' })
  })

  posixTest('node 为 null + 其它错误 → 回落', () => {
    const app = makeApp({ scenario: { app: { stdout: NULL_OTHER_BODY.replace('"pr"', '"node"'), stderr: 'gh: Something went wrong\n', code: 1 } } })
    const r = app.run(['api', 'graphql', '-f', 'query={node(id:"PR_a"){id}}'])
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1)).toMatchObject({ route: 'app>user', reason: 'fallback:app_node_null' })
  })

  posixTest('App 正常 → 不回落，结果原样返回', () => {
    const app = makeApp({ scenario: { app: { stdout: '{"data":{"node":{"id":"PR_a"}}}', code: 0 } } })
    const r = app.run(['api', 'graphql', '-f', 'query={node(id:"PR_a"){id}}'])
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN])
    expect(r.stdout).toBe('{"data":{"node":{"id":"PR_a"}}}')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'app', cmd: 'api graphql', reason: 'graphql_node' })
  })

  posixTest('没有 data 的错误 → 不回落，App 结果原样返回', () => {
    const appSide = { stdout: NO_DATA_BODY, stderr: 'gh: Something went wrong\n', code: 1 }
    const app = makeApp({ scenario: { app: appSide } })
    const r = app.run(['api', 'graphql', '-f', 'query={node(id:"PR_a"){id}}'])
    expect(app.calls()).toHaveLength(1)
    expect(r.stdout).toBe(appSide.stdout)
    expect(r.stderr).toBe(appSide.stderr)
    expect(r.code).toBe(1)
  })
})

describe('停用开关与配置', () => {
  posixTest('appDir/DISABLED → 合格的 App 请求也走 PraiseZhu', () => {
    const app = makeApp()
    writeFileSync(join(app.appDir, 'DISABLED'), '')
    const r = app.run(READ_ARGS, { env: { GH_TOKEN: 'FAKEKEY-caller' } })
    expect(app.calls()).toEqual([expect.objectContaining({ ghToken: null, githubToken: null })])
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1).reason).toBe('disabled')
  })

  posixTest('root/DISABLED 对所有 App 生效', () => {
    const app = makeApp()
    writeFileSync(join(app.root, 'DISABLED'), '')
    app.run(READ_ARGS)
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
  })

  posixTest('config.json 缺失且 PATH 里同时有包装器和真 gh → 直通且不递归', () => {
    const app = makeApp({ config: false })
    const env = { PATH: `${join(app.appDir, 'bin')}:${join(app.root, 'fake')}:${dirname(process.execPath)}:/usr/bin:/bin` }
    const r = app.run(READ_ARGS, { env })
    expect(app.calls()).toHaveLength(1)
    expect(app.calls()[0].ghToken).toBeNull()
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1).reason).toBe('config_missing')
  })

  posixTest('配置权限宽于 600 或 realGh 指回包装器 → 视为无效配置', () => {
    const app = makeApp()
    chmodSync(join(app.appDir, 'config.json'), 0o644)
    expect(loadConfig(app.appDir)).toEqual({ ok: false, reason: 'config_invalid' })
    chmodSync(join(app.appDir, 'config.json'), 0o600)
    expect(loadConfig(app.appDir).ok).toBe(true)
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, realGh: join(app.appDir, 'bin', 'gh') }), { mode: 0o600 })
    expect(loadConfig(app.appDir).reason).toBe('config_invalid')
  })

  posixTest.each([
    ['写权限', { tokenPermissions: { contents: 'write' } }],
    ['多余字段', { extra: 1 }],
    ['仓库名大写', { repos: ['Xindong/Repo'] }],
    ['appId 不是整数', { appId: '1234' }],
  ])('配置校验：%s → config_invalid', (_label, patch) => {
    const app = makeApp()
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, ...patch }), { mode: 0o600 })
    expect(loadConfig(app.appDir).reason).toBe('config_invalid')
  })

  posixTest('GH_APP_ROUTER_EXPLAIN=1 只打印决定，不起 gh', () => {
    const app = makeApp()
    const r = app.run(READ_ARGS, { env: { GH_APP_ROUTER_EXPLAIN: '1' } })
    expect(JSON.parse(r.stderr)).toEqual({ route: 'app', reason: 'rest_get', cmd: 'api', app: 'praisebuild' })
    expect(r.code).toBe(0)
    expect(app.calls()).toHaveLength(0)
    const user = app.run(['api', 'user'], { env: { GH_APP_ROUTER_EXPLAIN: '1' } })
    expect(JSON.parse(user.stderr)).toMatchObject({ route: 'user', reason: 'identity_endpoint' })
  })
})

describe('routes 开关', () => {
  const ROUTES_ALL_FALSE = { adminRead: false, secretsRead: false, writes: false }
  const ROUTE_KEYS = Object.keys(ROUTES_ALL_FALSE)
  const writeConfig = (app, patch) => {
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, ...patch }), { mode: 0o600 })
  }

  posixTest('省略 → 三个开关全 false；旧配置照常有效', () => {
    const app = makeApp()
    expect(loadConfig(app.appDir).config.routes).toEqual(ROUTES_ALL_FALSE)
    writeConfig(app, { routes: {} })
    expect(loadConfig(app.appDir).config.routes).toEqual(ROUTES_ALL_FALSE)
  })

  posixTest.each([
    ['adminRead', { adminRead: true }],
    ['secretsRead', { secretsRead: true }],
    ['全开', { adminRead: true, secretsRead: true }],
    ['显式 false', { adminRead: false }],
  ])('接受布尔值：%s', (_label, routes) => {
    const app = makeApp({ routes })
    const loaded = loadConfig(app.appDir)
    expect(loaded.ok).toBe(true)
    expect(loaded.config.routes).toEqual({ ...ROUTES_ALL_FALSE, ...routes })
  })

  posixTest.each([
    ['已移除的 mergeState', { mergeState: true }],
    ['已移除的 mergeState（false 也不认）', { mergeState: false }],
    ['未知键', { bogus: true }],
    ['未知键与合法键并存', { adminRead: true, adminWrite: true }],
    ['键名大小写不对', { adminread: true }],
    ['原型键', JSON.parse('{"__proto__": true}')],
    ['字符串值', { adminRead: 'true' }],
    ['数字值 1', { adminRead: 1 }],
    ['数字值 0', { secretsRead: 0 }],
    ['null 值', { adminRead: null }],
    ['对象值', { adminRead: {} }],
    ['数组值', { adminRead: [true] }],
    ['routes 是 null', null],
    ['routes 是数组', []],
    ['routes 是字符串', 'adminRead'],
    ['routes 是 true', true],
  ])('配置校验：%s → config_invalid', (_label, routes) => {
    const app = makeApp()
    writeConfig(app, { routes })
    expect(loadConfig(app.appDir)).toEqual({ ok: false, reason: 'config_invalid' })
  })

  posixTest('routes 无效 → 直通 PraiseZhu（包括本该走 App 的请求），日志写明原因', () => {
    const app = makeApp({ routes: { adminRead: true, bogus: true } })
    const PATH = `${join(app.root, 'fake')}:${app.baseEnv().PATH}` // 配置不可用时按 PATH 找真 gh
    const r = app.run(READ_ARGS, { env: { GH_TOKEN: 'FAKEKEY-caller', PATH } })
    expect(app.calls()).toEqual([expect.objectContaining({ ghToken: null })])
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason: 'config_invalid' })
  })

  posixTest('tokenPermissions 仍只许 read：开关不放宽它', () => {
    const app = makeApp({ routes: { adminRead: true, secretsRead: true } })
    writeConfig(app, { tokenPermissions: { ...DEFAULT_TOKEN_PERMISSIONS, administration: 'write' } })
    expect(loadConfig(app.appDir).reason).toBe('config_invalid')
    writeConfig(app, { tokenPermissions: { ...DEFAULT_TOKEN_PERMISSIONS, secrets: 'write' } })
    expect(loadConfig(app.appDir).reason).toBe('config_invalid')
    writeConfig(app, { tokenPermissions: { ...DEFAULT_TOKEN_PERMISSIONS, administration: 'read', secrets: 'read' } })
    const loaded = loadConfig(app.appDir)
    expect(loaded.ok).toBe(true)
    expect(loaded.config.tokenPermissions).toMatchObject({ administration: 'read', secrets: 'read' })
  })

  posixTest('只改 routes 不改令牌权限：省略 tokenPermissions 时仍是默认只读集', () => {
    const app = makeApp({ routes: { adminRead: true, secretsRead: true } })
    expect(loadConfig(app.appDir).config.tokenPermissions).toEqual(DEFAULT_TOKEN_PERMISSIONS)
  })

  // [开关, 标题, argv]
  const SWITCHED = [
    ['adminRead', 'branches/<ref>/protection', ['api', `repos/${REPO}/branches/main/protection`]],
    ['adminRead', 'rulesets/rule-suites', ['api', `repos/${REPO}/rulesets/rule-suites`]],
    ['adminRead', 'actions/runners', ['api', `repos/${REPO}/actions/runners`]],
    ['secretsRead', 'actions/secrets/<name>', ['api', `repos/${REPO}/actions/secrets/MY_SECRET`]],
  ]
  const APP_OK = { stdout: 'app-out', stderr: '', code: 0 }

  posixTest.each(SWITCHED)('%s 关着：%s 走 PraiseZhu；打开后走 App', (key, _label, args) => {
    const closed = makeApp({ scenario: { app: APP_OK } })
    expect(closed.run(args).stdout).toBe('user-out')
    expect(closed.calls().map((c) => c.ghToken)).toEqual([null])

    const open = makeApp({ routes: { [key]: true }, scenario: { app: APP_OK } })
    const r = open.run(args, { env: { GITHUB_TOKEN: 'FAKEKEY-caller' } })
    expect(open.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN])
    expect(r.stdout).toBe('app-out')
    expect(open.logs().at(-1)).toMatchObject({ route: 'app', exit: 0 })

    // 别的开关打开不影响这一条
    const others = ROUTE_KEYS.filter((k) => k !== key)
    const other = makeApp({ routes: Object.fromEntries(others.map((k) => [k, true])), scenario: { app: APP_OK } })
    expect(other.run(args).stdout).toBe('user-out')
    expect(other.calls().map((c) => c.ghToken)).toEqual([null])
  })

  posixTest.each([
    ['pr view --json mergeStateStatus', ['pr', 'view', '1', '-R', REPO, '--json', 'number,mergeStateStatus']],
    ['REST 单个 PR（mergeable_state）', ['api', `repos/${REPO}/pulls/1`]],
    ['REST rulesets/<id>（current_user_can_bypass）', ['api', `repos/${REPO}/rulesets/123`]],
    ['GraphQL mergeStateStatus', ['api', 'graphql', '-f', `query={repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){mergeStateStatus}}}`]],
  ])('身份相关的读即使所有开关打开也走 PraiseZhu：%s', (_label, args) => {
    const app = makeApp({ routes: Object.fromEntries(ROUTE_KEYS.map((k) => [k, true])), scenario: { app: APP_OK } })
    const r = app.run(args)
    expect(r.stdout).toBe('user-out')
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
    expect(app.logs().at(-1).route).toBe('user')
  })

  posixTest.each(SWITCHED)('SC6 %s 打开、App 403：%s 回落 PraiseZhu 一次，调用方只看到 PraiseZhu 的输出', (key, _label, args) => {
    const userSide = { stdout: 'user-out', stderr: 'user-warn', code: 0 }
    const direct = makeApp({ scenario: { user: userSide } }).run(args) // 开关关着时调用方本来看到的结果
    const app = makeApp({
      routes: { [key]: true },
      scenario: { app: { stderr: 'gh: Resource not accessible by integration (HTTP 403)', code: 1 }, user: userSide },
    })
    const r = app.run(args)
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null]) // 只回落一次
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: direct.code, stdout: direct.stdout, stderr: direct.stderr })
    expect(r.stderr).not.toContain('Resource not accessible')
    expect(app.logs().at(-1)).toMatchObject({ route: 'app>user', reason: 'fallback:app_denied', exit: 0 })
  })

  posixTest('SC6 回落后 PraiseZhu 自己的失败也原样返回（退出码、stderr），不再多发请求', () => {
    const app = makeApp({
      routes: { adminRead: true },
      scenario: {
        app: { stderr: 'gh: Resource not accessible by integration (HTTP 403)', code: 1 },
        user: { stderr: 'gh: Not Found (HTTP 404)', code: 1 },
      },
    })
    const r = app.run(['api', `repos/${REPO}/branches/main/protection`])
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })
  })

  posixTest('Metadata 读不需要开关：collaborators/<login>/permission、rules/branches/<ref>（含末段 %2F）默认走 App', () => {
    for (const tail of ['collaborators/PraiseZhu/permission', 'rules/branches/feature%2Fone', 'commits/feature%2Fone']) {
      const app = makeApp({ scenario: { app: APP_OK } })
      expect(app.run(['api', `repos/${REPO}/${tail}`]).stdout).toBe('app-out')
      expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN])
    }
    const app = makeApp({ scenario: { app: APP_OK } })
    expect(app.run(['label', 'list', '-R', REPO, '--json', 'name,color,description,id']).stdout).toBe('app-out')
    expect(app.run(['label', 'create', 'x', '-R', REPO]).stdout).toBe('user-out')
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
  })

  posixTest('DISABLED 优先于开关', () => {
    const app = makeApp({ routes: { adminRead: true } })
    writeFileSync(join(app.appDir, 'DISABLED'), '')
    app.run(['api', `repos/${REPO}/branches/main/protection`])
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
    expect(app.logs().at(-1).reason).toBe('disabled')
  })

  posixTest('GH_APP_ROUTER_EXPLAIN=1 随开关给出不同决定（部署后自检用）', () => {
    const explain = (app, args) => JSON.parse(app.run(args, { env: { GH_APP_ROUTER_EXPLAIN: '1' } }).stderr)
    const pr = ['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus']
    expect(explain(makeApp(), pr)).toEqual({ route: 'user', reason: 'sensitive_json_field', cmd: 'pr view', app: 'praisebuild' })
    // 身份相关的读不设开关：任何 routes 组合都是 user
    expect(explain(makeApp({ routes: { adminRead: true, secretsRead: true } }), pr)).toEqual({ route: 'user', reason: 'sensitive_json_field', cmd: 'pr view', app: 'praisebuild' })
    const perm = ['api', `repos/${REPO}/collaborators/PraiseZhu/permission`]
    expect(explain(makeApp(), perm)).toEqual({ route: 'app', reason: 'rest_metadata', cmd: 'api', app: 'praisebuild' })
    const protection = ['api', `repos/${REPO}/branches/main/protection`]
    expect(explain(makeApp(), protection)).toMatchObject({ route: 'user', reason: 'admin_endpoint' })
    expect(explain(makeApp({ routes: { adminRead: true } }), protection)).toMatchObject({ route: 'app', reason: 'rest_admin_read' })
  })
})

describe('日志', () => {
  posixTest('权限 600、字段固定、不含令牌 / 私钥 / 请求内容', () => {
    const app = makeApp({ scenario: { app: { stderr: 'gh: Not Found (HTTP 404)', code: 1 } } })
    app.run(READ_ARGS) // app>user
    app.run(['api', `repos/${REPO}/issues/1/comments`, '-f', 'body=secret-comment-body']) // user
    app.setScenario({ app: { stdout: 'ok', code: 0 }, user: { stdout: 'u', code: 0 } })
    app.run(READ_ARGS) // app
    const entries = app.logs()
    expect(entries.map((e) => e.route)).toEqual(['app>user', 'user', 'app'])
    const base = ['cmd', 'exit', 'ms', 'reason', 'route', 'ts']
    const guarded = [...base, 'gate', 'retried', 'spans', 'waitMs']
    // app>user（只读回落）：占槽 + 抓输出，多一个 rateLimited；user 写请求：占槽但不抓输出，没有 rateLimited；app：不经 PraiseZhu 出口。
    expect(entries.map((e) => Object.keys(e).sort())).toEqual([
      [...guarded, 'rateLimited'].sort(), guarded.sort(), base.sort(),
    ])
    const dir = join(app.stateDir, 'logs')
    const [file] = readdirSync(dir)
    expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const text = readFileSync(join(dir, file), 'utf8')
    for (const secret of [APP_TOKEN, 'secret-comment-body', 'BEGIN', privateKeyPem.split('\n')[1]]) {
      expect(text).not.toContain(secret)
    }
  })

  posixTest('新建当天日志时清掉 14 天前的旧文件', () => {
    const app = makeApp()
    const dir = join(app.stateDir, 'logs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const old = join(dir, 'route-2020-01-01.jsonl')
    writeFileSync(old, '{}\n')
    execFileSync('touch', ['-t', '202001010000', old])
    app.run(READ_ARGS)
    expect(existsSync(old)).toBe(false)
  })
})

describe('PraiseZhu 出口：并发上限与限流重试', () => {
  const FAST = { retryBaseMs: 20, retryJitterMs: 0, retryMaxWaitMs: 500 }
  // 走 PraiseZhu 的只读 GraphQL（含 viewer）；和盯梢的 mergeStateStatus 查询是同一类。
  const VIEWER_QUERY = ['api', 'graphql', '-f', 'query={viewer{login}}']
  const MERGE_QUERY = ['api', 'graphql', '-f', `query={repository(owner:"xindong",name:"mivo-canvas-plugin"){pullRequest(number:1){mergeStateStatus}}}`]

  posixTest('20 个并发的 PraiseZhu GraphQL：同一时刻最多 4 个在跑（默认），全部成功', async () => {
    const app = makeApp({ scenario: { user: { sleepMs: 120, stdout: 'ok', code: 0 } } })
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => app.runAsync(i % 2 ? VIEWER_QUERY : MERGE_QUERY)))
    expect(results.every((r) => r.code === 0 && r.stdout === 'ok')).toBe(true)
    const spans = app.spans()
    expect(spans).toHaveLength(20)
    expect(peakOverlap(spans)).toBeLessThanOrEqual(GATE_DEFAULTS.maxConcurrent)
    expect(peakOverlap(spans)).toBeGreaterThanOrEqual(2) // 确实并发过，不是串行凑出来的
    const entries = app.logs()
    expect(entries).toHaveLength(20)
    expect(entries.every((e) => e.gate === 'acquired' && e.retried === false && e.rateLimited === false)).toBe(true)
    expect(entries.some((e) => e.waitMs > 0)).toBe(true)
    expect(peakOverlap(entries.flatMap((e) => e.spans.map(([start, end]) => ({ start, end }))))).toBeLessThanOrEqual(GATE_DEFAULTS.maxConcurrent + 1)
    expect(existsSync(join(app.root, 'pz-slots'))).toBe(true)
    expect(readdirSync(join(app.root, 'pz-slots'))).toEqual([]) // 全部释放
  }, 60000)

  posixTest('maxConcurrent 可配：1 → 严格串行', async () => {
    const app = makeApp({ userGate: { maxConcurrent: 1 }, scenario: { user: { sleepMs: 60, stdout: 'ok', code: 0 } } })
    const results = await Promise.all(Array.from({ length: 6 }, () => app.runAsync(VIEWER_QUERY)))
    expect(results.every((r) => r.code === 0)).toBe(true)
    expect(peakOverlap(app.spans())).toBe(1)
  }, 30000)

  posixTest('两个 App 目录共用同一组槽位：合计最多 N 个', async () => {
    const first = makeApp({ userGate: { maxConcurrent: 2 }, scenario: { user: { sleepMs: 100, stdout: 'ok', code: 0 } } })
    const second = makeApp({ shareWith: first, name: 'praisewatch', userGate: { maxConcurrent: 2 } })
    // 每个目录各 10 个（SC2）：交替分发，偶数给 second、奇数给 first。
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).runAsync(VIEWER_QUERY)))
    expect(results.every((r) => r.code === 0)).toBe(true)
    expect(first.spans()).toHaveLength(20)
    expect(peakOverlap(first.spans())).toBeLessThanOrEqual(2)
    expect(first.logs().length).toBe(10)
    expect(second.logs().length).toBe(10)
  }, 60000)

  posixTest('App 失败回落到 PraiseZhu 的请求同样占槽（只数 PraiseZhu 那一边）', async () => {
    const app = makeApp({
      userGate: { maxConcurrent: 2 },
      scenario: { app: { stderr: 'gh: Not Found (HTTP 404)', code: 1 }, user: { sleepMs: 100, stdout: 'ok', code: 0 } },
    })
    const results = await Promise.all(Array.from({ length: 10 }, () => app.runAsync(READ_ARGS)))
    expect(results.every((r) => r.code === 0 && r.stdout === 'ok')).toBe(true)
    expect(app.spans({ app: true })).toHaveLength(10)
    expect(app.spans()).toHaveLength(10)
    expect(peakOverlap(app.spans())).toBeLessThanOrEqual(2)
    expect(app.logs().every((e) => e.route === 'app>user')).toBe(true)
  }, 30000)

  posixTest('只读请求遇到限流错误：重试一次，调用方只看到第二次的结果', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, stdout: 'first-body', code: 1 }, { stdout: 'second-body', code: 0 }] } },
    })
    const r = app.run(['api', 'user'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('second-body')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const [entry] = app.logs()
    expect(entry).toMatchObject({ route: 'user', exit: 0, retried: true, rateLimited: false, gate: 'acquired' })
    expect(entry.spans).toHaveLength(2)
    expect(entry.spans[1][0]).toBeGreaterThanOrEqual(entry.spans[0][1] + 15) // 中间真的退避过
  })

  posixTest.each([
    ['api GET', ['api', 'user']],
    ['GraphQL（盯梢那类 mergeStateStatus 查询）', MERGE_QUERY],
    ['pr view --json mergeStateStatus', ['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus']],
    ['issue list --json projectItems', ['issue', 'list', '-R', REPO, '--json', 'projectItems']],
    ['pr ls 别名（--search 判给 PraiseZhu）', ['pr', 'ls', '-R', REPO, '--json', 'number', '--search', 'x']],
    ['issue ls 别名（人读输出判给 PraiseZhu）', ['issue', 'ls', '-R', REPO]],
  ])('只读重试覆盖：%s', (_label, args) => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(app.logs().at(-1)).toMatchObject({ retried: true, rateLimited: false })
  })

  // 审查 #1755 P2：`ls` 是 gh list 的短别名（pr/issue/run/variable）。isReadOnly 按 argv[0]+argv[1] 查表时
  // 认不出别名，只读请求限流后一次都不重试（calls=1）。这里让别名和规范写法跑同一条「限流 → 成功」序列。
  posixTest('ls 别名与规范写法的重试次数一致', () => {
    const runOnce = (args) => {
      const app = makeApp({
        userGate: FAST,
        scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
      })
      const r = app.run(args)
      return { calls: app.calls().length, code: r.code, stdout: r.stdout, log: app.logs().at(-1) }
    }
    const canonical = runOnce(['pr', 'list', '-R', REPO, '--json', 'number', '--search', 'x'])
    const alias = runOnce(['pr', 'ls', '-R', REPO, '--json', 'number', '--search', 'x'])
    expect(canonical).toMatchObject({ calls: 2, code: 0, stdout: 'ok' })
    expect(alias).toMatchObject({ calls: 2, code: 0, stdout: 'ok' })
    expect(alias.log).toMatchObject({ retried: true, rateLimited: false })
  })

  // 审查 #1755 P2：pflag 的布尔选项接受 `=true` / `=false` 等号写法（`--include=true`、`-i=false`、`--paginate=true`）。
  // parseFlags 曾把 bool 的等号写法一律记成 unknown，isReadOnly 随即判成写请求，这些合法的只读调用限流后一次都不重试
  // （calls=1）。这里逐个走完整的 runRouter：「首次限流 → 第二次成功」，调用方只看到第二次的结果。
  posixTest.each([
    ['--include', ['api', 'user', '--include']],
    ['--include=true', ['api', 'user', '--include=true']],
    ['--include=false', ['api', 'user', '--include=false']],
    ['-i', ['api', 'user', '-i']],
    ['-i=true', ['api', 'user', '-i=true']],
    ['-i=false', ['api', 'user', '-i=false']],
    ['--paginate=true', ['api', `repos/${REPO}/pulls/1`, '--paginate=true']],
    ['--paginate=false', ['api', `repos/${REPO}/pulls/1`, '--paginate=false']],
  ])('api 布尔选项 %s：限流后仍然只读重试一次', (_label, args) => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: 'first-body', stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'second-body', code: 0 }] } },
    })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(2)
    expect(app.calls()[0].argv).toEqual(args)
    expect(r.stdout).toBe('second-body')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  // 审查 #1755 P2：pflag 对同一个布尔选项是最后一次赋值生效，`--watch --watch=false` / `--web --web=false`
  // 说到底是真实请求。旧实现只把 `=false` 当「没写」，却不删前面裸写法留下的记录：
  // (1) `--watch --watch=false` 仍被 isGateExempt 当已设置 → 不占槽；(2) `--web --web=false` 仍被 isReadOnly
  // 当开浏览器 → 限流后一次都不重试。这里两条都在 runRouter 上验。
  posixTest('布尔选项先开后关（--web --web=false）：仍算只读，限流后重试一次', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, stdout: 'first-body', code: 1 }, { stdout: 'second-body', code: 0 }] } },
    })
    const r = app.run(['pr', 'view', '1', '-R', REPO, '--web', '--web=false'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('second-body')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0, gate: 'acquired' })
  })

  // 布尔等号写法不是 retry 的例外：写请求照样只占槽、绝不重试。
  posixTest('api 写请求带布尔等号选项：不重试', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { stdout: 'created', stderr: 'gh: API rate limit exceeded (HTTP 403)\n', code: 1 } },
    })
    const r = app.run(['api', `repos/${REPO}/issues`, '-X', 'POST', '-f', 'title=x', '--paginate=true'])
    expect(app.calls()).toHaveLength(1)
    expect(r.stdout).toBe('created')
    expect(r.code).toBe(1)
    const [entry] = app.logs()
    expect(entry).toMatchObject({ route: 'user', retried: false })
    expect(entry).not.toHaveProperty('rateLimited') // 写请求不抓输出，日志里没有这个字段
  })

  posixTest('ls 别名和规范写法走同一条路：pr ls 与 pr list 一样用 App 令牌', () => {
    const app = makeApp({ scenario: { app: { stdout: 'app-out', code: 0 } } })
    const r = app.run(['pr', 'ls', '-R', REPO, '--json', 'number'])
    expect(r.stdout).toBe('app-out')
    expect(app.calls()).toHaveLength(1)
    expect(app.calls()[0].ghToken).toBe(APP_TOKEN)
  })

  // SC5：pr/issue/run 的 stdout 是业务内容，里面出现行首 `Retry-After:` 不能当响应头，否则算出等 3600 秒，本可重试的只读请求一次都不重试。
  posixTest('非 api 只读命令的业务输出里有 Retry-After 行 → 仍按基础退避重试一次', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: 'Retry-After: 3600\n', stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['pr', 'view', '1', '-R', REPO, '--json', 'mergeStateStatus'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ retried: true, rateLimited: false })
  })

  // 审查 #1755：`api --include` 的 stdout 是「状态行 + 头 + 空行 + 正文」，正文行首的 `Retry-After: 3600`
  // 曾被头部正则当成真的响应头 → 等待超上限 → 一次都不重试。只该取首个空行前的头块。
  posixTest('api --include 状态行后的正文行首 Retry-After 不算头 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"message":"secondary rate limit"}\r\nRetry-After: 3600\r\n'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: 'gh: HTTP 403\n', code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', 'user', '--include'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  posixTest('api --include 正文里的 x-ratelimit-* 不算头 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"secondary rate limit"}\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 4000000000\r\n'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: 'gh: HTTP 403\n', code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', 'user', '--include'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(app.logs().at(-1)).toMatchObject({ retried: true, rateLimited: false })
  })

  // 审查 #1755 P2（重复类 rate-limit-header-parsing）：`--paginate --include` 的正文之后也可能出现
  // 「HTTP/2.0 403 Forbidden + Retry-After: 3600」。页边界无法从文本可靠证明，包裆器只采信第一个响应头块，
  // 退回基础退避并仍然重试一次（不再一次都不重试）。
  posixTest('api --paginate --include 正文里的伪状态行不算头块 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 4000000000\r\n\r\n[{"number":1}]\r\nHTTP/2.0 403 Forbidden\r\nRetry-After: 3600\r\n\r\n{"message":"API rate limit exceeded"}'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: 'gh: HTTP 403\n', code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', `repos/${REPO}/pulls/1`, '--paginate', '--include'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  // 审查 #1755 P2：`--jq` 会改写正文，用户可控的 jq 输出里同样可以有伪状态行。只认首个真实响应头块。
  posixTest('api --include --jq 输出的伪状态行不算头块 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\npr body\nHTTP/2.0 403 Forbidden\nRetry-After: 3600\n'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', `repos/${REPO}/pulls/1`, '--include', '--jq', '.body'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  // 审查 #1755 P2（重复类 rate-limit-header-parsing，第 8 轮）：`--include` 才是「stdout 以响应头块开头」的唯一
  // 结构证据。没带 `--include` 时 stdout 全是正文（`--jq` / `--template` 的产物也在里面），开头的伪状态行同样是
  // 正文；旧实现只看 cmd 是不是 api，才能从正文算出 3600 秒 → null → 一次都不重试。
  posixTest('api --paginate --jq 没有 --include：正文伪状态行不算头 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\nRetry-After: 3600\r\n\r\npr body\n'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', `repos/${REPO}/pulls/1`, '--paginate', '--jq', '.body'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  posixTest('api --template 没有 --include：正文伪状态行不算头 → 仍按基础退避重试一次', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\nRetry-After: 3600\r\n\r\n{{.body}}\n'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', `repos/${REPO}/pulls/1`, '--template', '{{.body}}'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  // classify 的 deny 里 --search 只是分流限制，请求仍是只读：限流时同样要重试一次。
  posixTest('带 --search 的只读命令（路由判给 PraiseZhu）也重试一次', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['pr', 'list', '-R', REPO, '--search', 'x', '--json', 'number'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false })
  })

  // 审查 #1755 P2（重复类 readonly-retry-eligibility）：`--help` 是 gh 的全局布尔，`=false` 与
  // `--help --help=false`（最后一次是关）都会真的发请求。旧实现把 `--help=false` 记成看不懂的选项、
  // 把 `--help --help=false` 当 help，只读资格丢了——限流后只跑一次。这里经 `bin/gh` 入口验证两种写法 calls=2。
  posixTest.each([
    ['api', ['api', 'user', '--help=false']],
    ['api 先开后关', ['api', 'user', '--help', '--help=false']],
    ['api =0', ['api', 'user', '--help=0']],
    ['pr view（非白名单仓）', ['pr', 'view', '1', '-R', 'other/repo', '--json', 'state', '--help=false']],
    ['pr ls 别名', ['pr', 'ls', '-R', 'other/repo', '--json', 'number', '--help', '--help=false']],
  ])('全局 help 的 =false 写法仍是只读：限流后重试一次：%s', (_label, args) => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(2)
    expect(app.calls().every((c) => c.ghToken === null)).toBe(true) // 走的是 PraiseZhu 出口
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  // 审查 #1755 P2（重复类 readonly-retry-eligibility，连续 3 轮）：`--help` 是 gh 的 root persistent flag，
  // cobra 允许它出现在命令前（`gh --help=false api user`）或命令与子命令之间（`gh pr --help=false view 1`）。
  // 只按 argv[0]/argv[1] 认命令时，这些写法被判成 unknown_command/help：只读请求限流后只跑一次。
  // 这里逐个经 `bin/gh` 入口跑完整的「首次限流 → 第二次成功」。
  posixTest.each([
    ['命令前 api', ['--help=false', 'api', 'user']],
    ['命令前先开后关 api', ['--help', '--help=false', 'api', 'user']],
    ['命令前 pr view', ['--help=false', 'pr', 'view', '1', '-R', 'other/repo', '--json', 'state']],
    ['命令与子命令之间 pr view', ['pr', '--help=false', 'view', '1', '-R', 'other/repo', '--json', 'state']],
    ['命令与子命令之间 pr ls 别名', ['pr', '--help=false', 'ls', '-R', 'other/repo', '--json', 'number']],
    ['命令前关、命令后开、命令与子命令之间再关', ['--help', 'pr', '--help=false', 'view', '1', '-R', 'other/repo', '--json', 'state']],
  ])('全局 help 位于命令前/子命令前仍是只读：限流后重试一次：%s', (_label, args) => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(2)
    expect(app.calls().every((c) => c.ghToken === null)).toBe(true) // 走的是 PraiseZhu 出口
    expect(r.stdout).toBe('ok')
    expect(r.code).toBe(0)
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', retried: true, rateLimited: false, exit: 0 })
  })

  posixTest('第二次仍然限流：不再重试第三次，返回第二次的输出和退出码，日志记 rateLimited', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stderr: 'second: secondary rate limit\n', code: 1 }] } },
    })
    const r = app.run(['api', 'user'])
    expect(app.calls()).toHaveLength(2)
    expect(r.code).toBe(1)
    expect(r.stderr).toBe('second: secondary rate limit\n')
    expect(app.logs().at(-1)).toMatchObject({ retried: true, rateLimited: true, exit: 1 })
  })

  posixTest('不是限流的失败（404）不重试', () => {
    const app = makeApp({ userGate: FAST, scenario: { user: { stderr: 'gh: Not Found (HTTP 404)', code: 1 } } })
    const r = app.run(['api', 'user'])
    expect(app.calls()).toHaveLength(1)
    expect(r.code).toBe(1)
    expect(r.stderr).toBe('gh: Not Found (HTTP 404)')
    expect(app.logs().at(-1)).toMatchObject({ retried: false, rateLimited: false })
  })

  posixTest('Retry-After 超过上限 → 不等、不重试，原样返回第一次的输出', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\nRetry-After: 120\r\n\r\n{"message":"secondary rate limit"}'
    const app = makeApp({ userGate: FAST, scenario: { user: { stdout: body, stderr: 'gh: HTTP 403\n', code: 1 } } })
    const r = app.run(['api', 'user', '--include'])
    expect(app.calls()).toHaveLength(1)
    expect(r.stdout).toBe(body)
    expect(r.code).toBe(1)
    expect(app.logs().at(-1)).toMatchObject({ retried: false, rateLimited: true })
  })

  posixTest('Retry-After 在上限内 → 按它等一下再重试', () => {
    const body = 'HTTP/2.0 403 Forbidden\r\nRetry-After: 0\r\n\r\n{"message":"secondary rate limit"}'
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stdout: body, stderr: 'gh: HTTP 403\n', code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', 'user', '--include'])
    expect(app.calls()).toHaveLength(2)
    expect(r.stdout).toBe('ok')
  })

  posixTest('退避期间不占槽：N=1 时另一个请求能在第一个等待重试的时候跑完', async () => {
    const app = makeApp({
      userGate: { maxConcurrent: 1, retryBaseMs: 600, retryJitterMs: 0, retryMaxWaitMs: 2000 },
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    let firstDone = false
    const first = app.runAsync(['api', 'user']).then((r) => { firstDone = true; return r })
    for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 20))
    const second = await app.runAsync(['api', 'user']) // 第一个在退避：槽是空的，这条立刻拿到
    expect(second.code).toBe(0)
    expect(firstDone).toBe(false) // 第二个先于第一个的重试完成：退避时没有占着槽
    expect((await first).code).toBe(0)
    const spans = app.spans()
    expect(spans).toHaveLength(3)
    expect(peakOverlap(spans)).toBeLessThanOrEqual(1)
  }, 20000)

  posixTest.each([
    ['显式 POST', ['api', '-X', 'POST', `repos/${REPO}/issues/1/comments`]],
    ['带字段没写 GET', ['api', `repos/${REPO}/issues/1/comments`, '-f', 'body=x']],
    ['PATCH', ['api', `repos/${REPO}/issues/1`, '--method=PATCH']],
    ['DELETE', ['api', '-XDELETE', `repos/${REPO}/issues/1`]],
    ['GraphQL mutation', ['api', 'graphql', '-f', 'query=mutation{addStar(input:{starrableId:"x"}){clientMutationId}}']],
    ['GraphQL mutation（夹着 viewer）', ['api', 'graphql', '-f', 'query=mutation{updateIssue(input:{id:"x"}){issue{viewerCanReact}}}']],
    ['pr comment', ['pr', 'comment', '1', '-R', REPO, '--body', 'x']],
    ['pr merge', ['pr', 'merge', '1', '-R', REPO, '--squash']],
    ['issue create', ['issue', 'create', '-R', REPO, '--title', 't', '--body', 'b']],
  ])('写请求遇到限流绝不重试：%s', (_label, args) => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, stdout: 'write-body', code: 1 }, { stdout: 'would-be-second', code: 0 }] } },
    })
    const r = app.run(args)
    expect(app.calls()).toHaveLength(1)
    expect(r.code).toBe(1)
    expect(r.stderr).toBe(RATE_LIMIT_ERR)
    expect(r.stdout).toBe('write-body')
    const [entry] = app.logs()
    expect(entry).toMatchObject({ retried: false, gate: 'acquired' })
    expect(entry).not.toHaveProperty('rateLimited') // 写请求的输出不经包装器，看不到限流与否
  })

  posixTest('写请求也占槽：N=1 时 5 个并发的写请求严格串行', async () => {
    const app = makeApp({ userGate: { maxConcurrent: 1 }, scenario: { user: { sleepMs: 50, code: 0 } } })
    const results = await Promise.all(Array.from({ length: 5 }, () => app.runAsync(['pr', 'comment', '1', '-R', REPO, '--body', 'x'])))
    expect(results.every((r) => r.code === 0)).toBe(true)
    expect(peakOverlap(app.spans())).toBe(1)
  }, 20000)

  posixTest('重试时 stdin 逐字节重放（含 NUL、非 UTF-8 字节、CRLF）', () => {
    const query = '{viewer{login}}'
    const body = Buffer.from(JSON.stringify({ query, variables: { note: '评论 🚀\r\n' } }))
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { readStdin: true, sequence: [{ readStdin: true, stderr: RATE_LIMIT_ERR, code: 1 }, { readStdin: true, stdout: 'ok', code: 0 }] } },
    })
    const r = app.run(['api', 'graphql', '--input', '-'], { input: body })
    const calls = app.calls()
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(Buffer.from(call.stdinB64, 'base64').equals(body)).toBe(true)
    expect(r.stdout).toBe('ok')
  })

  posixTest('stdin 里是 mutation → 不重试', () => {
    const body = Buffer.from(JSON.stringify({ query: 'mutation{viewer{x}}' }))
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { readStdin: true, sequence: [{ readStdin: true, stderr: RATE_LIMIT_ERR, code: 1 }, { readStdin: true, code: 0 }] } },
    })
    app.run(['api', 'graphql', '--input', '-'], { input: body })
    expect(app.calls()).toHaveLength(1)
  })

  posixTest('槽位被活进程占满且等待超时 → 照常执行请求，日志记 gate:timeout', () => {
    const app = makeApp({ userGate: { maxConcurrent: 1, slotWaitMs: 200 }, scenario: { user: { stdout: 'ok', code: 0 } } })
    const slots = join(app.root, 'pz-slots')
    mkdirSync(slots)
    writeFileSync(join(slots, 'slot-0'), JSON.stringify({ pid: process.pid, token: 'held-by-test' }))
    const r = app.run(['api', 'user'])
    expect(r.stdout).toBe('ok')
    expect(app.calls()).toHaveLength(1)
    const [entry] = app.logs()
    expect(entry.gate).toBe('timeout')
    expect(entry.waitMs).toBeGreaterThanOrEqual(150)
    expect(JSON.parse(readFileSync(join(slots, 'slot-0'), 'utf8')).token).toBe('held-by-test') // 没有误删别人的槽
  })

  // 审查 #1755 P2：`gh repo edit -h <homepage>` 的 `-h` 是值选项，不是 help。曾无条件当 help → isGateExempt
  // 判 true → 真实的 PATCH 不占并发槽，并行时重现本 PR 要抑制的突发限流。
  posixTest('repo edit -h <homepage> 不算 help：照常占槽（槽满时等槽超时才放行）', () => {
    const app = makeApp({ userGate: { maxConcurrent: 1, slotWaitMs: 200 }, scenario: { user: { stdout: 'ok', code: 0 } } })
    const slots = join(app.root, 'pz-slots')
    mkdirSync(slots)
    writeFileSync(join(slots, 'slot-0'), JSON.stringify({ pid: process.pid, token: 'held-by-test' }))
    const r = app.run(['repo', 'edit', REPO, '-h', 'https://example.com'])
    expect(r.code).toBe(0)
    expect(app.calls()).toHaveLength(1)
    const [entry] = app.logs()
    expect(entry.gate).toBe('timeout')
    expect(entry.waitMs).toBeGreaterThanOrEqual(150)
    expect(JSON.parse(readFileSync(join(slots, 'slot-0'), 'utf8')).token).toBe('held-by-test')
  })

  // 审查 #1755 P2：`--help --help=false` 按 pflag 是关掉 help，请求会真的执行（`gh --help --help=false --version` 跑 version）。
  // 旧实现只把 `=false` 当没写、不删前面裸 `--help` 的记录 → isGateExempt 仍判 true → 真实请求不占并发槽。
  // 这里用活进程占满槽位，请求必须等槽超时才放行（日志 gate:"timeout"）。
  posixTest('--help --help=false 仍占槽（槽满时等槽超时才放行）', () => {
    const app = makeApp({ userGate: { maxConcurrent: 1, slotWaitMs: 200 }, scenario: { user: { stdout: 'ok', code: 0 } } })
    const slots = join(app.root, 'pz-slots')
    mkdirSync(slots)
    writeFileSync(join(slots, 'slot-0'), JSON.stringify({ pid: process.pid, token: 'held-by-test' }))
    const r = app.run(['api', 'user', '--help', '--help=false'])
    expect(r.code).toBe(0)
    expect(app.calls()).toHaveLength(1)
    const [entry] = app.logs()
    expect(entry.gate).toBe('timeout')
    expect(entry.waitMs).toBeGreaterThanOrEqual(150)
    expect(JSON.parse(readFileSync(join(slots, 'slot-0'), 'utf8')).token).toBe('held-by-test')
  })

  // 审查 #1755 P2（同一类，反方向）：命令前的 `--help` 被后面的 `--help=false` 关掉时是真实请求，必须占槽。
  // 这里用活进程占满槽位：请求要等槽超时才放行（日志 gate:"timeout"），证明它没有因为前置 help 被豁免。
  posixTest('命令前的 --help 被后面的 =false 关掉：仍占槽（槽满时等槽超时才放行）', () => {
    const app = makeApp({ userGate: { maxConcurrent: 1, slotWaitMs: 200 }, scenario: { user: { stdout: 'ok', code: 0 } } })
    const slots = join(app.root, 'pz-slots')
    mkdirSync(slots)
    writeFileSync(join(slots, 'slot-0'), JSON.stringify({ pid: process.pid, token: 'held-by-test' }))
    const r = app.run(['--help', 'pr', 'create', '-R', REPO, '--title', 'x', '--help=false'])
    expect(r.code).toBe(0)
    expect(app.calls()).toHaveLength(1)
    const [entry] = app.logs()
    expect(entry.gate).toBe('timeout')
    expect(entry.waitMs).toBeGreaterThanOrEqual(150)
  })

  posixTest('槽位目录建不出来 → 照常执行，日志记 gate:error', () => {
    const app = makeApp({ scenario: { user: { stdout: 'ok', code: 0 } } })
    writeFileSync(join(app.root, 'pz-slots'), 'a file, not a directory')
    const r = app.run(['api', 'user'])
    expect(r.stdout).toBe('ok')
    expect(app.logs().at(-1).gate).toBe('error')
  })

  posixTest('持有槽位的进程已退出 → 下一个请求自动回收，不用人工清理', () => {
    const app = makeApp({ userGate: { maxConcurrent: 1 }, scenario: { user: { stdout: 'ok', code: 0 } } })
    const slots = join(app.root, 'pz-slots')
    mkdirSync(slots)
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    writeFileSync(join(slots, 'slot-0'), JSON.stringify({ pid: dead, token: 'crashed' }))
    const r = app.run(['api', 'user'])
    expect(r.stdout).toBe('ok')
    expect(app.logs().at(-1)).toMatchObject({ gate: 'acquired' })
    expect(app.logs().at(-1).waitMs).toBeLessThan(1000)
  })

  posixTest.each([
    ['auth', ['auth', 'status']],
    ['run watch', ['run', 'watch', '1', '-R', REPO]],
    ['pr checks --watch', ['pr', 'checks', '1', '-R', REPO, '--watch']],
    ['help', ['pr', 'view', '--help']],
    // 审查 #1755 P2（重复类 readonly-retry-eligibility）：未注册的 `-h…` 由 pflag 直接按 help 处理，
    // `-h=false` 也是 help（gh 2.92 实测），不发请求、不占槽。
    ['help -h=false', ['api', 'user', '-h=false']],
  ])('不占槽、不抓输出：%s', (_label, args) => {
    const app = makeApp({ scenario: { user: { stdout: 'ok', code: 0 } } })
    const r = app.run(args)
    expect(r.stdout).toBe('ok')
    expect(existsSync(join(app.root, 'pz-slots'))).toBe(false)
    expect(Object.keys(app.logs().at(-1)).sort()).toEqual(['cmd', 'exit', 'ms', 'reason', 'route', 'ts'])
  })

  posixTest('停用开关和 EXPLAIN：不碰槽位目录', () => {
    const app = makeApp()
    app.run(['api', 'user'], { env: { GH_APP_ROUTER_EXPLAIN: '1' } })
    writeFileSync(join(app.appDir, 'DISABLED'), '')
    app.run(['api', 'user'])
    expect(existsSync(join(app.root, 'pz-slots'))).toBe(false)
  })

  posixTest.each([
    ['PraiseZhu 只读（包装器抓住输出）', ['api', 'user'], { user: { sleepMs: 300, stdout: 'x'.repeat(200_000), code: 0 } }],
    ['App 路径', READ_ARGS, { app: { sleepMs: 300, stdout: 'x'.repeat(200_000), code: 0 } }],
  ])('下游提前关了管道（gh … | head）：%s 返回 141，不抛未处理的 EPIPE', (_label, args, scenario) => {
    const app = makeApp({ scenario })
    const errFile = join(app.root, 'stderr.txt')
    const q = (v) => `'${v.replaceAll("'", "'\\''")}'`
    const command = `set -o pipefail; /bin/sh ${q(join(app.appDir, 'bin', 'gh'))} ${args.map(q).join(' ')} 2>${q(errFile)} | head -c 1 >/dev/null`
    const r = spawnSync('/bin/bash', ['-c', command], { env: app.baseEnv({ PATH: `${app.baseEnv().PATH}:/usr/bin:/bin` }) }) // bash 管道里要有 head
    expect(r.status).toBe(141) // 与 gh 自己挨 SIGPIPE 时一致
    const text = readFileSync(errFile, 'utf8')
    expect(text).not.toContain('EPIPE')
    expect(text).not.toContain('Unhandled')
    expect(app.logs().at(-1).exit).toBe(141)
  })

  posixTest('gh 已输出限流错误、仍在运行时调用方发 SIGTERM：不重试，退出码 143', async () => {
    const app = makeApp({
      userGate: { retryBaseMs: 300, retryJitterMs: 0, retryMaxWaitMs: 2000 },
      scenario: { user: { stderr: RATE_LIMIT_ERR, code: 1, sleepAfterMs: 3000 } },
    })
    const child = spawn('/bin/sh', [join(app.appDir, 'bin', 'gh'), 'api', 'user'], { env: app.baseEnv() })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 500)) // gh 已写出限流文字、在睡眠里
    child.kill('SIGTERM')
    const result = await closed
    expect(result.code === 143 || result.signal === 'SIGTERM').toBe(true)
    await new Promise((r) => setTimeout(r, 1200)) // 退避 300ms 够它发第二次，如果有 bug
    expect(app.calls()).toHaveLength(1)
    expect(app.logs().at(-1)).toMatchObject({ retried: false })
  }, 20000)

  posixTest('写给调用方时磁盘满等非 EPIPE 错误：不吞，gh 成功也不能报 0', async () => {
    const app = makeApp({ scenario: { user: { stdout: 'ok', code: 0 } } })
    const stdout = { on() {}, write(_buf, cb) { cb(Object.assign(new Error('no space'), { code: 'ENOSPC' })) } }
    const errChunks = []
    const stderr = { on() {}, write(buf, cb) { errChunks.push(String(buf)); cb?.(null) } }
    const code = await runRouter({ argv: ['api', 'user'], appDir: app.appDir, env: app.baseEnv(), stdout, stderr, stdoutIsTTY: false })
    expect(code).toBe(1)
    expect(app.logs().at(-1).exit).toBe(1)
    expect(toWrittenExit(null, 0)).toBe(0)
    expect(toWrittenExit('epipe', 0)).toBe(141)
    expect(toWrittenExit('failed', 3)).toBe(3)
    const closedOut = { on() {}, write(_buf, cb) { cb(Object.assign(new Error('closed'), { code: 'EPIPE' })) } }
    expect(await writeBuffered(closedOut, stderr, { stdout: Buffer.from('x'), stderr: Buffer.alloc(0) })).toBe('epipe')
  })

  posixTest('日志不含 argv、令牌、请求和响应内容', () => {
    const app = makeApp({
      userGate: FAST,
      scenario: { user: { sequence: [{ stderr: `${RATE_LIMIT_ERR}secret-response-marker`, code: 1 }, { stdout: 'secret-ok-marker', code: 0 }] } },
    })
    app.run(['api', 'graphql', '-f', 'query={viewer{login}}', '-f', 'note=secret-arg-marker'], { env: { GH_TOKEN: 'FAKEKEY-caller' } })
    const dir = join(app.stateDir, 'logs')
    const text = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('')
    for (const marker of ['secret-arg-marker', 'secret-response-marker', 'secret-ok-marker', 'FAKEKEY', 'viewer{login}']) {
      expect(text).not.toContain(marker)
    }
  })

  posixTest('退避等待期间收到 SIGTERM：直接退出，不再发起第二次请求', async () => {
    const app = makeApp({
      userGate: { retryBaseMs: 4000, retryJitterMs: 0, retryMaxWaitMs: 8000 },
      scenario: { user: { sequence: [{ stderr: RATE_LIMIT_ERR, code: 1 }, { stdout: 'ok', code: 0 }] } },
    })
    const child = spawn('/bin/sh', [join(app.appDir, 'bin', 'gh'), 'api', 'user'], { env: app.baseEnv() })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 400)) // 让它进入退避
    child.kill('SIGTERM')
    const result = await closed
    expect(result.code === 143 || result.signal === 'SIGTERM').toBe(true)
    expect(app.calls()).toHaveLength(1)
    expect(readdirSync(join(app.root, 'pz-slots')).filter((n) => n.startsWith('slot-'))).toEqual([]) // 退避时槽已释放
  }, 20000)
})

describe('userGate 配置', () => {
  posixTest('省略 → 默认值；部分给出 → 其余用默认；旧配置照常有效', () => {
    const app = makeApp()
    expect(loadConfig(app.appDir).config.userGate).toEqual(GATE_DEFAULTS)
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, userGate: { maxConcurrent: 2, slotWaitMs: 0 } }), { mode: 0o600 })
    expect(loadConfig(app.appDir).config.userGate).toEqual({ ...GATE_DEFAULTS, maxConcurrent: 2, slotWaitMs: 0 })
  })

  posixTest.each([
    ['maxConcurrent 为 0', { maxConcurrent: 0 }],
    ['maxConcurrent 超过 32', { maxConcurrent: 33 }],
    ['小数', { maxConcurrent: 1.5 }],
    ['字符串', { slotWaitMs: '100' }],
    ['负数', { retryBaseMs: -1 }],
    ['毫秒值过大', { retryMaxWaitMs: 3_600_000 }],
    ['未知键', { extra: 1 }],
    ['null', null],
    ['数组', []],
  ])('配置校验：%s → config_invalid', (_label, userGate) => {
    const app = makeApp()
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, userGate }), { mode: 0o600 })
    expect(loadConfig(app.appDir).reason).toBe('config_invalid')
  })
})

describe('信号与入口', () => {
  posixTest('SIGTERM 转发给 gh 子进程，包装器退出码 143', async () => {
    const app = makeApp({ scenario: { app: { sleepMs: 5000, code: 0 } } })
    const child = spawn('/bin/sh', [join(app.appDir, 'bin', 'gh'), ...READ_ARGS], { env: app.baseEnv() })
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
    for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
    expect(app.calls()).toHaveLength(1)
    child.kill('SIGTERM')
    const result = await closed
    expect(result.code).toBe(143)
    expect(readFileSync(join(app.root, 'signals.txt'), 'utf8')).toContain('SIGTERM')
  }, 20000)

  posixTest('bin/gh 在 git 里是可执行（100755）', () => {
    const out = execFileSync('git', ['ls-files', '-s', '--', 'bin/gh'], { cwd: ROUTER_DIR, encoding: 'utf8' })
    expect(out.startsWith('100755')).toBe(true)
  })
})

// routes.writes：白名单内的写改用 App 写令牌。写令牌按类别各一张，只含这一类要的 write（issues 类是 issues + pull_requests）；写失败不回落 PraiseZhu。
describe('routes.writes：App 写（端到端，经 sh 入口）', () => {
  const ISSUE_COMMENT = ['issue', 'comment', '5', '-R', REPO, '--body', 'hello-comment-body']
  const WRITE_OK = { stdout: 'app-write-out', stderr: 'app-write-err', code: 0 }
  const writeApp = (extra = {}) => makeApp({ routes: { writes: true }, writeTokens: WRITE_CATEGORIES, scenario: { app: WRITE_OK }, ...extra })
  const logText = (app) => {
    const dir = join(app.stateDir, 'logs')
    return readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('')
  }
  const tokenCaches = (app) => readdirSync(app.stateDir).filter((n) => /^token.*\.json$/.test(n)).sort()

  // [标题, argv, 类别]
  const WRITES = [
    ['workflow run review-pr.yml', ['workflow', 'run', 'review-pr.yml', '-R', REPO], 'actions'],
    ['run rerun', ['run', 'rerun', '9', '-R', REPO], 'actions'],
    ['api POST actions/runs/<id>/approve', ['api', '--method', 'POST', `repos/${REPO}/actions/runs/9/approve`], 'actions'],
    ['variable set 白名单变量', ['variable', 'set', 'MIVO_REVIEW_KEY_STATUS', '-R', REPO, '-b', 'x'], 'actions_variables'],
    ['issue comment', ISSUE_COMMENT, 'issues'],
    ['label edit 受管标签', ['label', 'edit', 'review:merge-ready', '-R', REPO, '--color', 'ededed'], 'issues'],
    ['label create 受管前缀标签', ['label', 'create', 'status:ci-running', '-R', REPO, '--color', 'ededed'], 'issues'],
    ['api DELETE 受管标签（%3A 编码）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/touches%3Adocs-only`], 'issues'],
    ['api DELETE 旧门禁标签（只许删）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/need-whitelist%3Aproduct`], 'issues'],
    ['pr comment', ['pr', 'comment', '5', '-R', REPO, '-b', 'x'], 'pull_requests'],
    ['api POST pulls/<N>/reviews（COMMENT）', ['api', '--method', 'POST', `repos/${REPO}/pulls/5/reviews`, '-f', 'event=COMMENT'], 'pull_requests'],
  ]

  posixTest('SC1 默认（没配 routes.writes 或显式 false）：白名单内的写照旧走 PraiseZhu，不碰写令牌', () => {
    for (const routes of [undefined, {}, { writes: false }]) {
      const app = makeApp({ routes, writeTokens: WRITE_CATEGORIES, scenario: { app: WRITE_OK } })
      const r = app.run(ISSUE_COMMENT, { env: { GH_TOKEN: 'FAKEKEY-caller' } })
      expect(app.calls()).toEqual([expect.objectContaining({ ghToken: null, githubToken: null })])
      expect(r.stdout).toBe('user-out')
      expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason: 'write_command', cmd: 'issue comment' })
      expect(app.logs().at(-1)).not.toHaveProperty('category')
    }
  })

  posixTest.each(WRITES)('SC2/SC4 开着：%s → 只用对应类别的写令牌；输出与退出码原样', (_title, args, category) => {
    const app = writeApp()
    const readCacheBefore = readFileSync(join(app.stateDir, 'token.json'), 'utf8')
    const r = app.run(args, { env: { GH_TOKEN: 'FAKEKEY-caller', GITHUB_TOKEN: 'FAKEKEY-caller2' } })
    const calls = app.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0].ghToken).toBe(writeTokenFor(category))
    expect(calls[0].ghToken).not.toBe(APP_TOKEN)
    expect(calls[0].githubToken).toBeNull()
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 0, stdout: 'app-write-out', stderr: 'app-write-err' })
    expect(app.logs().at(-1)).toMatchObject({ route: 'app-write', category, exit: 0 })
    expect(readFileSync(join(app.stateDir, 'token.json'), 'utf8')).toBe(readCacheBefore) // 读令牌缓存没被动
  })

  posixTest('读请求仍用读令牌，写开关不改读路径', () => {
    const app = writeApp()
    app.run(READ_ARGS)
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN])
    expect(app.logs().at(-1)).toMatchObject({ route: 'app', reason: 'rest_get' })
  })

  posixTest('读 App 失败照旧回落（写开关不影响读的回落）', () => {
    const app = writeApp({ scenario: { app: { stderr: 'gh: Not Found (HTTP 404)', code: 1 }, user: { stdout: 'user-out', code: 0 } } })
    const r = app.run(READ_ARGS)
    expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    expect(r.stdout).toBe('user-out')
  })

  posixTest.each([
    ['pr merge', ['pr', 'merge', '5', '-R', REPO, '--squash']],
    ['pr review --approve', ['pr', 'review', '5', '-R', REPO, '--approve']],
    ['APPROVE 评审（api）', ['api', '--method', 'POST', `repos/${REPO}/pulls/5/reviews`, '-f', 'event=APPROVE']],
    ['workflow disable', ['workflow', 'disable', 'review-pr.yml', '-R', REPO]],
    ['其它变量名', ['variable', 'set', 'MIVO_REVIEW_SKILL_SHA', '-R', REPO, '-b', 'x']],
    ['非 review-pr.yml 的 workflow', ['workflow', 'run', 'ci.yml', '-R', REPO]],
    ['release create', ['release', 'create', 'v1', '-R', REPO]],
    ['repo delete', ['repo', 'delete', REPO, '--yes']],
    ['secret set', ['secret', 'set', 'X', '-R', REPO, '--body', 'v']],
    ['resolveReviewThread', ['api', 'graphql', '-f', 'query=mutation{resolveReviewThread(input:{threadId:"x"}){thread{id}}}']],
    ['非白名单仓', ['issue', 'comment', '5', '-R', 'xindong/mivo-canvas', '--body', 'x']],
    ['旧标签 review-pr 不再受管（label edit）', ['label', 'edit', 'review-pr', '-R', REPO, '--color', 'ededed']],
    ['旧标签 review-pr-signoff 不再受管（DELETE）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/review-pr-signoff`]],
    ['旧门禁标签不许建（label create）', ['label', 'create', 'need-whitelist', '-R', REPO]],
    ['旧门禁标签不许改（label edit）', ['label', 'edit', 'need-whitelist:product', '-R', REPO, '--color', 'ededed']],
    ['旧门禁标签不许加（POST labels -f）', ['api', '--method', 'POST', `repos/${REPO}/issues/5/labels`, '-f', 'labels[]=awaiting-maintainer-discussion']],
    ['受管前缀大小写不对（DELETE）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/Status%3Aci-running`]],
    ['清空全部标签（DELETE 不带名字）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels`]],
    ['受管标签名里带 %2F（DELETE）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/status%3Aa%2Fb`]],
  ])('SC3 开着也永远走 PraiseZhu：%s', (_title, args) => {
    const app = writeApp({ scenario: { app: WRITE_OK, user: { stdout: 'user-out', code: 0 } } })
    const r = app.run(args)
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
    expect(r.stdout).toBe('user-out')
    expect(app.logs().at(-1)).toMatchObject({ route: 'user' })
  })

  describe('SC5 WRITES_DISABLED', () => {
    // 私钥 644 且没有写令牌缓存：只要路由去取写令牌就会失败（退出码 1、无 gh 调用），所以走到 PraiseZhu 就证明没有读私钥换写令牌。
    const brokenKeyApp = () => makeApp({ keyMode: 0o644, routes: { writes: true }, scenario: { user: { stdout: 'user-out', code: 0 } } })

    posixTest('对照：没有 WRITES_DISABLED 时，拿不到写令牌 → 退出码 1，没有任何 gh 调用', () => {
      const app = brokenKeyApp()
      const r = app.run(ISSUE_COMMENT)
      expect(r.code).toBe(1)
      expect(app.calls()).toHaveLength(0)
    })

    posixTest.each([
      ['本目录', (app) => join(app.appDir, 'WRITES_DISABLED')],
      ['上一级目录', (app) => join(app.root, 'WRITES_DISABLED')],
    ])('%s 存在 → 白名单内的写也走 PraiseZhu，不读私钥换写令牌', (_label, where) => {
      const app = brokenKeyApp()
      writeFileSync(where(app), '')
      expect(writesDisabled(app.appDir)).toBe(true)
      const r = app.run(ISSUE_COMMENT, { env: { GH_TOKEN: 'FAKEKEY-caller' } })
      expect(app.calls()).toEqual([expect.objectContaining({ ghToken: null })])
      expect({ code: r.code, stdout: r.stdout }).toEqual({ code: 0, stdout: 'user-out' })
      expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason: 'write_command' })
    })

    posixTest.each([
      ['label create 受管标签', ['label', 'create', 'review:merge-ready', '-R', REPO], 'write_command'],
      ['api DELETE 受管标签（%3A 编码）', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/status%3Aci-running`], 'write_method'],
      ['api DELETE 旧门禁标签', ['api', '--method', 'DELETE', `repos/${REPO}/issues/5/labels/need-whitelist%3Acold`], 'write_method'],
    ])('受管标签的写同样受 WRITES_DISABLED 管：%s → 存在时走 PraiseZhu，删掉后恢复 App 写', (_label, args, reason) => {
      const app = brokenKeyApp()
      const file = join(app.appDir, 'WRITES_DISABLED')
      writeFileSync(file, '')
      const r = app.run(args, { env: { GH_TOKEN: 'FAKEKEY-caller' } })
      expect(app.calls()).toEqual([expect.objectContaining({ ghToken: null })])
      expect({ code: r.code, stdout: r.stdout }).toEqual({ code: 0, stdout: 'user-out' })
      expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason })
      rmSync(file)
      // 私钥权限不对：恢复后分类回到 app-write，去取写令牌失败 → 退出码 1、没有新的 gh 调用（与上面的「对照」同一判据）
      expect(app.run(args).code).toBe(1)
      expect(app.calls()).toHaveLength(1)
    })

    posixTest('只停写，不停读：读请求仍用读令牌', () => {
      const app = writeApp()
      writeFileSync(join(app.appDir, 'WRITES_DISABLED'), '')
      app.run(READ_ARGS)
      app.run(ISSUE_COMMENT)
      expect(app.calls().map((c) => c.ghToken)).toEqual([APP_TOKEN, null])
    })

    posixTest('删掉文件后立即恢复', () => {
      const app = writeApp()
      const file = join(app.appDir, 'WRITES_DISABLED')
      writeFileSync(file, '')
      app.run(ISSUE_COMMENT)
      rmSync(file)
      expect(writesDisabled(app.appDir)).toBe(false)
      app.run(ISSUE_COMMENT)
      expect(app.calls().map((c) => c.ghToken)).toEqual([null, writeTokenFor('issues')])
    })

    posixTest('DISABLED 优先：整个 App 直通 PraiseZhu', () => {
      const app = writeApp()
      writeFileSync(join(app.appDir, 'DISABLED'), '')
      app.run(ISSUE_COMMENT)
      expect(app.calls().map((c) => c.ghToken)).toEqual([null])
      expect(app.logs().at(-1).reason).toBe('disabled')
    })

    posixTest('GH_APP_ROUTER_EXPLAIN 同样反映：WRITES_DISABLED 存在时是 user', () => {
      const app = writeApp()
      writeFileSync(join(app.root, 'WRITES_DISABLED'), '')
      expect(JSON.parse(app.run(ISSUE_COMMENT, { env: { GH_APP_ROUTER_EXPLAIN: '1' } }).stderr)).toEqual({ route: 'user', reason: 'write_command', cmd: 'issue comment', app: 'praisebuild' })
    })
  })

  describe('SC6 写失败不回落', () => {
    const userSide = { stdout: 'user-out', code: 0 }
    // [标题, App 那次的输出, 日志 reason]
    const FAILURES = [
      ['5xx', { stderr: 'gh: Bad Gateway (HTTP 502)', code: 1 }, 'issue_comment'],
      ['超时', { stderr: 'gh: Post "https://api.github.com/repos/x/y/issues/5/comments": context deadline exceeded (Client.Timeout exceeded while awaiting headers)', code: 1 }, 'issue_comment'],
      ['422', { stdout: '{"message":"Validation Failed"}', stderr: 'gh: Validation Failed (HTTP 422)', code: 1 }, 'issue_comment'],
      ['404（读会回落，写不回落）', { stderr: 'gh: Not Found (HTTP 404)', code: 1 }, 'issue_comment'],
      ['403 权限不足', { stderr: 'gh: Resource not accessible by integration (HTTP 403)', code: 1 }, 'app_write_denied:issues'],
      ['403 限流', { stderr: 'gh: API rate limit exceeded (HTTP 403)', code: 1 }, 'app_write_rate_limited:issues'],
      ['401', { stderr: 'gh: Bad credentials (HTTP 401)', code: 1 }, 'app_write_unauthorized:issues'],
      ['gh 自己的认证失败退出码 4', { stderr: 'gh: not logged in', code: 4 }, 'app_write_unauthorized:issues'],
    ]

    posixTest.each(FAILURES)('%s：只发一次 App 请求，输出与退出码原样返回，不调用 PraiseZhu', (_label, side, reason) => {
      const app = writeApp({ scenario: { app: side, user: userSide } })
      const r = app.run(ISSUE_COMMENT)
      expect(app.calls().map((c) => c.ghToken)).toEqual([writeTokenFor('issues')])
      expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: side.code, stdout: side.stdout ?? '', stderr: side.stderr })
      expect(r.stdout).not.toContain('user-out')
      expect(app.logs().at(-1)).toMatchObject({ route: 'app-write', category: 'issues', reason, exit: side.code })
      const text = logText(app)
      for (const secret of [writeTokenFor('issues'), APP_TOKEN, 'hello-comment-body', 'BEGIN']) expect(text).not.toContain(secret)
      expect(r.stderr).not.toContain(writeTokenFor('issues'))
    })

    posixTest('401 只删这一类的写令牌缓存，读令牌和其它类别的缓存还在', () => {
      const app = writeApp({ scenario: { app: { stderr: 'gh: Bad credentials (HTTP 401)', code: 1 } } })
      expect(tokenCaches(app)).toEqual(['token-write-actions.json', 'token-write-actions_variables.json', 'token-write-issues.json', 'token-write-pull_requests.json', 'token.json'])
      app.run(ISSUE_COMMENT)
      expect(tokenCaches(app)).toEqual(['token-write-actions.json', 'token-write-actions_variables.json', 'token-write-pull_requests.json', 'token.json'])
    })

    posixTest('403 / 5xx 不删任何令牌缓存', () => {
      for (const stderr of ['gh: Resource not accessible by integration (HTTP 403)', 'gh: Bad Gateway (HTTP 502)']) {
        const app = writeApp({ scenario: { app: { stderr, code: 1 } } })
        app.run(ISSUE_COMMENT)
        expect(tokenCaches(app)).toHaveLength(5)
      }
    })

    posixTest('调用方已取消（SIGTERM）：App 写那次的结果原样返回，退出码 143，不再发第二次请求', async () => {
      const app = writeApp({ scenario: { app: { sleepMs: 5000, code: 0 }, user: userSide } })
      const child = spawn('/bin/sh', [join(app.appDir, 'bin', 'gh'), ...ISSUE_COMMENT], { env: app.baseEnv() })
      const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
      for (let i = 0; i < 100 && app.calls().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50))
      child.kill('SIGTERM')
      const result = await closed
      expect(result.code === 143 || result.signal === 'SIGTERM').toBe(true)
      expect(app.calls().map((c) => c.ghToken)).toEqual([writeTokenFor('issues')])
    }, 20000)
  })

  describe('拿不到写令牌也不回落', () => {
    posixTest('私钥权限不对：一行不含令牌的中文错误，退出码 1，没有任何 gh 调用，日志 reason 带类别和原因', () => {
      const app = writeApp({ keyMode: 0o644, scenario: { app: WRITE_OK, user: { stdout: 'user-out', code: 0 } } })
      const r = app.run(ISSUE_COMMENT, { env: { GH_TOKEN: 'FAKEKEY-caller' } })
      expect(r.code).toBe(1)
      expect(r.stdout).toBe('')
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
      expect(r.stderr).toContain('写令牌')
      expect(r.stderr).toContain('issues')
      expect(r.stderr).toContain('key_permissions')
      expect(r.stderr).toContain('没有改用 PraiseZhu')
      for (const secret of [writeTokenFor('issues'), APP_TOKEN, 'FAKEKEY', 'hello-comment-body', 'BEGIN']) expect(r.stderr).not.toContain(secret)
      expect(app.calls()).toHaveLength(0)
      expect(app.logs().at(-1)).toMatchObject({ route: 'app-write', category: 'issues', reason: 'app_write_token_unavailable:issues:key_permissions', exit: 1 })
    })

    // 在进程内注入 acquire：换令牌失败、锁超时这类原因不用真去碰网络。
    const inProcess = async (acquire, argv = ISSUE_COMMENT, appOptions = {}) => {
      const app = writeApp(appOptions)
      const out = []
      const err = []
      const sink = (chunks) => ({ on() {}, write(buf, cb) { chunks.push(String(buf)); cb?.(null) } })
      const code = await runRouter({ argv, appDir: app.appDir, env: app.baseEnv(), stdout: sink(out), stderr: sink(err), stdoutIsTTY: false, acquire })
      return { app, code, stdout: out.join(''), stderr: err.join('') }
    }

    posixTest.each([
      ['换令牌失败', 'mint_failed:mint_http_422'],
      ['锁超时', 'lock_timeout'],
      ['类别没开', 'write_category_disabled'],
    ])('%s → 退出码 1、不调 gh、日志 reason = app_write_token_unavailable:<类别>:<原因>', async (_label, reason) => {
      const { app, code, stderr } = await inProcess(() => ({ ok: false, reason }))
      expect(code).toBe(1)
      expect(app.calls()).toHaveLength(0)
      expect(stderr).toContain(reason)
      expect(app.logs().at(-1)).toMatchObject({ route: 'app-write', category: 'issues', reason: `app_write_token_unavailable:issues:${reason}`, exit: 1 })
    })

    posixTest('写调用 acquire 时带类别，读调用不带', async () => {
      const calls = []
      const acquire = (args) => { calls.push(args); return { ok: true, token: 'FAKEKEY-stub' } }
      const writeRun = await inProcess(acquire)
      await inProcess(acquire, READ_ARGS)
      expect(writeRun.code).toBe(0)
      expect(calls.map((c) => c.category)).toEqual(['issues', undefined])
      expect(calls[0].config.tokenPermissions).toEqual(DEFAULT_TOKEN_PERMISSIONS) // 读权限配置原样，写权限由类别决定
    })
  })

  describe('writePermissions 与 GH_APP_ROUTER_EXPLAIN', () => {
    posixTest('writePermissions 没开这一类 → 判 user（write_category_disabled），开了的类别照常', () => {
      const app = writeApp({ writePermissions: { actions: 'write' } })
      const explain = (args) => JSON.parse(app.run(args, { env: { GH_APP_ROUTER_EXPLAIN: '1' } }).stderr)
      expect(explain(ISSUE_COMMENT)).toEqual({ route: 'user', reason: 'write_category_disabled', cmd: 'issue comment', app: 'praisebuild' })
      expect(explain(['workflow', 'run', 'review-pr.yml', '-R', REPO])).toEqual({ route: 'app-write', reason: 'workflow_run', cmd: 'workflow run', category: 'actions', app: 'praisebuild' })
      const r = app.run(ISSUE_COMMENT)
      expect(r.stdout).toBe('user-out')
      expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason: 'write_category_disabled' })
      app.run(['workflow', 'run', 'review-pr.yml', '-R', REPO])
      expect(app.calls().map((c) => c.ghToken)).toEqual([null, writeTokenFor('actions')])
    })

    posixTest('EXPLAIN：开着带 category；关着与原来的输出完全一致（没有 category 字段）', () => {
      const explain = (app, args) => JSON.parse(app.run(args, { env: { GH_APP_ROUTER_EXPLAIN: '1' } }).stderr)
      const on = writeApp()
      expect(explain(on, ISSUE_COMMENT)).toEqual({ route: 'app-write', reason: 'issue_comment', cmd: 'issue comment', category: 'issues', app: 'praisebuild' })
      expect(on.calls()).toHaveLength(0)
      const off = makeApp()
      expect(explain(off, ISSUE_COMMENT)).toEqual({ route: 'user', reason: 'write_command', cmd: 'issue comment', app: 'praisebuild' })
      expect(explain(on, ['pr', 'merge', '5', '-R', REPO])).toEqual({ route: 'user', reason: 'write_command', cmd: 'pr merge', app: 'praisebuild' })
    })
  })

  describe('--input - 带 JSON 的写（stdin 先读后原样转发）', () => {
    const REVIEWS = ['api', '--method', 'POST', `repos/${REPO}/pulls/5/reviews`, '--input', '-']
    const asBuffer = (body) => Buffer.from(JSON.stringify(body))
    const stdinOf = (call) => Buffer.from(call.stdinB64, 'base64')

    posixTest('REQUEST_CHANGES：走 pull_requests 写令牌，stdin 逐字节转发给 gh（含中文、emoji）', () => {
      const body = asBuffer({ event: 'REQUEST_CHANGES', body: '需要修改 🚧\r\n第二行' })
      const app = writeApp({ scenario: { app: { ...WRITE_OK, readStdin: true } } })
      const r = app.run(REVIEWS, { input: body })
      const [call, ...rest] = app.calls()
      expect(rest).toHaveLength(0)
      expect(call.ghToken).toBe(writeTokenFor('pull_requests'))
      expect(stdinOf(call).equals(body)).toBe(true)
      expect(r.stdout).toBe('app-write-out')
    })

    posixTest('APPROVE：走 PraiseZhu，stdin 同样逐字节转发', () => {
      const body = asBuffer({ event: 'APPROVE', body: 'ok' })
      const app = writeApp({ scenario: { app: WRITE_OK, user: { readStdin: true, stdout: 'user-out', code: 0 } } })
      const r = app.run(REVIEWS, { input: body })
      const [call, ...rest] = app.calls()
      expect(rest).toHaveLength(0)
      expect(call.ghToken).toBeNull()
      expect(stdinOf(call).equals(body)).toBe(true)
      expect(r.stdout).toBe('user-out')
    })

    posixTest.each([
      ['dismissals', ['api', '--method', 'PUT', `repos/${REPO}/pulls/5/reviews/9/dismissals`, '--input', '-'], { message: '作废' }],
      ['issues/<N>/labels', ['api', '--method', 'POST', `repos/${REPO}/issues/5/labels`, '--input', '-'], ['review-pr']],
    ])('%s：命中白名单，用对应类别的写令牌，stdin 原样转发', (_label, args, payload) => {
      const body = asBuffer(payload)
      const app = writeApp({ scenario: { app: { ...WRITE_OK, readStdin: true } } })
      app.run(args, { input: body })
      const [call] = app.calls()
      expect(call.ghToken).toBe(writeTokenFor(Array.isArray(payload) ? 'issues' : 'pull_requests'))
      expect(stdinOf(call).equals(body)).toBe(true)
    })

    posixTest.each([
      ['不是 JSON', Buffer.from('event=COMMENT')],
      ['多余键', asBuffer({ event: 'COMMENT', extra: 1 })],
      ['重复 event 键（后者是 COMMENT）', Buffer.from('{"event":"APPROVE","event":"COMMENT"}')],
      ['空 stdin', Buffer.alloc(0)],
    ])('body 不合格：%s → 走 PraiseZhu，stdin 照样转发', (_label, body) => {
      const app = writeApp({ scenario: { app: WRITE_OK, user: { readStdin: true, stdout: 'user-out', code: 0 } } })
      app.run(REVIEWS, { input: body })
      const [call] = app.calls()
      expect(app.calls()).toHaveLength(1)
      expect(call.ghToken).toBeNull()
      expect(stdinOf(call).equals(body)).toBe(true)
    })

    posixTest('开关关着 / WRITES_DISABLED：不读 stdin，gh 自己直接收到（PraiseZhu）', () => {
      const body = asBuffer({ event: 'COMMENT' })
      const off = makeApp({ scenario: { user: { readStdin: true, stdout: 'user-out', code: 0 } } })
      off.run(REVIEWS, { input: body })
      expect(stdinOf(off.calls()[0]).equals(body)).toBe(true)
      expect(off.calls()[0].ghToken).toBeNull()

      const disabled = writeApp({ scenario: { app: WRITE_OK, user: { readStdin: true, stdout: 'user-out', code: 0 } } })
      writeFileSync(join(disabled.appDir, 'WRITES_DISABLED'), '')
      disabled.run(REVIEWS, { input: body })
      expect(disabled.calls().map((c) => c.ghToken)).toEqual([null])
      expect(stdinOf(disabled.calls()[0]).equals(body)).toBe(true)
    })
  })

  posixTest('日志：写条目字段固定（含 category），权限 600，不含令牌 / 私钥 / 请求内容', () => {
    const app = writeApp()
    app.run(ISSUE_COMMENT)
    const [entry] = app.logs()
    expect(Object.keys(entry).sort()).toEqual(['category', 'cmd', 'exit', 'ms', 'reason', 'route', 'ts'])
    const dir = join(app.stateDir, 'logs')
    const [file] = readdirSync(dir)
    expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600)
    const text = logText(app)
    for (const category of WRITE_CATEGORIES) expect(text).not.toContain(writeTokenFor(category))
    for (const secret of [APP_TOKEN, 'hello-comment-body', 'BEGIN', privateKeyPem.split('\n')[1]]) expect(text).not.toContain(secret)
  })
})

describe('writePermissions / routes.writes 配置', () => {
  const writeConfig = (app, patch) => {
    const cfg = JSON.parse(readFileSync(join(app.appDir, 'config.json'), 'utf8'))
    writeFileSync(join(app.appDir, 'config.json'), JSON.stringify({ ...cfg, ...patch }), { mode: 0o600 })
  }
  const ALL_WRITE = Object.fromEntries(WRITE_CATEGORIES.map((c) => [c, 'write']))

  posixTest('省略 → 四类都是 write；writePermissions 不改 tokenPermissions', () => {
    const app = makeApp()
    const loaded = loadConfig(app.appDir)
    expect(loaded.ok).toBe(true)
    expect(loaded.config.writePermissions).toEqual(ALL_WRITE)
    expect(loaded.config.tokenPermissions).toEqual(DEFAULT_TOKEN_PERMISSIONS)
    expect(loaded.config.routes.writes).toBe(false)
  })

  posixTest.each([
    ['单项', { issues: 'write' }],
    ['两项', { actions: 'write', pull_requests: 'write' }],
    ['全部四项', ALL_WRITE],
  ])('接受 writePermissions：%s', (_label, writePermissions) => {
    const app = makeApp({ writePermissions })
    const loaded = loadConfig(app.appDir)
    expect(loaded.ok).toBe(true)
    expect(loaded.config.writePermissions).toEqual(writePermissions)
    expect(loaded.config.tokenPermissions).toEqual(DEFAULT_TOKEN_PERMISSIONS)
  })

  posixTest.each([
    ['空对象', {}],
    ['值是 read', { issues: 'read' }],
    ['值是 admin', { issues: 'admin' }],
    ['值是 true', { issues: true }],
    ['值是 null', { issues: null }],
    ['不在四类里的权限名', { contents: 'write' }],
    ['不在四类里（管理类）', { administration: 'write' }],
    ['键大小写不对', { Issues: 'write' }],
    ['合法键与非法键并存', { issues: 'write', secrets: 'write' }],
    ['原型键', JSON.parse('{"__proto__": "write"}')],
    ['数组', ['issues']],
    ['字符串', 'write'],
    ['null', null],
    ['true', true],
  ])('writePermissions 无效：%s → config_invalid', (_label, writePermissions) => {
    const app = makeApp()
    writeConfig(app, { writePermissions })
    expect(loadConfig(app.appDir)).toEqual({ ok: false, reason: 'config_invalid' })
  })

  posixTest.each([
    ['字符串 true', 'true'],
    ['数字 1', 1],
    ['null', null],
    ['对象', {}],
  ])('routes.writes 必须是布尔值：%s → config_invalid', (_label, value) => {
    const app = makeApp()
    writeConfig(app, { routes: { writes: value } })
    expect(loadConfig(app.appDir)).toEqual({ ok: false, reason: 'config_invalid' })
  })

  posixTest('tokenPermissions 仍只许 read：四个写类别写成 write 也不行，write 只能出现在 writePermissions', () => {
    const app = makeApp()
    for (const category of WRITE_CATEGORIES) {
      writeConfig(app, { tokenPermissions: { ...DEFAULT_TOKEN_PERMISSIONS, [category]: 'write' } })
      expect(loadConfig(app.appDir).reason).toBe('config_invalid')
    }
    writeConfig(app, { tokenPermissions: { ...DEFAULT_TOKEN_PERMISSIONS } })
    expect(loadConfig(app.appDir).ok).toBe(true)
  })

  posixTest('writePermissions 无效 → 整个目录直通 PraiseZhu（包括读），日志写明原因', () => {
    const app = makeApp({ writePermissions: { contents: 'write' }, routes: { writes: true } })
    const PATH = `${join(app.root, 'fake')}:${app.baseEnv().PATH}`
    app.run(READ_ARGS, { env: { PATH } })
    expect(app.calls().map((c) => c.ghToken)).toEqual([null])
    expect(app.logs().at(-1)).toMatchObject({ route: 'user', reason: 'config_invalid' })
  })
})
