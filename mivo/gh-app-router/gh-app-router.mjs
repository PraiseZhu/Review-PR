// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/gh-app-router.mjs
// gh 分流包装器：把「纯读、不依赖身份、目标仓在白名单」的 gh 请求改用 GitHub App 安装令牌，
// 其余（写、依赖身份、看不懂的）一律用 PraiseZhu 本机 gh 登录；App 读失败自动回落 PraiseZhu 重试一次。
// 目的：前置审查、巡检、issue 评估的读请求不再消耗 PraiseZhu 的 GitHub 额度。
// 写请求默认也全走 PraiseZhu；config.routes.writes 打开后，classify.mjs 白名单内的写改用 App 写令牌（按类别申请，见 app-token.mjs 的 WRITE_CATEGORY_PERMISSIONS），
// 写失败原样返回、绝不回落 PraiseZhu；WRITES_DISABLED 文件可以不改配置一秒关掉这条路。
//
// 入口是 bin/gh（sh），配置读同级 ../config.json。本目录会被整份拷到 Mini 部署，只能 import node 内置模块。
// 整个文件不对 process.env 赋值：App 令牌只通过子进程的 env 传给 gh（见 appEnv）。

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_WRITE, classify, isGateExempt, isReadOnly, needsStdin, ROUTE_SWITCHES, USER } from './classify.mjs'
import { acquireToken, DEFAULT_TOKEN_PERMISSIONS, invalidateToken, WRITE_CATEGORIES } from './app-token.mjs'
import { createSlotGate, GATE_DEFAULTS, GATE_LIMITS, isRateLimited, retryDelayMs } from './user-gate.mjs'

const TOKEN_ENV_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']
const CONFIG_KEYS = ['schemaVersion', 'app', 'appId', 'installationId', 'keyPath', 'realGh', 'repos', 'tokenPermissions', 'writePermissions', 'routes', 'userGate']
const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

// env
// PraiseZhu 路径：剥掉调用方带进来的令牌，让 gh 回到本机登录。返回新对象，不改入参。
export function userEnv(env) {
  const next = { ...env }
  for (const key of TOKEN_ENV_KEYS) delete next[key]
  return next
}

// App 路径：令牌只放进这份给 gh 子进程的环境，不写进调用方（也不写进 process.env）。
export function appEnv(env, token) {
  return { ...userEnv(env), GH_TOKEN: token, GH_PROMPT_DISABLED: '1' }
}

// config
const isPositiveSafeInt = (n) => Number.isSafeInteger(n) && n > 0
const isAbsolute = (p) => typeof p === 'string' && p.startsWith('/')

function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

// 真实 gh 不能指回包装器自己（本目录，或另一个 App 目录里的 bin/gh）。
function isWrapperPath(candidate, appDir) {
  let real
  try { real = realpathSync(candidate) } catch { return true }
  let realApp
  try { realApp = realpathSync(appDir) } catch { realApp = appDir }
  if (isInside(real, realApp)) return true
  return existsSync(join(dirname(dirname(real)), 'gh-app-router.mjs'))
}

export function loadConfig(appDir, uid = process.getuid?.()) {
  const file = join(appDir, 'config.json')
  let st
  try { st = lstatSync(file) } catch { return { ok: false, reason: 'config_missing' } }
  if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    return { ok: false, reason: 'config_invalid' }
  }
  let raw
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { return { ok: false, reason: 'config_invalid' } }
  const invalid = { ok: false, reason: 'config_invalid' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid
  if (Object.keys(raw).some((k) => !CONFIG_KEYS.includes(k))) return invalid
  if (raw.schemaVersion !== 1) return invalid
  if (typeof raw.app !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(raw.app)) return invalid
  if (!isPositiveSafeInt(raw.appId) || !isPositiveSafeInt(raw.installationId)) return invalid
  if (!isAbsolute(raw.keyPath) || !isAbsolute(raw.realGh)) return invalid
  if (!Array.isArray(raw.repos) || raw.repos.length === 0) return invalid
  if (!raw.repos.every((r) => typeof r === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(r))) return invalid
  if (new Set(raw.repos).size !== raw.repos.length) return invalid
  let tokenPermissions = DEFAULT_TOKEN_PERMISSIONS
  if (raw.tokenPermissions !== undefined) {
    const perms = raw.tokenPermissions
    if (!perms || typeof perms !== 'object' || Array.isArray(perms) || Object.keys(perms).length === 0) return invalid
    for (const [key, value] of Object.entries(perms)) {
      if (!/^[a-z_]+$/.test(key) || value !== 'read') return invalid // 只读：分类出错也写不进去
    }
    tokenPermissions = perms
  }
  // writePermissions：routes.writes 打开后允许申请的写权限类别，键只许 WRITE_CATEGORIES、值只许 'write'；省略 = 四类全开（总开关是 routes.writes）。
  // 只读的 tokenPermissions 与它分开校验，两者互不放宽。
  let writePermissions = Object.fromEntries(WRITE_CATEGORIES.map((category) => [category, 'write']))
  if (raw.writePermissions !== undefined) {
    const given = raw.writePermissions
    if (!given || typeof given !== 'object' || Array.isArray(given) || Object.keys(given).length === 0) return invalid
    const next = {}
    for (const [key, value] of Object.entries(given)) {
      if (!WRITE_CATEGORIES.includes(key) || value !== 'write') return invalid
      next[key] = value
    }
    writePermissions = next
  }
  // routes：按目录打开的放行开关（含义见 classify.mjs 的 ROUTE_SWITCHES），只影响分类，不改 tokenPermissions；未知键或非布尔值让整份配置无效。
  const routes = Object.fromEntries(ROUTE_SWITCHES.map((key) => [key, false]))
  if (raw.routes !== undefined) {
    const given = raw.routes
    if (!given || typeof given !== 'object' || Array.isArray(given)) return invalid
    for (const [key, value] of Object.entries(given)) {
      if (!ROUTE_SWITCHES.includes(key) || typeof value !== 'boolean') return invalid
      routes[key] = value
    }
  }
  const userGate = { ...GATE_DEFAULTS }
  if (raw.userGate !== undefined) {
    const given = raw.userGate
    if (!given || typeof given !== 'object' || Array.isArray(given)) return invalid
    for (const [key, value] of Object.entries(given)) {
      const range = GATE_LIMITS[key]
      if (!range || !Number.isSafeInteger(value) || value < range[0] || value > range[1]) return invalid
      userGate[key] = value
    }
  }
  try { accessSync(raw.realGh, constants.X_OK) } catch { return invalid }
  if (isWrapperPath(raw.realGh, appDir)) return invalid
  return {
    ok: true,
    config: {
      app: raw.app, appId: raw.appId, installationId: raw.installationId, keyPath: raw.keyPath,
      realGh: raw.realGh, repos: raw.repos, tokenPermissions, writePermissions, routes, userGate,
    },
  }
}

// 写开关的一键回滚：本目录或上一级有 WRITES_DISABLED 就不走 App 写（读不受影响），也不会去读私钥换写令牌。
export function writesDisabled(appDir) {
  return existsSync(join(appDir, 'WRITES_DISABLED')) || existsSync(join(appDir, '..', 'WRITES_DISABLED'))
}

// 配置不可用时用：按 PATH 找第一个不是包装器的 gh。
export function findRealGh(env, appDir) {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, 'gh')
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile() && !isWrapperPath(candidate, appDir)) return candidate
    } catch { /* 下一个 */ }
  }
  return null
}

// fallback
// node / nodes 查询：App 看不到的节点返回 null + errors（gh 退出 1，stdout 是原始响应体，--include 时前面有状态行和头）。
// 只看能解析的响应体；解析不了（--paginate 多页拼接、--silent）就只靠 fallbackCause 里的错误文字。
function nodeQueryCause(stdoutText) {
  const blank = /^HTTP\/[\d.]+ \d{3}/.test(stdoutText) ? /\r?\n\r?\n/.exec(stdoutText) : null
  const bodyText = blank ? stdoutText.slice(blank.index + blank[0].length) : stdoutText
  let body
  try { body = JSON.parse(bodyText) } catch { return null }
  const errors = Array.isArray(body?.errors) ? body.errors : []
  if (errors.length === 0) return null
  const types = errors.map((e) => e?.type)
  if (types.includes('FORBIDDEN')) return 'app_denied'
  if (types.includes('NOT_FOUND')) return 'app_not_found'
  const data = body.data
  if (data && typeof data === 'object' && Object.values(data).some((v) => v === null || (Array.isArray(v) && v.includes(null)))) {
    return 'app_node_null'
  }
  return null
}

// App 那次失败且是「权限/不存在/令牌失效」类时返回原因，用 PraiseZhu 重试；5xx、422、超时等原样返回；node 查询另看响应体（见 nodeQueryCause）。
export function fallbackCause(result, decision) {
  if (result.code === 0 || result.spawnError) return null
  let text = result.stderr.toString('utf8')
  const stdoutText = result.stdout.toString('utf8')
  // api 的错误正文和 --include 状态行在 stdout；pr/issue/run 的 stdout 是业务内容，不看，免得正文碰巧含这些字。
  if (decision.cmd.startsWith('api')) text += `\n${stdoutText}`
  const statusLine = (code) => new RegExp(`^HTTP/[\\d.]+ ${code}\\b`, 'm').test(decision.cmd.startsWith('api') ? stdoutText : '')
  const httpParen = (code) => new RegExp(`\\(HTTP ${code}\\)`).test(text)
  const is = (code) => httpParen(code) || statusLine(code)

  if (is(401) || /Bad credentials/.test(text) || result.code === 4) return 'app_unauthorized'
  if ((is(403) || is(429)) && /rate limit/i.test(text)) return 'app_rate_limited'
  if (/Resource not accessible by integration/i.test(text) || is(403)) return 'app_denied'
  if (is(404) || /Could not resolve to a (?:Repository|node)\b/i.test(text)) return 'app_not_found'
  if (decision.reason === 'graphql_node') return nodeQueryCause(stdoutText)
  return null
}

// log
// 日志只用于诊断：不记 argv、端点、字段值、stdin、环境变量、令牌；写日志出错一律吞掉，不改变 gh 的行为。
function writeRouteLog(appDir, entry, now = new Date()) {
  try {
    const dir = join(appDir, 'state', 'logs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const pad = (n) => String(n).padStart(2, '0')
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    const file = join(dir, `route-${day}.jsonl`)
    const isNew = !existsSync(file)
    const fd = openSync(file, 'a', 0o600)
    try { writeSync(fd, `${JSON.stringify({ ts: now.toISOString(), ...entry })}\n`) } finally { closeSync(fd) }
    if (isNew) {
      for (const name of readdirSync(dir)) {
        if (!/^route-.*\.jsonl$/.test(name)) continue
        try {
          if (now.getTime() - statSync(join(dir, name)).mtimeMs > LOG_RETENTION_MS) unlinkSync(join(dir, name))
        } catch { /* 下一个 */ }
      }
    }
  } catch { /* 日志不影响 gh */ }
}

// child processes
// 返回 {stop, received}：received() 为 true 表示包装器在 gh 运行期间收到过终止信号（调用方取消了，不能再重试）。
function forwardSignals(child) {
  let received = false
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const handler = () => {
      received = true
      try { child.kill(signal) } catch { /* 已退出 */ }
    }
    process.on(signal, handler)
    return [signal, handler]
  })
  return {
    stop: () => { for (const [signal, handler] of handlers) process.off(signal, handler) },
    received: () => received,
  }
}

const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const exitCodeOf = (code, signal) => (code ?? 128 + (osConstants.signals[signal] ?? 0))

function spawnGh(realGh, argv, env, stdinBuf, capture, spawnImpl) {
  return new Promise((done) => {
    const child = spawnImpl(realGh, argv, {
      env,
      stdio: [stdinBuf ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    })
    const out = []
    const err = []
    let settled = false
    const forwarding = forwardSignals(child)
    const finish = (result) => {
      if (settled) return
      settled = true
      forwarding.stop()
      done({ ...result, signaled: forwarding.received() || result.signaled === true, stdout: Buffer.concat(out), stderr: Buffer.concat(err) })
    }
    if (capture) {
      child.stdout.on('data', (d) => out.push(d))
      child.stderr.on('data', (d) => err.push(d))
    }
    if (stdinBuf) {
      child.stdin.on('error', () => {}) // gh 没读 stdin 就退出时的 EPIPE
      child.stdin.end(stdinBuf)
    }
    child.on('error', (error) => {
      const message = ['ENOENT', 'EACCES'].includes(error?.code)
        ? `gh-app-router: 找不到真实 gh：${realGh}\n`
        : `gh-app-router: 启动 gh 失败（${error?.code ?? 'error'}）\n`
      err.push(Buffer.from(message))
      finish({ code: 127, spawnError: true })
    })
    child.on('close', (code, signal) => finish({ code: exitCodeOf(code, signal), signaled: signal != null }))
  })
}

// 抓住输出后再写给调用方：下游提前关了管道（`gh … | head`）会 EPIPE。原先 gh 子进程自己挨 SIGPIPE 退出 141，
// 这里照旧返回 141，不让未处理的 error 事件把包装器弄崩。其它写出错误（磁盘满等）不吞：退出码不能是 0。
// 返回 null（写成功）、'epipe'（下游已关）或 'failed'（其它写出错误）。
const EPIPE_EXIT = 141
const guardedStreams = new WeakSet()
export function writeBuffered(stdout, stderr, result) {
  const writeOne = (stream, buf) => new Promise((done) => {
    if (!guardedStreams.has(stream)) {
      guardedStreams.add(stream)
      stream.on('error', () => {}) // EPIPE 的 error 事件可能晚于写回调，监听器要留着
    }
    if (buf.length === 0) return done(null)
    stream.write(buf, (error) => done(error ? (error.code === 'EPIPE' ? 'epipe' : 'failed') : null))
  })
  return writeOne(stdout, result.stdout).then(async (first) => {
    const second = await writeOne(stderr, result.stderr)
    return first ?? second
  })
}

// 写出结果对应的退出码：下游关管道 → 141；其它写出失败且 gh 本身成功 → 1（不把失败报成功）；否则沿用 gh 的退出码。
export const toWrittenExit = (written, code) => {
  if (written === 'epipe') return EPIPE_EXIT
  if (written === 'failed') return code === 0 ? 1 : code
  return code
}

const readAll = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

// router
export async function runRouter({
  argv, appDir, env = process.env, stdin = process.stdin, stdout = process.stdout,
  stderr = process.stderr, stdoutIsTTY = Boolean(process.stdout.isTTY), nowMs = Date.now,
  spawnImpl = spawn, acquire = acquireToken, sleep = sleepReal, random = Math.random,
}) {
  const started = nowMs()
  const explain = env.GH_APP_ROUTER_EXPLAIN === '1'
  const log = (route, cmd, reason, exit, extra = {}) =>
    writeRouteLog(appDir, { route, cmd, reason, exit, ms: nowMs() - started, ...extra })

  let stdinBuf = null

  // PraiseZhu 出口（唯一一处）：guard 为 null 时直通（停用开关、配置坏、help、终端里敲的、流式、调试）；
  // 否则先占并发槽。只读请求再抓住输出，遇到限流错误释放槽、退避后重试一次；写请求只占槽，绝不重试。
  const passthrough = async (realGh, cmd, reason, route = 'user', guard = null) => {
    if (explain) {
      stderr.write(`${JSON.stringify({ route: 'user', reason, cmd })}\n`)
      return 0
    }
    if (!realGh) {
      stderr.write('gh-app-router: 找不到真实 gh（PATH 里没有可用的 gh）\n')
      log(route, cmd, reason, 127)
      return 127
    }
    if (!guard) {
      const r = await spawnGh(realGh, argv, userEnv(env), stdinBuf, false, spawnImpl)
      if (r.spawnError) stderr.write(r.stderr)
      log(route, cmd, reason, r.code)
      return r.code
    }

    const { settings, readOnly } = guard
    const slots = createSlotGate({ dir: join(appDir, '..', 'pz-slots'), max: settings.maxConcurrent, waitMs: settings.slotWaitMs, sleep, random })
    const extra = { waitMs: 0, gate: 'acquired', spans: [] }
    let retried = false
    let r
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slot = await slots.acquire()
      extra.waitMs += slot.waitMs
      if (slot.outcome === 'error' || (slot.outcome === 'timeout' && extra.gate !== 'error')) extra.gate = slot.outcome
      const spanStart = nowMs()
      try {
        r = await spawnGh(realGh, argv, userEnv(env), stdinBuf, readOnly, spawnImpl)
      } finally {
        extra.spans.push([spanStart, nowMs()])
        await slot.release()
      }
      if (!readOnly || attempt === 1 || r.spawnError || r.signaled || r.code === 0 || !isRateLimited(r, cmd)) break // 被信号终止的（调用方取消）不重试
      const delay = retryDelayMs(r, cmd, settings, { nowMs, random, argv })
      if (delay === null) break // 要等太久：原样返回第一次的结果
      retried = true
      await sleep(delay)
    }
    extra.retried = retried
    if (readOnly) extra.rateLimited = isRateLimited(r, cmd) // 只有抓住输出的只读请求看得到；写请求不记这个字段
    let exit = r.code
    if (readOnly) {
      exit = toWrittenExit(await writeBuffered(stdout, stderr, r), r.code)
    } else if (r.spawnError) {
      stderr.write(r.stderr)
    }
    log(route, cmd, reason, exit, extra)
    return exit
  }

  // 1. 停用开关在读配置之前：配置坏了开关也有效。
  if (existsSync(join(appDir, 'DISABLED')) || existsSync(join(appDir, '..', 'DISABLED'))) {
    const loaded = loadConfig(appDir)
    return passthrough(loaded.ok ? loaded.config.realGh : findRealGh(env, appDir), 'other', 'disabled')
  }

  // 2. 配置不可用 → 直通。
  const loaded = loadConfig(appDir)
  if (!loaded.ok) return passthrough(findRealGh(env, appDir), 'other', loaded.reason)
  const { config } = loaded

  // 3. 只有 graphql 且查询来自 stdin（或写开关开着、白名单里 --input - 带 JSON 的写端点）时才先读 stdin，之后原样转发给 gh。
  // WRITES_DISABLED 存在时按写开关关着处理：不读 stdin，分类结果与没配 routes.writes 时一致。
  const writesEnabled = config.routes.writes && !writesDisabled(appDir)
  if (needsStdin(argv, { writes: writesEnabled })) stdinBuf = await readAll(stdin)
  const readFile = (p) => readFileSync(resolve(p), 'utf8')

  let decision = classify(argv, {
    app: config.app,
    repos: config.repos,
    routes: { ...config.routes, writes: writesEnabled },
    env,
    stdinText: stdinBuf ? stdinBuf.toString('utf8') : null,
    readFile,
    stdoutIsTTY,
  })
  // 白名单命中，但这一类写权限没在 writePermissions 里开 → 当作没命中，走 PraiseZhu。
  if (decision.route === APP_WRITE && config.writePermissions[decision.category] !== 'write') {
    decision = { route: USER, reason: 'write_category_disabled', cmd: decision.cmd,
      ...(decision.appOnly ? { appOnly: true, category: decision.category } : {}) }
  }
  const stopAppOnly = (reason, category) => {
    stderr.write(`gh-app-router: PraiseBuild 操作已停止（${reason}），没有改用 PraiseZhu\n`)
    log(category ? 'app-write' : 'app', decision.cmd, reason, 1, category ? { category } : {})
    return 1
  }
  if (decision.appOnly && decision.route === USER) return stopAppOnly(decision.reason, decision.category)
  if (explain) {
    const category = decision.category === undefined ? {} : { category: decision.category }
    stderr.write(`${JSON.stringify({ route: decision.route, reason: decision.reason, cmd: decision.cmd, ...category, app: config.app })}\n`)
    return 0
  }

  // App 写：令牌按类别申请（WRITE_CATEGORY_PERMISSIONS：issues 类是 issues + pull_requests，其它类别只有自己那一项）；失败不回落 PraiseZhu——写请求可能已在 GitHub 生效，换身份重放会重复或串号。
  // 拿不到令牌 / 写失败都把结果原样交给调用方（令牌取不到时是一行不含令牌的中文错误、退出码 1），日志 reason 带类别。
  if (decision.route === APP_WRITE) {
    const { category } = decision
    const stateDir = join(appDir, 'state')
    const token = acquire({ config, stateDir, nowMs, category })
    if (!token.ok) {
      stderr.write(`gh-app-router: 拿不到 App 写令牌（类别 ${category}，原因 ${token.reason}），写操作已停止，没有改用 PraiseZhu\n`)
      log('app-write', decision.cmd, `app_write_token_unavailable:${category}:${token.reason}`, 1, { category })
      return 1
    }
    const r = await spawnGh(config.realGh, argv, appEnv(env, token.token), stdinBuf, true, spawnImpl)
    let reason = decision.reason
    const cause = r.signaled ? null : fallbackCause(r, decision) // 只借它认 401 / 403 / 限流，不据此回落
    if (cause === 'app_unauthorized') {
      invalidateToken(stateDir, category) // 只删这一类的写令牌缓存
      reason = `app_write_unauthorized:${category}`
    } else if (cause === 'app_denied') {
      reason = `app_write_denied:${category}`
    } else if (cause === 'app_rate_limited') {
      reason = `app_write_rate_limited:${category}`
    }
    if (decision.appOnly && (cause === 'app_denied' || cause === 'app_rate_limited')) {
      stderr.write(`gh-app-router: PraiseBuild 写请求被拒绝（${cause}），没有改用 PraiseZhu\n`)
    }
    const exit = toWrittenExit(await writeBuffered(stdout, stderr, r), r.code)
    log('app-write', decision.cmd, reason, exit, { category })
    return exit
  }

  // PraiseZhu 出口的保护：help / 终端 / 流式 / 调试直通，其余占槽；只读资格独立于分流结果。
  let userGuard = null
  if (!isGateExempt(argv, { env, stdoutIsTTY })) {
    let readOnly = false
    try { readOnly = isReadOnly(argv, { stdinText: stdinBuf ? stdinBuf.toString('utf8') : null, readFile }) } catch { /* 看不懂就当写请求 */ }
    userGuard = { settings: config.userGate, readOnly }
  }
  if (decision.route !== 'app') return passthrough(config.realGh, decision.cmd, decision.reason, 'user', userGuard)

  // 4. App 路径：拿令牌失败 → 直通。
  const stateDir = join(appDir, 'state')
  const token = acquire({ config, stateDir, nowMs })
  if (!token.ok && decision.appOnly) return stopAppOnly(`app_token_unavailable:${token.reason}`)
  if (!token.ok) return passthrough(config.realGh, decision.cmd, `fallback:token_unavailable:${token.reason}`, 'app>user', userGuard)

  const r = await spawnGh(config.realGh, argv, appEnv(env, token.token), stdinBuf, true, spawnImpl)
  // 调用方已取消（SIGTERM/SIGINT/SIGHUP）：App 那次的结果原样返回，不回落、不再花一次额度。
  const cause = r.signaled ? null : fallbackCause(r, decision)
  if (cause) {
    if (cause === 'app_unauthorized') invalidateToken(stateDir)
    if (decision.appOnly) {
      stderr.write(`gh-app-router: PraiseBuild 读请求失败（${cause}），没有改用 PraiseZhu\n`)
      const exit = toWrittenExit(await writeBuffered(stdout, stderr, r), r.code)
      log('app', decision.cmd, cause, exit)
      return exit
    }
    // App 那次的 stdout/stderr 全部丢弃，调用方只看到 PraiseZhu 的结果。
    return passthrough(config.realGh, decision.cmd, `fallback:${cause}`, 'app>user', userGuard)
  }
  const exit = toWrittenExit(await writeBuffered(stdout, stderr, r), r.code)
  log('app', decision.cmd, decision.reason, exit)
  return exit
}

// 直接运行时（bin/gh 经 sh exec node 进来）：只设 exitCode，不调 process.exit()，避免管道里大输出被截断。
const selfPath = fileURLToPath(import.meta.url)
let invokedPath = null
try { invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : null } catch { /* 非直接运行 */ }
if (invokedPath !== null && invokedPath === realpathSync(selfPath)) {
  process.exitCode = await runRouter({ argv: process.argv.slice(2), appDir: dirname(selfPath) })
}
