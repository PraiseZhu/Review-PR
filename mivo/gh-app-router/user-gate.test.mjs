// Source: xindong/mivo-canvas-plugin@9cd49f5ad746753c1bcbd97562ce3c749cdd7ed5:scripts/ops/gh-app-router/user-gate.test.mjs
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from './test-assertions.mjs'
import { createSlotGate, GATE_DEFAULTS, hasIncludeFlag, isRateLimited, retryDelayMs, SLOT_STALE_MS } from './user-gate.mjs'

const posixTest = test.skipIf(process.platform === 'win32')
// 只读目录拦不住 root 的 unlink，这类探针在 root 下跳过。
const permissionTest = test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)

const roots = []
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    try { chmodSync(join(root, 'pz-slots'), 0o700) } catch { /* 目录不存在或没被锁成只读 */ }
    rmSync(root, { recursive: true, force: true })
  }
})

const makeDir = () => {
  const root = mkdtempSync(join(tmpdir(), 'gh-gate-'))
  roots.push(root)
  return join(root, 'pz-slots')
}
const gateFor = (dir, extra = {}) => createSlotGate({ dir, max: 1, waitMs: 150, ...extra })
const slotFile = (dir, i = 0) => join(dir, `slot-${i}`)
const writeSlot = (dir, i, holder) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(slotFile(dir, i), typeof holder === 'string' ? holder : JSON.stringify(holder))
}
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid // 刚退出的子进程，pid 此刻不存在
const ageFile = (file, ms) => {
  const t = new Date(Date.now() - ms)
  utimesSync(file, t, t)
}

describe('槽位信号量', () => {
  posixTest('槽满时第 N+1 个等待，释放后拿到；释放两次不影响下一个持有者', async () => {
    const dir = makeDir()
    const gate = createSlotGate({ dir, max: 2, waitMs: 5000 })
    const a = await gate.acquire()
    const b = await gate.acquire()
    expect(a.outcome).toBeUndefined()
    expect(b.outcome).toBeUndefined()
    let third = null
    const pending = gate.acquire().then((slot) => { third = slot })
    await new Promise((r) => setTimeout(r, 300))
    expect(third).toBeNull() // 仍在等
    await a.release()
    await pending
    expect(third.outcome).toBeUndefined()
    expect(third.waitMs).toBeGreaterThanOrEqual(200)
    await a.release() // 幂等：不能删掉 third 的槽
    expect(readdirSync(dir).filter((n) => n.startsWith('slot-'))).toHaveLength(2)
    await b.release()
    await third.release()
    expect(readdirSync(dir)).toEqual([])
  })

  posixTest('同一进程里 12 个并发获取者，任一时刻持有的不超过 N，且全部拿到', async () => {
    const dir = makeDir()
    writeSlot(dir, 0, { pid: deadPid(), token: 'old' }) // 起手就有一个陈旧槽位要回收
    const gate = createSlotGate({ dir, max: 3, waitMs: 10_000 })
    let active = 0
    let peak = 0
    const outcomes = await Promise.all(Array.from({ length: 12 }, async () => {
      const slot = await gate.acquire()
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 40))
      active -= 1
      await slot.release()
      return slot.outcome ?? 'acquired'
    }))
    expect(outcomes.every((o) => o === 'acquired')).toBe(true)
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThanOrEqual(2)
    expect(readdirSync(dir)).toEqual([])
  })

  posixTest('持有者进程已退出 → 槽位自动回收', async () => {
    const dir = makeDir()
    writeSlot(dir, 0, { pid: deadPid(), token: 'old' })
    const slot = await gateFor(dir, { waitMs: 5000 }).acquire()
    expect(slot.outcome).toBeUndefined()
    expect(slot.waitMs).toBeLessThan(1000)
    expect(JSON.parse(readFileSync(slotFile(dir), 'utf8')).pid).toBe(process.pid)
    await slot.release()
  })

  posixTest('持有者还活着且槽位是新的 → 不回收，等到超时放行', async () => {
    const dir = makeDir()
    writeSlot(dir, 0, { pid: process.pid, token: 'live' })
    const slot = await gateFor(dir).acquire()
    expect(slot.outcome).toBe('timeout')
    expect(slot.waitMs).toBeGreaterThanOrEqual(100)
    expect(JSON.parse(readFileSync(slotFile(dir), 'utf8')).token).toBe('live')
    await slot.release() // 空操作，不能删别人的槽
    expect(existsSync(slotFile(dir))).toBe(true)
  })

  posixTest('持有者活着但槽位超过 10 分钟 → 回收', async () => {
    const dir = makeDir()
    writeSlot(dir, 0, { pid: process.pid, token: 'too-old' })
    ageFile(slotFile(dir), SLOT_STALE_MS + 60_000)
    const slot = await gateFor(dir, { waitMs: 5000 }).acquire()
    expect(slot.outcome).toBeUndefined()
    await slot.release()
  })

  posixTest('槽位文件内容残缺：刚写的不动（创建者可能还没写完），超过 2 秒才回收', async () => {
    const dir = makeDir()
    writeSlot(dir, 0, '')
    expect((await gateFor(dir).acquire()).outcome).toBe('timeout')
    ageFile(slotFile(dir), 3000)
    const slot = await gateFor(dir, { waitMs: 5000 }).acquire()
    expect(slot.outcome).toBeUndefined()
    await slot.release()
  })

  posixTest('互斥文件残留（持有者已退出）→ 不会卡住获取者', async () => {
    const dir = makeDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'mutex'), JSON.stringify({ pid: deadPid(), token: 'crashed' }))
    const slot = await gateFor(dir, { waitMs: 5000 }).acquire()
    expect(slot.outcome).toBeUndefined()
    await slot.release()
    expect(existsSync(join(dir, 'mutex'))).toBe(false)
  })

  posixTest('release 只删自己的槽位：槽位已被换成别人的就不动', async () => {
    const dir = makeDir()
    const slot = await gateFor(dir, { waitMs: 1000 }).acquire()
    writeSlot(dir, 0, { pid: process.pid, token: 'someone-else' })
    await slot.release()
    expect(JSON.parse(readFileSync(slotFile(dir), 'utf8')).token).toBe('someone-else')
  })

  posixTest('槽位目录建不出来 → 返回 error，不抛、不阻塞', async () => {
    const dir = makeDir()
    mkdirSync(join(dir, '..'), { recursive: true })
    writeFileSync(dir, 'a file where the directory should be')
    const slot = await gateFor(dir).acquire()
    expect(slot.outcome).toBe('error')
    await slot.release()
  })

  test('配置默认值', () => {
    expect(GATE_DEFAULTS).toEqual({ maxConcurrent: 4, slotWaitMs: 30_000, retryBaseMs: 3_000, retryJitterMs: 2_000, retryMaxWaitMs: 15_000 })
  })
})

// 陈旧互斥删不掉（是目录、目录只读、文件系统拒绝）：契约是 fail-open——acquire 返回 error、release 照常返回，
// 都不能卡住 gh 调用。修复前 enter() 在这里是一个没有 await、不看 deadline 的同步死循环，会堵死事件循环，
// 进程内的 Promise.race / 超时断言根本跑不起来，所以探针放进子进程，用 spawnSync 的硬超时当挂死判据（不断言耗时）。
describe('陈旧互斥删不掉：fail-open，不空转', () => {
  const GATE_URL = new URL('./user-gate.mjs', import.meta.url).href
  const HARD_TIMEOUT_MS = 5000
  // argv: gateUrl dir trap when。trap=mutex-dir：陈旧互斥是个目录；trap=readonly-dir：陈旧互斥是普通文件、目录只读。
  // when 决定陷阱在 acquire 前还是 release 前布置（后者先在健康目录里拿到真槽位）。
  const PROBE = `
    import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const [gateUrl, dir, trap, when] = process.argv.slice(1)
    const { createSlotGate } = await import(gateUrl)
    const mutex = join(dir, 'mutex')
    const old = new Date(Date.now() - 60_000)
    const plant = () => {
      if (trap === 'mutex-dir') {
        mkdirSync(mutex)
        utimesSync(mutex, old, old)
      } else {
        writeFileSync(mutex, JSON.stringify({ pid: process.pid, token: 'stale' }))
        utimesSync(mutex, old, old)
        chmodSync(dir, 0o500)
      }
    }
    mkdirSync(dir, { recursive: true })
    if (when === 'acquire') plant()
    const slot = await createSlotGate({ dir, max: 1, waitMs: 50 }).acquire()
    if (when === 'release') plant()
    await slot.release()
    console.log(JSON.stringify({ outcome: slot.outcome ?? 'acquired', slotKept: existsSync(join(dir, 'slot-0')) }))
  `
  const runProbe = (trap, when) => {
    const dir = makeDir()
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE, GATE_URL, dir, trap, when], {
      encoding: 'utf8', timeout: HARD_TIMEOUT_MS, killSignal: 'SIGKILL',
    })
    expect(r.error?.code === 'ETIMEDOUT' || r.signal !== null, `探针超过 ${HARD_TIMEOUT_MS}ms 没返回（空转或挂死）：signal=${r.signal}`).toBe(false)
    expect(r.status, `探针异常退出：${r.stderr}`).toBe(0)
    return JSON.parse(r.stdout)
  }

  posixTest('陈旧互斥是目录 → acquire 返回 error，调用方照常执行', () => {
    expect(runProbe('mutex-dir', 'acquire').outcome).toBe('error')
  })

  permissionTest('陈旧互斥是普通文件、目录只读 → acquire 返回 error，调用方照常执行', () => {
    expect(runProbe('readonly-dir', 'acquire').outcome).toBe('error')
  })

  posixTest('释放时互斥是陈旧目录 → release 返回，槽位保留交给后续回收', () => {
    expect(runProbe('mutex-dir', 'release')).toEqual({ outcome: 'acquired', slotKept: true })
  })

  permissionTest('释放时互斥是陈旧普通文件、目录只读 → release 返回，槽位保留交给后续回收', () => {
    expect(runProbe('readonly-dir', 'release')).toEqual({ outcome: 'acquired', slotKept: true })
  })

  posixTest('互斥被活进程持有且未陈旧 → acquire 等满 waitMs 后 timeout，不删它的互斥', async () => {
    const dir = makeDir()
    mkdirSync(dir, { recursive: true })
    const mutex = join(dir, 'mutex')
    writeFileSync(mutex, JSON.stringify({ pid: process.pid, token: 'live-holder' }))
    const slot = await gateFor(dir).acquire()
    expect(slot.outcome).toBe('timeout')
    await slot.release()
    expect(JSON.parse(readFileSync(mutex, 'utf8')).token).toBe('live-holder')
  })
})

describe('限流识别与退避', () => {
  const result = (code, stderr = '', stdout = '', extra = {}) => ({
    code, stderr: Buffer.from(stderr), stdout: Buffer.from(stdout), ...extra,
  })
  // 头块解析只在 argv 显式要求响应头时生效（同 gh 自己的 `--include` / `-i`）。
  const INCLUDE = ['api', 'user', '--include']
  const settings = { ...GATE_DEFAULTS }

  test.each([
    ['GraphQL 突发', result(1, 'GraphQL: API rate limit already exceeded for user ID 290989140. (HTTP 403)'), 'pr view', true],
    ['secondary', result(1, 'gh: You have exceeded a secondary rate limit (HTTP 403)'), 'api', true],
    ['api 把错误正文放在 stdout', result(1, 'gh: HTTP 403', '{"message":"API rate limit exceeded"}'), 'api', true],
    ['RATE_LIMITED 类型', result(1, '', '{"errors":[{"type":"RATE_LIMITED"}]}'), 'api graphql', true],
    ['退出 0 不算', result(0, 'rate limit'), 'api', false],
    ['不是限流', result(1, 'gh: Not Found (HTTP 404)'), 'api', false],
    ['spawn 失败不算', result(127, 'rate limit', '', { spawnError: true }), 'api', false],
    ['pr/issue 的 stdout 是业务内容，不看', result(1, 'boom', 'issue 正文里写了 rate limit'), 'issue view', false],
  ])('isRateLimited：%s', (_label, r, cmd, expected) => {
    expect(isRateLimited(r, cmd)).toBe(expected)
  })

  test('没有 Retry-After → 基础值 + 抖动（默认 3–5 秒）', () => {
    const r = result(1, 'rate limit')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0 })).toBe(3000)
    expect(retryDelayMs(r, 'api', settings, { random: () => 0.999999 })).toBe(5000)
  })

  // 审查 #1755 P2（重复类 rate-limit-header-parsing，第 8 轮）：无 `--include` 时 stdout 就是正文，首行伪状态行
  // 同样是正文。旧实现只看 `cmd` 是不是 api，正文里的伪头块能算出 3600 秒 → null → 一次都不重试。
  test('无 --include 的 api：正文开头的伪状态行 + Retry-After: 3600 不算头 → 基础退避', () => {
    const r = result(1, 'rate limit', 'HTTP/2.0 403 Forbidden\r\nRetry-After: 3600\r\n\r\npr body\n')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0 })).toBe(3000)
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: [] })).toBe(3000)
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: ['api', 'user'] })).toBe(3000)
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: ['api', 'user', '--include=false'] })).toBe(3000)
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: ['api', 'user', '-i=false'] })).toBe(3000)
  })

  test('argv 里显式 --include / -i 才算，值、`--` 之后和认不出的写法都不算', () => {
    const raw = (stdout = '') => result(1, 'rate limit', stdout)
    const header = 'HTTP/2.0 403 Forbidden\r\nRetry-After: 7\r\n\r\n{}'
    expect(hasIncludeFlag(['api', 'user', '--include'])).toBe(true)
    expect(hasIncludeFlag(['api', 'user', '-i'])).toBe(true)
    expect(hasIncludeFlag(['api', 'user', '--include=true'])).toBe(true)
    expect(hasIncludeFlag(['api', 'user', '-i=true'])).toBe(true)
    expect(hasIncludeFlag(['api', 'user'])).toBe(false)
    expect(hasIncludeFlag(['api', 'user', '--include=false'])).toBe(false)
    expect(hasIncludeFlag(['api', 'user', '-i=false'])).toBe(false)
    expect(hasIncludeFlag(['api', 'user', '--', '-i'])).toBe(false) // `--` 之后是位置参数
    expect(hasIncludeFlag(['api', 'user', '--jq', '-i'])).toBe(false) // `-i` 是 --jq 的值
    expect(hasIncludeFlag(['api', 'user', '-H', '-i'])).toBe(false) // `-i` 是 --header 的值
    expect(hasIncludeFlag(['api', 'user', '-iH'])).toBe(false) // 合并短参数：认不出就不算
    // 对应：同一条输出，带 include 才按头块算等待。
    expect(retryDelayMs(raw(header), 'api', settings, { random: () => 0, argv: ['api', 'user', '--include'] })).toBe(7000)
    expect(retryDelayMs(raw(header), 'api', settings, { random: () => 0, argv: ['api', 'user', '--jq', '-i'] })).toBe(3000)
  })

  test('Retry-After（秒）优先；超过上限则不重试（返回 null），不截成上限', () => {
    const header = (n) => result(1, 'gh: HTTP 403', `HTTP/2.0 403 Forbidden\r\nRetry-After: ${n}\r\nContent-Type: application/json\r\n\r\n{"message":"secondary rate limit"}`)
    expect(retryDelayMs(header(7), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(7000)
    expect(retryDelayMs(header(0), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(0)
    expect(retryDelayMs(header(15), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(15_000)
    expect(retryDelayMs(header(16), 'api', settings, { random: () => 0, argv: INCLUDE })).toBeNull()
    expect(retryDelayMs(header(3600), 'api', settings, { argv: INCLUDE })).toBeNull()
  })

  test('正文里写的 Retry-After 不算（只认行首的头）', () => {
    const r = result(1, 'rate limit', '{"message":"rate limit, see Retry-After: 3600"}')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  // 审查 #1755：状态行 + 头块之后是空行再正文。只判首行状态行还不够，正文行首的 Retry-After / x-ratelimit-* 仍会被
  // 头部正则（带 m）命中，算成 3600 秒 → null → 一次都不重试。
  test('状态行 + 空行之后的正文行首 Retry-After 不算头 → 基础退避', () => {
    const r = result(1, 'gh: HTTP 403', 'HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"message":"secondary rate limit"}\r\nRetry-After: 3600\r\n')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('状态行 + 空行之后的正文行首 x-ratelimit-* 不算头 → 基础退避', () => {
    const r = result(1, 'gh: HTTP 403', 'HTTP/2.0 403 Forbidden\r\n\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1700003600\r\n')
    expect(retryDelayMs(r, 'api', settings, { nowMs: () => 1_700_000_000_000, random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  // 审查 #1755 P2（重复类 rate-limit-header-parsing）：`--paginate --include` 的正文之后也可能出现行首
  // 「HTTP/2.0 403 Forbidden + Retry-After: 3600」。正文内容不可枚举，页边界也不能从文本可靠证明
  // （GitHub 的 HTTP/2 响应不保证 Content-Length，`--jq` 还会改写正文），所以只采信 stdout 起始的第一个
  // 响应头块；后面的状态行一律当正文，退回基础退避 —— 仍然会重试一次，不再返回 null。
  test('分页 --include：正文里的伪状态行不算新头块 → 基础退避，不再返回 null', () => {
    const multi = result(1, 'gh: HTTP 403', 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n[{"number":1}]\r\nHTTP/2.0 403 Forbidden\r\nRetry-After: 3600\r\n\r\n{"message":"API rate limit exceeded"}')
    expect(retryDelayMs(multi, 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('分页 --include：首段 200 的额度头不会把分页限流压成 null', () => {
    const now = 1_700_000_000_000
    const multi = result(1, 'gh: HTTP 403', `HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 4000000000\r\n\r\n[]\r\nHTTP/2.0 403 Forbidden\r\nRetry-After: 0\r\n\r\n{"message":"secondary rate limit"}`)
    expect(retryDelayMs(multi, 'api', settings, { nowMs: () => now, random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('首个头块没有结束空行（输出被截断）→ 不自造响应头 → 基础退避', () => {
    const r = result(1, 'gh: HTTP 403', 'HTTP/2.0 403 Forbidden\r\nRetry-After: 3600')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('只有状态行、没有头也没有正文 → 基础退避', () => {
    expect(retryDelayMs(result(1, 'rate limit', 'HTTP/2.0 403 Forbidden\r\n\r\n'), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
    expect(retryDelayMs(result(1, 'rate limit', 'HTTP/2.0 403 Forbidden\n'), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('头块里的 Retry-After 仍优先，超上限仍不重试（截断不放过真头）', () => {
    const head = (n) => result(1, 'gh: HTTP 403', `HTTP/2.0 403 Forbidden\r\nRetry-After: ${n}\r\n\r\n{"message":"secondary rate limit"}\r\nRetry-After: 3600\r\n`)
    expect(retryDelayMs(head(7), 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(7000)
    expect(retryDelayMs(head(3600), 'api', settings, { argv: INCLUDE })).toBeNull()
  })

  // pr/issue/run 的 stdout 是业务内容（PR 正文、CI 日得都能包含这样的行）：拿它当响应头会把等待算成 3600 秒，
  // 超过 retryMaxWaitMs 就返回 null，本可以重试一次的只读请求就一次都不重试了。
  test('非 api 命令的业务输出里有 Retry-After 行 → 当正文，走基础退避', () => {
    const r = result(1, 'gh: API rate limit already exceeded (HTTP 403)', 'Retry-After: 3600\nlog line')
    expect(retryDelayMs(r, 'pr view', settings, { random: () => 0 })).toBe(3000)
    expect(retryDelayMs(r, 'run view', settings, { random: () => 0 })).toBe(3000)
  })

  test('api 但 stdout 没有状态行（不是 --include 的头块）→ 不当响应头', () => {
    const r = result(1, 'gh: HTTP 403', 'Retry-After: 3600\n')
    expect(retryDelayMs(r, 'api', settings, { random: () => 0, argv: INCLUDE })).toBe(3000)
  })

  test('额度耗尽且 reset 很近 → 等到 reset；很远 → 不重试', () => {
    const at = (resetSec) => result(1, 'rate limit', `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${resetSec}\r\n\r\n{}`)
    const now = 1_700_000_000_000
    expect(retryDelayMs(at(now / 1000 + 5), 'api', settings, { nowMs: () => now, random: () => 0, argv: INCLUDE })).toBe(5000)
    expect(retryDelayMs(at(now / 1000 + 1800), 'api', settings, { nowMs: () => now, argv: INCLUDE })).toBeNull()
  })

  test('基础退避本身超过上限 → 不重试', () => {
    expect(retryDelayMs(result(1, 'rate limit'), 'api', { ...settings, retryMaxWaitMs: 1000 }, { random: () => 0 })).toBeNull()
  })
})
