// 换版本脚本共用的纯函数(deploy-tuple.mjs、auto-update.mjs 用,离线测试覆盖)。
//
// tuple = 本仓提交(Mivo 仓库变量 MIVO_REVIEW_SKILL_SHA、Mini ~/mivo-prereview/skill 检出)
//       + Mivo main 上 review-pr.yml 的 sha256(只比对,不写进任何地方)。

import { LEGACY_PROFILE } from '../lib/repo-profile.mjs';
import { ROLE_TEXT, toCheckVerdict } from '../lib/model-switch.mjs';
import { toInfraFailure } from '../lib/verify.mjs';

export const WF_PATH = LEGACY_PROFILE.paths.reviewWorkflow;
// 三台机器在彼此 ~/.ssh/config 里用同一组别名;换版本只会经 ssh 连 Mini(--on 不是 mini 时)。
export const HOSTS = { pro: 'Praise-MacBook', mini: 'Praise-Mini', air: 'Praise-MacAir' };
// Mini 上的换版本互斥锁:普通文件,不是目录,也不叫 lock.json(避免被前置 lockHeld 误认)。
// 先把完整内容写进同目录临时文件,再 ln 硬链接到这个名字;目标已存在就失败。
export const DEPLOY_LOCK_REL = 'mivo-prereview/state/mivo/mivo/deploy-tuple.lock';
export const DEPLOY_LOCK_PATH = `~/${DEPLOY_LOCK_REL}`;
// 锁过期时间 = 开始时间 + --max-wait-min + 这段余量,避免合法等待被当成残锁。过期也不自动顶替。
export const DEPLOY_LOCK_SLACK_MS = 90 * 60 * 1000;
const shQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const RESULT_TEXT_MAX = 4000;
const short = (sha) => String(sha ?? '').slice(0, 7) || '(空)';

// 在哪台跑:脚本所在的机器(self)直接用 sh 执行,其它机器经 ssh;都先 cd 到 $HOME。返回 [命令, 参数]。
export function toHostCommand(host, self, script) {
  if (!Object.hasOwn(HOSTS, host)) throw new Error(`不认识的机器:${host}(只有 ${Object.keys(HOSTS).join('、')})`);
  const body = `cd "$HOME" || exit 9\n${script}`;
  return host === self
    ? ['sh', ['-c', body]]
    : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', HOSTS[host], body]];
}

// 命令行参数白名单解析(auto-update.mjs、deploy-tuple.mjs 共用)。flags 是不带值的开关,values 是后面跟一个值的选项,名字都不带 --。
// --help / -h 出现在任何位置都只返回 help: true。不认识的参数、位置参数、--name=值 写法、缺值(后面没有值或紧跟另一个 --选项)
// 返回 error,调用方必须在做任何事之前报错退出(PraiseZhu/Review-PR#204:--help 曾被当成「没有参数」而真换版本)。
// 同一个带值选项出现多次时第一次生效。
export function toCliArgs(argv, { flags = [], values = [] } = {}) {
  const result = { help: false, error: null, flags: new Set(), values: new Map() };
  if (argv.some((token) => token === '--help' || token === '-h')) return { ...result, help: true };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const name = token.startsWith('--') ? token.slice(2) : null;
    if (name !== null && flags.includes(name)) {
      result.flags.add(name);
    } else if (name !== null && values.includes(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { ...result, error: `${token} 缺少值` };
      if (!result.values.has(name)) result.values.set(name, value);
      i += 1;
    } else {
      return { ...result, error: `不认识的参数:${token}` };
    }
  }
  return result;
}

// 停点到没到。state 是 launchd 里前置任务的状态('running'、'not running'、'absent',读不到是 'unknown'),
// lock 是锁文件路径(没有是 '',读不到是 null),quiesced 是停机握手回执(没有是 null)。
// 进程不在跑、锁也不在才可能到。hold 模式有回执就要 lockReleased: true;没有回执说明前置在停点写入前
// 已经空闲退出,之后拉起的进程看到 deploy-hold.json 直接返回、不拿锁,同样算到。
export function toStopReady({ stop, state, lock, quiesced }) {
  if (state === 'running' || state === 'unknown') return { ready: false, reason: `前置还在跑或读不到状态(state=${state})` };
  if (lock !== '') return { ready: false, reason: lock == null ? '读不到锁文件' : `锁还在(${lock})` };
  if (stop !== 'hold' || quiesced == null) return { ready: true, via: 'idle' };
  if (quiesced.lockReleased === true) return { ready: true, via: 'handshake' };
  return { ready: false, reason: '停机握手回执写明锁没放掉' };
}

// Mini 上的 deploy-hold.json 是不是本次写的:按内容认,不按回执认。hold 是 readRemote 的结果({ exists, text }),
// holdText 是本次写之前记下的内容。写成功但 ssh 回执丢了也算本次写的;不存在、内容不同(别人的)都不算。
// round.mjs 只读不改这个文件,所以内容一直是写进去的样子。
export function isOwnHold(hold, holdText) {
  return Boolean(holdText) && hold.exists === true && hold.text === holdText;
}

// 每天自动换版本要不要换。current 是仓库变量里的线上提交,checkout 是 Mini 的检出,target 是本仓 main,
// compare 是 GitHub compare current...target 的 status,checks 是 target 上的 check runs({ name, status, conclusion })。
// action:none(已是最新)、wait(CI 还没出结果,改天再看)、blocked(要人看)、update(换)。
export function toUpdateDecision({ current, checkout, target, compare, checks }) {
  if (checkout !== current) {
    return { action: 'blocked', reason: `Mini 检出 ${short(checkout)} 和仓库变量 ${short(current)} 不一致,线上 tuple 不整齐,先人工核对` };
  }
  if (target === current) return { action: 'none', reason: `已是最新(${short(current)})` };
  if (compare !== 'ahead') {
    return { action: 'blocked', reason: `main ${short(target)} 不是线上 ${short(current)} 的后续提交(compare=${compare}),不自动换` };
  }
  if (!checks.length) return { action: 'wait', reason: `main ${short(target)} 还没有 CI 结果` };
  const pending = checks.filter((c) => c.status !== 'completed');
  if (pending.length) return { action: 'wait', reason: `main ${short(target)} 的 CI 还没跑完:${pending.map((c) => c.name).join('、')}` };
  const failed = checks.filter((c) => !['success', 'skipped', 'neutral'].includes(c.conclusion));
  if (failed.length) {
    return { action: 'blocked', reason: `main ${short(target)} 的 CI 没过:${failed.map((c) => `${c.name}=${c.conclusion}`).join('、')}` };
  }
  return { action: 'update', reason: `${short(current)} → ${short(target)}` };
}

// 定时任务前置检查的退出码:没事做(已是最新、CI 还没出结果)跳过本轮;要换或要人看都放行,由执行那一轮报结果。
export function toCheckExit(decision) {
  return ['none', 'wait'].includes(decision.action) ? 2 : 0;
}

// 自动换版本只换本仓提交:review-pr.yml 不变,新旧 workflow 都是 main 上现在的 sha256。在 Mini 上跑,用 hold 停点。
export function toDeployArgs({ current, target, wf, recordDir, maxWaitMin }) {
  return ['--on', 'mini', '--old-skill', current, '--new-skill', target, '--old-wf', wf, '--new-wf', wf,
    '--stop', 'hold', '--max-wait-min', String(maxWaitMin), '--record-dir', recordDir];
}

// 冒烟失败回滚:按 deploy-tuple.mjs 的回滚用法把新旧 skill 对调,workflow 保持不变,用 hold 停点。
export function toRollbackArgs({ current, target, wf, recordDir, maxWaitMin }) {
  return toDeployArgs({ current: target, target: current, wf, recordDir, maxWaitMin });
}

// 06:00–07:00(Asia/Shanghai)维护窗口内服务器拒绝模型验证:算距离 07:00 结束后再多等 bufferMs 的毫秒数;窗口外返回 0。
const SHANGHAI_HMS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export function msUntilBusinessWindow(now = new Date(), { bufferMs = 5_000 } = {}) {
  const date = now instanceof Date ? now : new Date(now);
  const [hour, minute, second] = SHANGHAI_HMS.format(date).split(':').map(Number);
  if (hour !== 6) return 0;
  const msLeft = ((60 - minute) * 60 - second) * 1000 - date.getMilliseconds() + bufferMs;
  return Math.max(0, msLeft);
}

// 单个角色的换版后冒烟归类:pass(通过) / format(格式类或答卷失败,触发整组回滚) / infra(临时故障,不回滚只报警)。
// 临时故障复用 verify.mjs 的 toInfraFailure(超时、卡住、网关 5xx/断流、key/额度类);派发/等待/下载失败与维护窗口也算临时故障。
export function classifySmokeItem({ role, model, effort, requestId, check = null, runId = null, error = null }) {
  const base = { role, model, effort, runId: runId ?? null };
  if (error) return { ...base, kind: 'infra', reason: String(error), warnings: [] };
  const verdict = toCheckVerdict(check, { requestId, role, model, effort });
  if (verdict.ok) return { ...base, kind: 'pass', reason: verdict.reason, warnings: verdict.warnings };
  if (!check || typeof check !== 'object') {
    return { ...base, kind: 'infra', reason: verdict.reason, warnings: verdict.warnings };
  }
  const mismatch = [['requestId', requestId], ['role', role], ['model', model], ['effort', effort]].some(([k, v]) => check[k] !== v);
  if (mismatch) return { ...base, kind: 'infra', reason: verdict.reason, warnings: verdict.warnings };
  const primary = check.keys?.primary;
  const backup = check.keys?.backup;
  if (!primary?.smoke && !backup?.smoke) {
    const checkReason = String(check.reason ?? '');
    const isInfra = /维护窗口|没有可用的模型网关凭据/.test(checkReason) || Boolean(toInfraFailure({ ok: false, error: checkReason }));
    return { ...base, kind: isInfra ? 'infra' : 'format', reason: verdict.reason, warnings: verdict.warnings };
  }
  if (primary?.configured && primary?.smoke && !primary.smoke.ok) {
    if (toInfraFailure(primary.smoke)) {
      // 主 key 临时故障(超时/5xx/key 或额度)时,check.mjs 仍会用同一真格式跑备用 key;备用 key 明确报格式类失败说明新版本格式已坏,须回滚。
      const backupFormatFail = Boolean(backup?.configured && backup?.smoke && !backup.smoke.ok && !toInfraFailure(backup.smoke));
      const reason = backupFormatFail ? (backup.smoke.error || verdict.reason) : verdict.reason;
      return { ...base, kind: backupFormatFail ? 'format' : 'infra', reason, warnings: verdict.warnings };
    }
    return { ...base, kind: 'format', reason: verdict.reason, warnings: verdict.warnings };
  }
  if (!primary?.configured && backup?.configured && backup?.smoke && !backup.smoke.ok) {
    return { ...base, kind: toInfraFailure(backup.smoke) ? 'infra' : 'format', reason: verdict.reason, warnings: verdict.warnings };
  }
  return { ...base, kind: 'infra', reason: verdict.reason, warnings: verdict.warnings };
}

function formatSmokeItem(item) {
  const name = ROLE_TEXT[item.role] ?? item.role;
  const runText = item.runId ? ` run ${item.runId}` : '';
  return item.kind === 'pass' ? `${name}${runText}` : `${name}:${item.reason}${runText ? `(${runText.trim()})` : ''}`;
}

// 汇总全部角色的冒烟结果:任一 format → rollback;无 format 但有 infra(或空) → alert(绝不回滚);全通过 → pass。
export function toSmokeDecision(items) {
  const list = Array.isArray(items) ? items : [];
  const failed = list.filter((i) => i.kind === 'format');
  const infra = list.filter((i) => i.kind === 'infra');
  if (failed.length) {
    return { action: 'rollback', items: list, failed, infra, reason: failed.map(formatSmokeItem).join('；') };
  }
  if (infra.length || list.length === 0) {
    return { action: 'alert', items: list, failed: [], infra, reason: infra.length ? infra.map(formatSmokeItem).join('；') : '没有冒烟结果' };
  }
  return { action: 'pass', items: list, failed: [], infra: [], reason: list.map(formatSmokeItem).join('、') };
}

// 换版 + 冒烟后的最终退出码与收尾文字。
export function toSmokeAutoUpdateFinish({ deployReason, current, log, smoke, rollback = null, consumers = '' }) {
  const withConsumers = (mainText) => (consumers.startsWith('issue 评估的发布')
    ? `${consumers}\n${mainText}`
    : [mainText, consumers].filter(Boolean).join('\n'));
  if (smoke.action === 'pass') {
    const detail = smoke.reason ? `（${smoke.reason}）` : '';
    return { code: 0, text: withConsumers(`已整组换上 ${deployReason}，核对员冒烟通过${detail}。日志 ${log}`) };
  }
  if (smoke.action === 'alert') {
    return { code: 1, text: withConsumers(`已整组换上 ${deployReason}，冒烟未完成（临时故障），未回滚（${smoke.reason}）。日志 ${log}`) };
  }
  if (rollback?.status === 0) {
    const logs = rollback.log && rollback.log !== log ? `${log}；回滚日志 ${rollback.log}` : log;
    return { code: 1, text: `换版本 ${deployReason} 冒烟失败，已退回 ${short(current)}（${smoke.reason}）。日志 ${logs}` };
  }
  const failLog = rollback?.log || log;
  const tail = rollback?.tail ? `\n${rollback.tail}` : '';
  if (rollback?.status === 2) {
    return { code: 2, text: `换版本 ${deployReason} 冒烟失败，自动回滚到 ${short(current)} 失败且前置审查保持停止，要人工处理（${smoke.reason}）。日志 ${failLog}${tail}` };
  }
  return { code: 2, text: `换版本 ${deployReason} 冒烟失败，自动回滚到 ${short(current)} 未完成，要人工处理（${smoke.reason}）。日志 ${failLog}${tail}` };
}

// Cindy 定时任务「仅运行脚本」模式的收尾帧:stdout 只能有这一行。
export function toCompleteFrame(resultText) {
  return `${JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: String(resultText).slice(0, RESULT_TEXT_MAX) })}\n`;
}

// tuple 已整组切到新版本之后,撤停点或 bootstrap 失败:新版本已上,不能再报成「线上仍是旧版」。
// switchedCount === stepCount 才算整组已切;没切或只切了一部分仍按旧口径(由调用方决定退回还是保持停止)。
export function toFinalizeFailure({ switchedCount, stepCount }) {
  if (switchedCount === stepCount && stepCount > 0) {
    return { code: 2, message: '新版本已上、前置审查停止、要人工处理' };
  }
  return { code: 1, message: '线上仍是旧版、前置照常' };
}

// 自动换版本根据 deploy-tuple 退出码写给维护者的那句话。exit 2 不再写「线上仍是旧版、前置照常」。
export function toAutoUpdateFinish(status, { reason, current, log, tail }) {
  if (status === 0) return { code: 0, text: `已整组换上 ${reason}。日志 ${log}` };
  if (status === 2) {
    return { code: 2, text: `换版本 ${reason} 失败,前置审查保持停止,要人工处理。日志 ${log}\n${tail}` };
  }
  return { code: 1, text: `换版本 ${reason} 没换成,线上仍是 ${short(current)},前置照常。日志 ${log}\n${tail}` };
}

export function toDeployLockText({ owner, pid, host, at, target, expiresAt }) {
  return `${JSON.stringify({ owner, pid, host, at, target, expiresAt })}\n`;
}

export function toLockExpiresAt(startMs, maxWaitMs, slackMs = DEPLOY_LOCK_SLACK_MS) {
  return new Date(startMs + maxWaitMs + slackMs).toISOString();
}

export function parseDeployLock(text) {
  try {
    const j = JSON.parse(text);
    if (!j || typeof j.owner !== 'string' || j.pid == null || typeof j.at !== 'string') return null;
    return j;
  } catch {
    return null;
  }
}

// 开始改 Mini / 线上之前拿锁。existing 是 Mini 上锁文件的 { exists, text }。
// 无人占用 acquire;文件已在(含过期)一律 blocked,不顶替。
export function toLockAcquire({ existing, now }) {
  if (!existing.exists) return { action: 'acquire' };
  const holder = parseDeployLock(existing.text);
  const exp = Date.parse(holder?.expiresAt);
  const expired = Boolean(holder && Number.isFinite(exp) && now > exp);
  const who = holder ? `${holder.owner}(pid ${holder.pid})` : '无法解析的占用者';
  const when = holder?.at ? `,at ${holder.at}` : '';
  const until = holder?.expiresAt ? `,expiresAt ${holder.expiresAt}` : '';
  return { action: 'blocked', reason: `部署锁被 ${who} 占用${when}${until}`, holder, expired };
}

export function isOwnLock(lock, lockText) {
  return Boolean(lockText) && lock.exists === true && lock.text === lockText;
}

// ln 成功,或回执丢失但锁内容与本次逐字相同:认回自己的锁。其它情况都不拿。
export function toLockKeep({ createdOk, existing, lockText }) {
  if (createdOk || isOwnLock(existing, lockText)) return { action: 'keep' };
  return { action: 'blocked' };
}

function lockHost(holder) {
  if (holder?.host) return holder.host;
  const m = String(holder?.owner ?? '').match(/:([^:]+)$/);
  return m ? m[1] : holder?.owner;
}

// ln 失败后的退出说明:谁、何时、expiresAt;过期也不顶替,只写人工删除办法。
export function toLockBlockedText(decision, { lockPath = DEPLOY_LOCK_PATH } = {}) {
  let text = `${decision.reason},不动 Mini 和线上状态`;
  if (decision.expired && decision.holder) {
    text += `。锁已过期，先在 ${lockHost(decision.holder)} 上按 pid ${decision.holder.pid} 确认原进程已结束，再删 ${lockPath} 后重跑`;
  }
  return text;
}

// 孤儿停点判定(PraiseZhu/Review-PR#205):换版本进程在「已写停点、还没切任何东西」时死掉,会留下 deploy-hold.json、
// deploy-tuple.lock、巡检 pause-until.json 三个文件,没人回收。只有同时满足下面全部条件才撤,其余一律不动:
//   锁持有进程确认已不存在(alive === false;查不了是 null,不撤)、找得到这次部署的记录且 switched 是空数组、
//   没合并过 PR、记录明确写着没 bootout 过前置、没动过 pause.json(那几种要人工核对,只报警)。
// lock 是解析后的锁内容(读不懂是 null),lockText 是锁原文,hold 是 { exists, text },alive 是 true / false / null,
// record 是这次部署的记录(找不到是 null)。返回 { action: none|keep|alert|revoke, reason };
// revoke 时 remove 写明要撤哪几样(停点只撤本次写的,巡检暂停只撤本次写的)。
export function toOrphanDecision({ lock, lockText, hold, alive, record }) {
  if (lockText == null) return { action: 'none', reason: '没有部署锁' };
  if (!lock) return { action: 'alert', reason: '部署锁读不懂,不能判断持有者是否还在,不撤任何东西' };
  const who = `${lock.owner}(pid ${lock.pid},${lockHost(lock)},at ${lock.at})`;
  if (alive === true) return { action: 'keep', reason: `部署锁持有进程仍在运行:${who}` };
  if (alive !== false) return { action: 'alert', reason: `查不到部署锁持有进程是否还在:${who},不撤任何东西` };
  const refuse = (why) => ({ action: 'alert', reason: `部署锁持有进程已不在:${who},但${why},不自动撤,要人工核对` });
  if (!record || record.lockText !== lockText) return refuse('找不到这次部署的记录,不能确认没有切过任何东西');
  if (!Array.isArray(record.switched)) return refuse('部署记录里 switched 读不懂');
  if (record.switched.length) return refuse(`已经切了 ${record.switched.join('、')}(switched 非空)`);
  if (record.merged) return refuse(`已合并 PR(${record.merged})`);
  // bootout 成功到「已 bootout」阶段落盘之间进程可能死掉,所以 deploy-tuple 在 bootout 之前先把 bootout 记成 pending 并落盘。
  // 只有明确是 'none' 才算没动过 launchd;pending、done、字段不存在(旧版本的记录)都不撤,前置审查任务可能已经停用,要人工补 bootstrap。
  if (record.bootout !== 'none' || (record.phases ?? []).some((p) => String(p?.name ?? '').includes('已 bootout'))) {
    return refuse(`可能已经 bootout 过前置审查(记录里 bootout=${JSON.stringify(record.bootout ?? null)}),要核对 launchd 并补 bootstrap`);
  }
  if (record.pauseWritten === true) return refuse('写过 pause.json(--stop pause)');
  // 巡检暂停按原文认(含 from 时间戳),不按原因里的提交前 7 位认;旧版本的记录没有原文,不撤。
  if (record.stopStarted === true && typeof record.monitorPauseText !== 'string') return refuse('部署记录里没有巡检暂停的原文');
  const removeHold = Boolean(record.holdText) && isOwnHold(hold ?? {}, record.holdText);
  return {
    action: 'revoke',
    reason: `部署锁持有进程已不在:${who},部署记录显示 switched 为空`,
    remove: { hold: removeHold, quiesced: removeHold, monitorPause: typeof record.monitorPauseText === 'string', lock: true },
  };
}

// 停点挂了多久。holdAtMs 是 deploy-hold.json 里 at 的毫秒数(读不懂是 NaN)。超过 thresholdMin 分钟(默认 60)就是 stale,
// 不论孤儿判定的结果。前置审查据此不再写心跳,让 Mini 之外的看门狗报警;巡检脚本用同一个函数报警(见 mivo/README.md「孤儿停点」)。
export const HOLD_STALE_MIN = 60;
export function toHoldAlert({ holdAtMs, now, thresholdMin = HOLD_STALE_MIN }) {
  if (!Number.isFinite(holdAtMs)) return { stale: true, ageMin: null, text: '部署停点 deploy-hold.json 没有可读的 at,当作已超时' };
  const ageMin = Math.floor((now - holdAtMs) / 60_000);
  return ageMin > thresholdMin
    ? { stale: true, ageMin, text: `部署停点已挂 ${ageMin} 分钟,超过 ${thresholdMin} 分钟,前置审查一直停着` }
    : { stale: false, ageMin, text: '' };
}

// Mini 上一条 ln:先写同目录临时文件(已有完整内容),再硬链接到锁文件名。目标已存在则失败。
export function toLinkLockScript(rel) {
  return [
    `f=${shQuote(rel)}`,
    `mkdir -p "$(dirname "$f")"`,
    `tmp="$f.tmp.$$.$RANDOM"`,
    `cat > "$tmp" || { rm -f "$tmp"; exit 2; }`,
    `if ln "$tmp" "$f"; then`,
    `  rm -f "$tmp"`,
    `  exit 0`,
    `fi`,
    `rm -f "$tmp"`,
    `exit 1`,
  ].join('\n');
}

// 回收者和释放命令共用的占位:锁文件名加这个后缀的硬链接,`ln` 建立,已存在就失败,同一时刻只有一方能持有。
export const DEPLOY_LOCK_CLAIM_SUFFIX = '.reclaim';

// 释放:先拿占位(和孤儿回收者同一个),占位在手再读锁内容,与 stdin 逐字相同才 rm,最后放掉占位;不同就不删、只告警。
// 为什么要占位:部署父进程被强杀后,它启动的这条释放命令可能还活着(已 cmp、还没 rm)。回收者只能确认父进程不在,
// 看不到这条命令;按路径检查再按路径 rm 之间有窗口,窗口里新部署拿到新锁,就会被误删。释放命令也走占位,
// 两方不能同时在手:回收者先到,释放命令等占位放掉(等不到就以退出码 3 报「锁文件还在」);释放命令先到,回收者看到占位报警,不动手。
export function toReleaseLockScript(rel) {
  return [
    `f=${shQuote(rel)}`,
    `claim="$f${DEPLOY_LOCK_CLAIM_SUFFIX}"`,
    `if [ ! -e "$f" ]; then exit 0; fi`,
    `n=0`,
    `until ln "$f" "$claim" 2>/dev/null; do`,
    `  if [ ! -e "$f" ]; then exit 0; fi`,
    `  n=$((n + 1))`,
    `  if [ "$n" -ge 50 ]; then echo "$claim 一直被占着,不释放" >&2; exit 3; fi`,
    `  sleep 0.1`,
    `done`,
    // 放掉占位的返回值也要传出去:锁已删而占位没删掉(退出码 4)不是释放成功,残留的占位会让之后的释放一直拿不到占位。
    `drop_claim() {`,
    `  rm -f "$claim" && return 0`,
    `  echo "占位 $claim 删除失败,残留,到 Mini 手动删" >&2`,
    `  return 1`,
    `}`,
    `if cmp -s "$f" -; then`,
    `  rc=0`,
    `  rm -f "$f" || rc=3`,
    `  drop_claim || { [ "$rc" -ne 0 ] || rc=4; }`,
    `  exit "$rc"`,
    `fi`,
    `echo "部署锁已不是本次的,不删" >&2`,
    `drop_claim || exit 4`,
    `exit 0`,
  ].join('\n');
}

// 释放只发一次:ssh 断线(255)时远端命令可能还活着、已 cmp 完还没 rm,重发会和它重叠,
// 让它在下一位拿锁后删掉别人的锁。不重发就没有这个窗口:它要么删掉自己的锁,要么锁留着等人工处理。
export const RELEASE_LOCK_RETRIES = 1;

export function toReleaseLockResult({ status, stderr }) {
  const text = String(stderr ?? '').trim();
  if (status === 0) return { ok: true, message: text };
  if (status === 3) return { ok: false, message: `释放失败，锁文件还在 ${DEPLOY_LOCK_PATH}${text ? `(${text})` : ''}` };
  if (status === 4) {
    return { ok: false, message: `部署锁已处理,但占位 ${DEPLOY_LOCK_PATH}${DEPLOY_LOCK_CLAIM_SUFFIX} 没删掉,残留:到 Mini 手动删掉它,否则之后的释放和回收都拿不到占位` };
  }
  if (status === 255) {
    return { ok: false, message: `释放部署锁结果未知(ssh 断线,不重发):到 Mini 看 ${DEPLOY_LOCK_PATH},内容还是本次的就删掉` };
  }
  return { ok: false, message: `释放部署锁失败(exit ${status}):${text.slice(0, 200)}` };
}

// save 抛错也要释放自己的锁:两个动作各自包起来,互不影响。
export function finalizeDeployError({ save, release }) {
  let saveError = null;
  let releaseError = null;
  try {
    release();
  } catch (error) {
    releaseError = error;
  }
  try {
    save();
  } catch (error) {
    saveError = error;
  }
  return { saveError, releaseError };
}

export function shouldTakeDeployLock({ preview, check }) {
  return !preview && !check;
}

// 收尾要不要 bootstrap:开始前 launchd 已是 absent(维护者停用)就保持停用;运行中或空闲的才重新加载。
export function shouldResumePrereview(stateAtStart) {
  if (stateAtStart === 'absent') return { resume: false, message: '开始前前置已停用,未重新加载' };
  return { resume: true };
}

// --preview 全程只读:新提交不在 Mini 检出里时只报告,不去 fetch。
export function toNewCommitCheck({ preview, hasCommit }) {
  if (hasCommit) return { action: 'ok' };
  if (preview) return { action: 'missing', message: 'Mini 尚未取到该提交' };
  return { action: 'fetch' };
}

// 目标落后 main 时只提示、不拒绝(拒绝会妨碍回滚)。messages 是 compare 接口里每个提交消息的第一行,按时间从旧到新。
// PR 号取两种写法:合并提交「Merge pull request #N」和 squash 提交标题末尾的「(#N)」;同一个 PR 只列一次。
// 其余提交只报个数:已合并 PR 分支上自带的提交也在里面,所以这个数偏多,提示里写明。
const prNumberOf = (message) => {
  const text = String(message ?? '');
  const found = /^Merge pull request #(\d+)/.exec(text)?.[1] ?? /\(#(\d+)\)\s*$/.exec(text)?.[1];
  return found ? Number(found) : null;
};

export function toMergedPrNumbers(messages) {
  const seen = new Set();
  for (const message of messages ?? []) {
    const pr = prNumberOf(message);
    if (pr !== null) seen.add(pr);
  }
  return [...seen];
}

// compare 接口一次最多返回 250 个提交(aheadBy 是真实总数):messages 比 aheadBy 少时,只有最早那部分被列出来。
export function toBehindMainNote({ status, aheadBy, messages }) {
  if (status !== 'ahead') return null;
  const listed = messages ?? [];
  const prs = toMergedPrNumbers(listed);
  const others = listed.filter((message) => prNumberOf(message) === null).length;
  const merged = prs.length ? `，没包含：${prs.map((n) => `#${n}`).join(' ')}` : '';
  const direct = others > 0 ? `${prs.length ? '；' : '，'}其中 ${others} 个不是合并提交（含已合并 PR 分支上自带的提交）` : '';
  const truncated = listed.length < aheadBy ? `；接口最多返回 250 个提交，只列出最早 ${listed.length} 个提交里的 PR，更新的没列全` : '';
  return `目标比 main 落后 ${aheadBy} 个提交${merged}${direct}${truncated}`;
}

// PR 的检查列表里,同一个检查(workflow + 名字)可能有多次运行:旧 payload 的重跑会留下失败记录,之后的新运行已经通过。
// 只看每个检查最新的那次(按 startedAt,状态检查按 createdAt)。还在排队的检查没有开始时间(null 或 0001-01-01):
// 当成最新的,不能当成最旧——否则旧的 SUCCESS 会盖住正在排队的新检查,后面 --admin 合并就绕过了没跑完的 CI。
export function toLatestChecks(rollup) {
  const latest = new Map();
  const at = (c) => {
    const ms = Date.parse(c.startedAt ?? c.createdAt ?? c.completedAt ?? '');
    return Number.isFinite(ms) && ms > 0 ? ms : Infinity;
  };
  for (const c of rollup ?? []) {
    const key = `${c.workflowName ?? ''}\u0000${c.name ?? c.context ?? ''}`;
    const prev = latest.get(key);
    if (!prev || at(c) >= at(prev)) latest.set(key, c);
  }
  return [...latest.values()];
}

// 派发前提:#161 之前由 approve-exec 的 dispatchPrerequisites 一并检查、与 trust 无关的 4 项(PraiseZhu/Review-PR#163)。
// 每个函数返回问题说明,没有问题返回 null;输入是 null / undefined 表示没读到,同样算问题。
export const RULES_PATH = LEGACY_PROFILE.paths.repoRules;
const WORKFLOW_MAX_BYTES = 1024 * 1024;

// review-pr.yml 只能由 workflow_dispatch 触发:任何事件触发器都会让 PR 内容绕过 Mini 前置审查直接启动服务器审查。
// 统一换行、补上末尾换行、去掉整行注释后取顶层 on: 块;块里必须有二级缩进的 workflow_dispatch:,
// 且二级缩进(恰好 2 个空格)上不能再有任何别的内容——事件键在 on: 块里只可能出现在这一层,所以带引号的键、键名与冒号间有空格、
// 显式 key(? x)、tag(!!str x)、anchor(&a x)、转义写法("\u0070ull_request")都会被一并拦住。认不出的写法(行内、flow)按不通过。
// 不做完整 YAML 解析:多行引号标量的续行恰好缩进 2 格时会误拦(方向是拦下换版本,不是放过),改成块标量或换缩进即可。
// 旧 dispatchPrerequisites 的正则只拦 [a-z_]+: 形式的键,上面这些写法都会漏过(Review-PR#163 的审查与 e2e 发现)。
export function toDispatchOnlyProblem(text) {
  if (typeof text !== 'string') return `读不到 ${WF_PATH} 的内容`;
  const bytes = Buffer.byteLength(text);
  if (!(bytes > 0 && bytes < WORKFLOW_MAX_BYTES)) return `${WF_PATH} 大小不对(${bytes} 字节)`;
  const normalized = text.replace(/\r\n?/g, '\n');
  const stripped = (normalized.endsWith('\n') ? normalized : `${normalized}\n`).replace(/^[ \t]*#.*$/gm, '');
  const triggers = stripped.match(/^on:\n((?:[ \t]+.*\n|\n)*)/m)?.[1] ?? '';
  if (!/^  workflow_dispatch:/m.test(triggers) || /^  (?!workflow_dispatch:)\S/m.test(triggers)) {
    return `${WF_PATH} 的触发器不是只有 workflow_dispatch`;
  }
  return null;
}

// api 是 GET repos/<repo>/actions/workflows/review-pr.yml 的返回。
export function toWorkflowRegistrationProblem(api) {
  if (api == null || typeof api !== 'object') return `读不到 ${WF_PATH} 在 GitHub Actions 里的登记`;
  if (api.path !== WF_PATH) return `GitHub Actions 里登记的 workflow 路径是 ${api.path},不是 ${WF_PATH}`;
  if (api.state !== 'active') return `${WF_PATH} 在 GitHub Actions 里的状态是 ${api.state},不是 active`;
  return null;
}

// api 是 GET repos/<repo>/contents/agent-use/docs/pr-rules.json?ref=main 的返回。
export function toRulesProblem(api, rulesPath = RULES_PATH) {
  if (api == null || typeof api !== 'object') return `读不到 main 上的 ${rulesPath}`;
  if (api.type !== 'file' || api.encoding !== 'base64' || typeof api.content !== 'string') return `main 上的 ${rulesPath} 不是可读的文件`;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(api.content, 'base64').toString('utf8'));
  } catch {
    return `main 上的 ${rulesPath} 不是合法 JSON`;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return `main 上的 ${rulesPath} 不是 JSON 对象`;
  return null;
}

// value 是仓库变量 MIVO_REVIEW_MODE 的值。
export function toReviewModeProblem(value) {
  if (value == null) return '读不到仓库变量 MIVO_REVIEW_MODE';
  const mode = String(value).trim();
  return mode === 'live' ? null : `仓库变量 MIVO_REVIEW_MODE 是 ${JSON.stringify(mode)},不是 live`;
}

export function toDispatchProblems({ workflowText, registration, rules, mode, rulesPath }) {
  return [toDispatchOnlyProblem(workflowText), toWorkflowRegistrationProblem(registration), toRulesProblem(rules, rulesPath), toReviewModeProblem(mode)]
    .filter(Boolean);
}
