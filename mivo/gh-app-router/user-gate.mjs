// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/user-gate.mjs
// PraiseZhu 出口保护：跨进程并发上限（文件槽位信号量）和限流退避重试的时长计算。
//
// 背景：PraiseZhu 是同一个 GitHub 账号，三个 App 目录的 gh 调用共用它的突发并发额度。
// 盯梢每几分钟在同一秒发出十几条查询，整批撞上 secondary rate limit。这里把同一时刻
// 进行中的 PraiseZhu 请求削到最多 N 条，限流错误再对只读请求退避重试一次。
//
// 本目录会被整份拷到 Mini 部署，只能 import node 内置模块，不能 import 仓库其它文件。
// 本文件不读环境变量、不碰 process.env。

import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

// defaults
export const GATE_DEFAULTS = Object.freeze({
  maxConcurrent: 4,
  slotWaitMs: 30_000,
  retryBaseMs: 3_000,
  retryJitterMs: 2_000,
  retryMaxWaitMs: 15_000,
})

// 每项的取值范围；配置校验和测试共用。
export const GATE_LIMITS = Object.freeze({
  maxConcurrent: [1, 32],
  slotWaitMs: [0, 600_000],
  retryBaseMs: [0, 60_000],
  retryJitterMs: [0, 60_000],
  retryMaxWaitMs: [0, 60_000],
})

// gh 子进程正常不会跑超过这个时间；超过就当持有者出了问题，槽位可以回收。
export const SLOT_STALE_MS = 10 * 60 * 1000
// 创建槽位文件和写入内容是两步；读到空文件时给创建者这么久，超过才算残留。
const PARTIAL_WRITE_MS = 2_000
const POLL_MIN_MS = 50
const POLL_JITTER_MS = 100
// 互斥只在毫秒级的临界区里持有；超过这么久或持有者进程已不在，就当它崩了。
const MUTEX_STALE_MS = 5_000
const MUTEX_POLL_MS = 5
const MUTEX_POLL_JITTER_MS = 20
const RELEASE_WAIT_MS = 2_000

// slot files
// 协议：目录里有一个短时互斥文件 `mutex`（open 'wx' 创建，持有毫秒级）。读槽位、回收陈旧槽位、占槽、释放槽位
// 全部在互斥内做，所以「判断陈旧」和「删除」之间没有别的进程能插进来，不存在删掉新占用者的窗口。
// 互斥本身只在持有者崩溃或卡住超过 MUTEX_STALE_MS 时才会被别人回收；这一步仍有极小的检查后删除窗口，
// 后果只是那一瞬间多放过一条请求（软上限），不会死锁，也不会让请求卡住。陈旧互斥删不掉（是目录、目录只读等）
// 按文件系统异常处理：acquire 返回 error 放行，release 留着槽位等回收，都不会空转或挂住。
const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM' // 存在但不属于本用户
  }
}

// 读锁文件 / 槽位文件。返回 {gone:true}（不存在）、{error}（读不了）或 {holder, ageMs}（holder 为 null 表示内容残缺）。
function inspectFile(file, now) {
  let st
  try { st = statSync(file) } catch (error) { return error?.code === 'ENOENT' ? { gone: true } : { error } }
  let holder = null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (Number.isSafeInteger(raw?.pid) && typeof raw?.token === 'string') holder = raw
  } catch { /* 内容残缺，按年龄判断 */ }
  return { holder, ageMs: now - st.mtimeMs }
}

function isStale(seen, maxAgeMs) {
  if (seen.gone || seen.error) return false
  if (!seen.holder) return seen.ageMs > PARTIAL_WRITE_MS
  return seen.ageMs > maxAgeMs || !isProcessAlive(seen.holder.pid)
}

function createExclusive(file, pid, token) {
  let fd
  try { fd = openSync(file, 'wx', 0o600) } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  try {
    writeSync(fd, JSON.stringify({ pid, token }))
  } catch (error) {
    closeSync(fd)
    try { unlinkSync(file) } catch { /* 下次由回收处理 */ }
    throw error
  }
  closeSync(fd)
  return true
}

const removeIfOwned = (file, token) => {
  try {
    if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file)
  } catch { /* 已被回收或已不在 */ }
}

// 槽位信号量。acquire() 永远返回，不抛错也不无限阻塞：
// 拿到槽位 → {waitMs, release}；等槽超过 waitMs → {outcome:'timeout'}；文件系统出错 → {outcome:'error'}。
// 后两种都不占槽（release 是空操作），调用方照常执行请求——保护失效比请求卡死更可接受。
export function createSlotGate({
  dir, max, waitMs, sleep = sleepReal, random = Math.random, pid = process.pid, now = Date.now,
}) {
  const mutexFile = join(dir, 'mutex')

  // 进互斥：成功返回 token，超过 deadline 返回 null。
  // 每一轮都先看 deadline 再睡一小会儿，不空转。陈旧互斥删不掉时（它是目录、目录只读、文件系统拒绝）
  // 只有 ENOENT（别人已经删了）可以忽略；其它删除错误往外抛，acquire 按 gate:error 放行，release 留着槽位等回收。
  const enter = async (deadline) => {
    const token = randomBytes(8).toString('hex')
    for (;;) {
      if (createExclusive(mutexFile, pid, token)) return token
      if (isStale(inspectFile(mutexFile, Date.now()), MUTEX_STALE_MS)) {
        try { unlinkSync(mutexFile) } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      if (now() >= deadline) return null
      await sleep(MUTEX_POLL_MS + random() * MUTEX_POLL_JITTER_MS)
    }
  }

  // 互斥内：回收陈旧槽位，占第一个空槽。返回槽位文件路径，没有空槽返回 null。
  const claimLocked = (token) => {
    for (let i = 0; i < max; i += 1) {
      const file = join(dir, `slot-${i}`)
      const seen = inspectFile(file, Date.now())
      if (!seen.gone) {
        if (seen.error || !isStale(seen, SLOT_STALE_MS)) continue
        unlinkSync(file)
      }
      if (createExclusive(file, pid, token)) return file
    }
    return null
  }

  return {
    async acquire() {
      const started = now()
      const deadline = started + waitMs
      const waited = () => Math.max(0, now() - started)
      const slotToken = randomBytes(8).toString('hex')
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        for (;;) {
          const lock = await enter(deadline)
          if (lock !== null) {
            let file = null
            try { file = claimLocked(slotToken) } finally { removeIfOwned(mutexFile, lock) }
            if (file !== null) {
              let released = false
              return {
                waitMs: waited(),
                async release() {
                  if (released) return
                  released = true
                  try {
                    const releaseLock = await enter(now() + RELEASE_WAIT_MS)
                    try { removeIfOwned(file, slotToken) } finally {
                      if (releaseLock !== null) removeIfOwned(mutexFile, releaseLock)
                    }
                  } catch { /* 释放失败由陈旧回收兜底 */ }
                },
              }
            }
          }
          if (waited() >= waitMs) return { waitMs: waited(), outcome: 'timeout', async release() {} }
          await sleep(POLL_MIN_MS + random() * POLL_JITTER_MS)
        }
      } catch {
        return { waitMs: waited(), outcome: 'error', async release() {} }
      }
    },
  }
}

// rate limit
// 退出非 0 且文字里有限流提示。api 的错误正文在 stdout，pr/issue/run 的 stdout 是业务内容，不看（同 fallbackCause）。
const RATE_LIMIT_TEXT = /\brate limit\b|\bRATE_LIMITED\b|\babuse detection\b/i

export function isRateLimited(result, cmd) {
  if (result.code === 0 || result.spawnError) return false
  let text = result.stderr.toString('utf8')
  if (cmd.startsWith('api')) text += `\n${result.stdout.toString('utf8')}`
  return RATE_LIMIT_TEXT.test(text)
}

// 「stdout 以响应头块开头」只有一个结构证据：调用方在 argv 里显式要求了响应头。没有 `--include` 时 stdout
// 全是正文（`--jq` / `--template` 的产物也在里面），正文开头的一行 `HTTP/2.0 403 Forbidden` 就是正文。
// 同理，有 `--include` 时 stdout 是「状态行 + 响应头 + 空行 + 正文」，`--paginate` 会把它按页重复多段；
// 后面那些状态行到底是下一页的头，还是正文里伪造的一行，无法从文本可靠区分（GitHub 的 HTTP/2 响应不保证
// `Content-Length`，`--jq` 还会改写正文），所以只解析起始的那一个头块、其余一并当正文。
// 结论：只有「显式 include」+「首块状态行 ≥ 400」+「结束空行齐全」三者同时成立才采信头块；认不出的写法
// 一律退回基础退避。宁可多等 3–5 秒，也不从伪头块算出 3600 秒这类超过上限的等待（`null`），让本可重试的
// 只读请求一次都不重试。
const HTTP_STATUS_LINE = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/

// 显式要求响应头的写法：`--include` / `-i`，含 `=true` / `=false`。pflag 的真值只有这几种；其它写法
// （合并短参数 `-iH`、拼错的 `--includes`）gh 自己也会报错，这里一律当没有 include。
const INCLUDE_TRUE = /^(?:1|t|true)$/i
const LONG_INCLUDE_EQ = '--include='
const SHORT_INCLUDE_EQ = '-i='
// 这些选项吃下一个 token 当值；紧随其后的 `-i` 是值（例如 `--jq -i`），不是标志。
const VALUE_FLAGS = new Set([
  '-F', '--field', '-f', '--raw-field', '-H', '--header', '-X', '--method', '-q', '--jq', '-t', '--template',
  '--input', '--cache', '--hostname', '-p', '--preview', '-R', '--repo',
])

// argv 里是否显式要求了响应头。`--` 之后全是位置参数；认不出的写法一律当没有。
export function hasIncludeFlag(args = []) {
  let include = false
  let expectValue = false
  for (const arg of args) {
    if (expectValue) { expectValue = false; continue }
    if (arg === '--') break
    if (arg === '--include' || arg === '-i') include = true
    else if (arg.startsWith(LONG_INCLUDE_EQ)) include = INCLUDE_TRUE.test(arg.slice(LONG_INCLUDE_EQ.length))
    else if (arg.startsWith(SHORT_INCLUDE_EQ)) include = INCLUDE_TRUE.test(arg.slice(SHORT_INCLUDE_EQ.length))
    else if (VALUE_FLAGS.has(arg)) expectValue = true
  }
  return include
}

// 读 stdout 起始的头块：状态行 + 头行 + 结束空行。结束空行必须存在；缺了就说明输出被截断，整块不可信。
// 返回 { status, lines } 或 null。
const readHead = (text) => {
  const statusEnd = text.indexOf('\n')
  if (statusEnd === -1) return null
  const statusLine = text.slice(0, statusEnd).replace(/\r$/, '')
  const status = HTTP_STATUS_LINE.exec(statusLine)
  if (!status) return null
  const lines = [statusLine]
  let pos = statusEnd + 1
  for (;;) {
    const end = text.indexOf('\n', pos)
    if (end === -1) return null
    const line = text.slice(pos, end).replace(/\r$/, '')
    pos = end + 1
    if (line === '') return { status: Number(status[1]), lines }
    lines.push(line)
  }
}

const headOf = (text) => {
  const head = readHead(text)
  // 起始块是 2xx/3xx：这说明真正的失败响应在正文之后，看不到。成功页自己的额度头（首段 200 且额度已耗尽）
  // 描述的不是出错那一页，拿它算等待会把本可重试的请求算成 null；退回基础退避。
  if (!head || head.status < 400) return ''
  return head.lines.join('\n')
}

// 限流后要等多久再重试；null 表示不重试（等待会超过上限）。
// 只从真正的 HTTP 头块里取 Retry-After（秒）和 x-ratelimit-reset（仅在额度为 0 时）：
// 一是只对 api 看 stdout（pr/issue/run 的 stdout 是业务内容，同 isRateLimited），
// 二是 argv 必须显式要求响应头（`hasIncludeFlag`）——没有 include 时 stdout 起首就是正文，
// 三是只解析 stdout 起始头块里、结束空行之前的头部——PR 正文、CI 日志、`--jq` 输出里出现以 `Retry-After:`
// 开头或形如状态行的业务行很常见，当响应头解析会算出错误甚至过大的等待（`null` 就不重试了）。
// 三者都不满足就用「基础值 + 抖动」。`argv` 缺省为空 = 没有 include = 基础退避（安全默认）。
export function retryDelayMs(result, cmd, settings, { nowMs = Date.now, random = Math.random, argv = [] } = {}) {
  const text = result.stdout.toString('utf8')
  const head = cmd.startsWith('api') && hasIncludeFlag(argv) ? headOf(text) : ''
  const retryAfter = /^retry-after:\s*(\d{1,6})\s*$/im.exec(head)
  const remaining = /^x-ratelimit-remaining:\s*(\d+)\s*$/im.exec(head)
  const reset = /^x-ratelimit-reset:\s*(\d{1,12})\s*$/im.exec(head)
  let wait
  if (retryAfter) {
    wait = Number(retryAfter[1]) * 1000 + random() * 500
  } else if (remaining && Number(remaining[1]) === 0 && reset) {
    wait = Math.max(0, Number(reset[1]) * 1000 - nowMs()) + random() * 500
  } else {
    wait = settings.retryBaseMs + random() * settings.retryJitterMs
  }
  return wait > settings.retryMaxWaitMs ? null : Math.round(wait)
}
