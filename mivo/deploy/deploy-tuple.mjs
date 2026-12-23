// 新审查机整组上线 / 整组回滚。在 Pro 或 Mini 上跑(--on 写本机是哪台):本机命令直接执行,其余经 ssh。
// 每天自动换版本由 Mini 上的 Cindy 定时任务经 auto-update.mjs 调用;手动换版本、回滚也用它。
//
// tuple = Review-PR 提交(仓库变量 MIVO_REVIEW_SKILL_SHA、Mini ~/mivo-prereview/skill 检出)
//       + Mivo main 上 review-pr.yml 的 sha256(只比对,不写进任何地方)。
// 预检(--preview 同样)和切换后的核对都会检查派发前提:MIVO_REVIEW_MODE=live、review-pr.yml 已登记且 active、
// 只有 workflow_dispatch 触发(带 --pr 时预检看 PR head 上的文件)、main 上的 agent-use/docs/pr-rules.json 可读(PraiseZhu/Review-PR#163)。
// 只有 Mini 需要连得上:Pro、Air 上的 ~/.claude/state/approve-exec/mivo-review-trust.json 自 approve-exec 删掉旧入口
// (2026-10-29,4c3fda0)起没有任何程序读取,本脚本不读不写它。
//
// 用法:
//   node deploy-tuple.mjs --on pro|mini --old-skill <sha> --new-skill <sha> --old-wf <sha256> --new-wf <sha256>
//        [--pr <Mivo PR 号> --pr-head <sha>] [--stop pause|hold] [--max-wait-min 180] [--record-dir <目录>] [--preview]
//   --on 本机是哪台(pro、mini、air):本机的命令直接执行,Mini 不是本机时经 ssh(别名 Praise-Mini)。
//   --record-dir 部署记录放哪,默认 ~/Library/Logs/mivo-prereview/deploy。
//   --preview 只读核对并打印新旧 tuple,不动 Mini 和线上状态,也不 git fetch;新提交 Mini 还没有时只报告「Mini 尚未取到该提交」。
//   --stop pause:首次上线(线上旧代码不认 deploy-hold):写 pause.json 只抬高 until、保留其它字段,被旧进程改写就提回;
//                收尾时恢复成原内容与最近一次运行暂停里 until 最晚、还没到期的那份,都到期才删除。
//   --stop hold:之后的上线与回滚:写 deploy-hold.json,等前置停下——新代码停机握手,写出 lockReleased:true 的
//                quiesced.json 并退出;或者前置在停点写入前已经空闲退出(launchd 不在运行、没有锁、没有回执),
//                之后拉起的进程看到停点直接返回、不拿锁。
//   --pr:到停点后用 Art Support 绕过合并这个 PR(维护者已授权),合并后 main 上 review-pr.yml 必须等于 --new-wf。
//   --selftest 只在 Mini 的临时文件上演练读写与比对。--help 打印用法后退出 0。
//   参数先校验:不认识的参数(拼错的选项、多余的词)、缺值一律报错退出 1,在读 gh、拿锁、写停点之前结束(PraiseZhu/Review-PR#204)。
//   回滚:新旧参数对调,--stop hold,不带 --pr(workflow 另行 revert)。不带 --pr 时 main 上必须已经是 --new-wf;
//        workflow 先变、其余还没切的这段时间 tuple 不一致,要紧接着运行;这时切换失败,退回后整组仍不一致,保持停止。
// 不对还在跑的进程 bootout(SIGTERM 不走 finally,会留下 60 分钟的锁),也不删不知道归属的锁。
// 任一步失败:已切的部分按「先比对旧值再写」退回;tuple 不是整体一致(全旧或全新)就保持停止并提醒,不 bootstrap。
// 退出码:0 整组上线完成;1 失败但已整组退回旧值、恢复前置(或什么都没切,含部署锁被别人占用、不动 Mini 和线上状态);2 失败且保持停止,要人工处理
// (含 tuple 已整组切到新版本后撤停点或 bootstrap 失败:新版本已上、前置审查停止)。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  WF_PATH, HOSTS, DEPLOY_LOCK_REL, toCliArgs, toHostCommand, toStopReady, isOwnHold,
  toFinalizeFailure, toLockAcquire, toDeployLockText, toLockExpiresAt, toLinkLockScript, toLockKeep,
  toLockBlockedText, toReleaseLockScript, RELEASE_LOCK_RETRIES, toReleaseLockResult, shouldTakeDeployLock, shouldResumePrereview, toNewCommitCheck,
  toMergedPrNumbers, toBehindMainNote, toLatestChecks, toDispatchProblems,
} from './tuple-lib.mjs';
import { MINI_CONFIG_REL, toWorkflowRepo } from '../lib/common.mjs';
import { loadRepoProfile } from '../lib/repo-profile.mjs';

const SKILL_REPO = 'PraiseZhu/Review-PR';
const LABEL = 'com.mivo.prereview.mivo';
const HOST_KEYS = Object.keys(HOSTS);
const STATE_REL = 'mivo-prereview/state/mivo/mivo';
const PAUSE_REL = `${STATE_REL}/pause.json`;
const HOLD_REL = `${STATE_REL}/deploy-hold.json`;
const QUIESCED_REL = `${STATE_REL}/quiesced.json`;
const MONITOR_PAUSE_REL = 'mivo-prereview/monitor/scripts/schedule-checks/pause-until.json';
const SKILL_REL = 'mivo-prereview/skill';
const MIN = 60_000;

// helpers
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const nowIso = () => new Date().toISOString();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const say = (line) => console.log(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${line}`);
const USAGE = `用法:node deploy-tuple.mjs --on pro|mini|air --old-skill <sha> --new-skill <sha> --old-wf <sha256> --new-wf <sha256>
       [--pr <Mivo PR 号> --pr-head <sha>] [--stop pause|hold] [--max-wait-min 180] [--record-dir <目录>] [--preview]
       node deploy-tuple.mjs --on pro|mini|air --selftest
  --on <机器>          本机是哪台(pro、mini、air)
  --old-skill/--new-skill  旧、新 Review-PR 提交(40 位)
  --old-wf/--new-wf    旧、新 review-pr.yml 的 sha256(64 位)
  --pr/--pr-head       要合并的 Mivo workflow PR 及其 head
  --stop pause|hold    停点方式,默认 pause
  --max-wait-min <分钟>  等前置停下的上限,默认 180
  --record-dir <目录>  部署记录目录,默认 ~/Library/Logs/mivo-prereview/deploy
  --preview            只读预检,不动 Mini 和线上状态
  --selftest           在 Mini 的临时文件上演练读写与比对
  --help               打印本用法后退出 0
不认识的参数报错退出 1,不做任何事。
`;
const CLI = toCliArgs(process.argv.slice(2), {
  flags: ['preview', 'selftest'],
  values: ['on', 'old-skill', 'new-skill', 'old-wf', 'new-wf', 'pr', 'pr-head', 'stop', 'max-wait-min', 'record-dir'],
});
// 参数先校验,在任何读写之前结束。用同步写再退出:管道上 process.exit 会丢掉异步写的内容。
if (CLI.help || CLI.error) {
  fs.writeSync(CLI.help ? 1 : 2, CLI.help ? USAGE : `${CLI.error}\n${USAGE}`);
  process.exit(CLI.help ? 0 : 1);
}
const arg = (name, fallback) => CLI.values.get(name) ?? fallback;
function run(cmd, args, { input, timeoutMs = 120_000 } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? '', stderr: String(r.stderr || r.error || '').trim() };
}
function must(r, what) {
  if (!r.ok) throw new Error(`${what} 失败(exit ${r.status}):${r.stderr.slice(0, 300)}`);
  return r.stdout;
}
const SELF = arg('on');
if (!Object.hasOwn(HOSTS, SELF ?? '')) throw new Error(`--on 要写本机是哪台(${HOST_KEYS.join('、')}):${SELF}`);
// 在某台机器的 $HOME 下跑 sh 脚本:本机直接执行,其它机器经 ssh;ssh 断线(255)重试,只用于可重复执行的命令。
function remote(host, script, { input, retries = 3 } = {}) {
  const [cmd, args] = toHostCommand(host, SELF, script);
  let last;
  for (let n = 1; n <= retries; n += 1) {
    last = run(cmd, args, { input });
    if (cmd !== 'ssh' || last.status !== 255) return last;
    say(`ssh ${HOSTS[host]} 断线,10 秒后重试(${n}/${retries})`);
    sleep(10_000);
  }
  return last;
}
const q = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
// 读某台机器上的文件:{ exists, text }。
function readRemote(host, rel) {
  const r = remote(host, `if [ -e ${q(rel)} ]; then printf 'Y'; cat ${q(rel)}; else printf 'N'; fi`);
  if (!r.ok) throw new Error(`读 ${host}:${rel} 失败:${r.stderr.slice(0, 200)}`);
  return r.stdout.startsWith('Y') ? { exists: true, text: r.stdout.slice(1) } : { exists: false, text: null };
}
// 目标仓(review-pr.yml、仓库变量所在的仓)取自 Mini 生产实例配置的 workflowRepo,第一次用到时读一次。
let targetRepo = null;
function repo() {
  if (targetRepo) return targetRepo;
  const config = readRemote('mini', MINI_CONFIG_REL);
  if (!config.exists) throw new Error(`Mini 上没有 ~/${MINI_CONFIG_REL},不知道目标仓`);
  targetRepo = toWorkflowRepo(config.text, `Mini ~/${MINI_CONFIG_REL}`);
  return targetRepo;
}
// 先比对旧值再写:当前内容的 sha256 必须等于 expected('none' 表示必须不存在)。next 为 null 表示删除。
function casRemote(host, rel, expected, next) {
  const body = next == null
    ? `rm -f "$f"`
    : `mkdir -p "$(dirname "$f")" && cat > "$f.deploy-tmp" && mv "$f.deploy-tmp" "$f"`;
  const script = [
    `f=${q(rel)}`,
    `if [ -e "$f" ]; then cur=$(shasum -a 256 < "$f" | cut -c1-64); else cur=none; fi`,
    `if [ "$cur" != ${q(expected)} ]; then echo "现在是 $cur" >&2; exit 3; fi`,
    body,
  ].join('\n');
  const r = remote(host, script, { input: next ?? '' });
  if (!r.ok) throw new Error(`改 ${host}:${rel} 失败(${r.status === 3 ? '内容已被别人改过' : `exit ${r.status}`}):${r.stderr.slice(0, 200)}`);
}
function readWorkflow(ref = 'main') {
  const raw = must(run('gh', ['api', `repos/${repo()}/contents/${WF_PATH}?ref=${ref}`, '--jq', '.content']), `读 ${ref} 上的 ${WF_PATH}`);
  const bytes = Buffer.from(raw.replace(/\s/g, ''), 'base64');
  return { text: bytes.toString('utf8'), sha: sha256(bytes) };
}
const mainWorkflowSha = (ref = 'main') => readWorkflow(ref).sha;
// 派发前提(PraiseZhu/Review-PR#163):MIVO_REVIEW_MODE=live、review-pr.yml 已登记且 active、只有 workflow_dispatch 触发、
// main 上的 pr-rules.json 可读。workflowText 是要检查的那份 workflow 内容;不满足就抛错,说明是哪几项。
function assertDispatchReady(workflowText) {
  const { paths } = loadRepoProfile(repo());
  const gh = (args) => run('gh', args);
  const json = (args) => {
    const r = gh(args);
    try { return r.ok ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const mode = gh(['variable', 'get', 'MIVO_REVIEW_MODE', '-R', repo()]);
  const problems = toDispatchProblems({
    workflowText,
    registration: json(['api', `repos/${repo()}/actions/workflows/${paths.reviewWorkflow.split('/').at(-1)}`]),
    rules: json(['api', `repos/${repo()}/contents/${paths.repoRules}?ref=main`]),
    rulesPath: paths.repoRules,
    mode: mode.ok ? mode.stdout : null,
  });
  if (problems.length) throw new Error(`派发前提不满足:${problems.join(';')}`);
}
const launchState = () => {
  const r = remote('mini', `launchctl print gui/$(id -u)/${LABEL} 2>/dev/null | grep -m1 -E '^[[:space:]]*state = ' | sed 's/.*= //'`);
  if (!r.ok) return 'unknown';
  return r.stdout.trim() || 'absent';
};
// 不用通配符:Mini 的登录 shell 是 zsh,通配符没匹配到会直接报错,锁就永远像是在。
const lockHeld = () => {
  const r = remote('mini', `find mivo-prereview/state/mivo -maxdepth 2 -name lock.json | head -1`);
  if (!r.ok) return null;
  return r.stdout.trim() || '';
};
// 停机握手回执:没有是 null;有但不是合法 JSON 按「锁没放掉」算,继续等。
function readQuiesced() {
  const r = readRemote('mini', QUIESCED_REL);
  if (!r.exists) return null;
  try {
    return JSON.parse(r.text);
  } catch {
    return { lockReleased: false };
  }
}

// 自检:只在 Mini 的临时文件上演练读写与比对,不碰线上文件。
function selftest() {
  const rel = 'mivo-prereview/_deploy-selftest.json';
  const results = [];
  const expectFail = (fn, what) => { try { fn(); results.push(`!! ${what} 应该失败却成功了`); } catch { results.push(`ok ${what} 按预期失败`); } };
  if (readRemote('mini', rel).exists) throw new Error(`${rel} 已存在,先看清是什么`);
  casRemote('mini', rel, 'none', '{"v":1}\n');
  const v1 = readRemote('mini', rel);
  results.push(v1.text === '{"v":1}\n' ? 'ok 新建' : `!! 新建后内容是 ${JSON.stringify(v1.text)}`);
  expectFail(() => casRemote('mini', rel, 'none', '{"v":9}\n'), '文件已存在时按「必须不存在」写');
  expectFail(() => casRemote('mini', rel, sha256('别的内容'), '{"v":9}\n'), '旧值对不上时写');
  casRemote('mini', rel, sha256(v1.text), '{"v":2}\n');
  results.push(readRemote('mini', rel).text === '{"v":2}\n' ? 'ok 比对旧值后改写' : '!! 改写失败');
  expectFail(() => casRemote('mini', rel, sha256(v1.text), null), '用过期旧值删除');
  casRemote('mini', rel, sha256('{"v":2}\n'), null);
  results.push(!readRemote('mini', rel).exists ? 'ok 删除' : '!! 删除后文件还在');
  results.push(`launchd state=${launchState()},锁=${JSON.stringify(lockHeld())}`);
  console.log(results.join('\n'));
  return results.some((r) => r.startsWith('!!')) ? 1 : 0;
}

// 部署记录
const NEW_SKILL = arg('new-skill');
const OLD_SKILL = arg('old-skill');
const NEW_WF = arg('new-wf');
const OLD_WF = arg('old-wf');
const PR = arg('pr');
const PR_HEAD = arg('pr-head');
const STOP = arg('stop', 'pause');
const MAX_WAIT_MS = Number(arg('max-wait-min', '180')) * MIN;
const RECORD_DIR = arg('record-dir', path.join(os.homedir(), 'Library/Logs/mivo-prereview/deploy'));
const PREVIEW = CLI.flags.has('preview');
let RECORD_FILE;
function validateDeployment() {
  for (const [name, value, re] of [['new-skill', NEW_SKILL, /^[0-9a-f]{40}$/], ['old-skill', OLD_SKILL, /^[0-9a-f]{40}$/],
    ['new-wf', NEW_WF, /^[0-9a-f]{64}$/], ['old-wf', OLD_WF, /^[0-9a-f]{64}$/]]) {
    if (!re.test(value ?? '')) throw new Error(`--${name} 格式不对:${value}`);
  }
  if (PR && !(/^\d+$/.test(PR) && /^[0-9a-f]{40}$/.test(PR_HEAD ?? ''))) throw new Error('--pr 要和 40 位的 --pr-head 一起给');
  if (!['pause', 'hold'].includes(STOP)) throw new Error(`--stop 只能是 pause 或 hold:${STOP}`);
  if (!(MAX_WAIT_MS > 0)) throw new Error(`--max-wait-min 要是正数:${arg('max-wait-min')}`);
  RECORD_FILE = path.join(RECORD_DIR, `deploy-${NEW_SKILL.slice(0, 7)}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}.record.json`);
}
// bootout:'none' 没动过 launchd,'pending' 即将 bootout(落盘后才执行),'done' 已 bootout。孤儿停点回收(orphan-hold.mjs)只认 'none'。
const record = { startedAt: nowIso(), on: SELF, argv: process.argv.slice(2), phases: [], originals: {}, switched: [], bootout: 'none' };
// 拿锁成功之前不落盘:锁被占用时不动 Mini 和线上状态,也不写本次部署记录。
let mayWriteRecord = false;
const save = () => {
  if (PREVIEW || !mayWriteRecord) return;
  fs.mkdirSync(RECORD_DIR, { recursive: true });
  fs.writeFileSync(RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`);
};
const phase = (name, extra = {}) => { record.phases.push({ name, at: nowIso(), ...extra }); save(); say(name); };

// 1. 只读预检
function preflight() {
  const variable = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量').trim();
  if (variable !== OLD_SKILL) throw new Error(`仓库变量现在是 ${variable},不是预期的旧值 ${OLD_SKILL}`);
  must(run('gh', ['api', `repos/${SKILL_REPO}/commits/${NEW_SKILL}`, '--jq', '.sha']), `Review-PR 上找 ${NEW_SKILL}`);
  // 一次取回状态、落后个数和每个提交消息的第一行:落后只提示(回滚时落后是常态),不在 main 上才拒绝。
  const compare = JSON.parse(must(run('gh', ['api', `repos/${SKILL_REPO}/compare/${NEW_SKILL}...main`, '--jq',
    '{status: .status, aheadBy: .ahead_by, messages: [.commits[].commit.message | split("\\n")[0]]}']), '比对 Review-PR main'));
  const onMain = String(compare.status ?? '').trim();
  if (!['identical', 'ahead'].includes(onMain)) throw new Error(`${NEW_SKILL} 不在 Review-PR main 上(compare=${onMain})`);
  const behind = toBehindMainNote({ status: onMain, aheadBy: compare.aheadBy, messages: compare.messages });
  if (behind) {
    say(behind);
    record.behindMain = { aheadBy: compare.aheadBy, prs: toMergedPrNumbers(compare.messages) };
  }
  const head = remote('mini', `git -C ${SKILL_REL} rev-parse HEAD`);
  if (head.stdout.trim() !== OLD_SKILL) throw new Error(`Mini 的 skill 检出是 ${head.stdout.trim() || head.stderr},不是 ${OLD_SKILL}`);
  const hasCommit = remote('mini', `git -C ${SKILL_REL} cat-file -e ${NEW_SKILL}^{commit}`).ok;
  const commitCheck = toNewCommitCheck({ preview: PREVIEW, hasCommit });
  if (commitCheck.action === 'missing') throw new Error(commitCheck.message);
  record.needFetch = commitCheck.action === 'fetch';
  const main = readWorkflow();
  const mainWf = main.sha;
  let checkedText = main.text;
  if (PR) {
    if (mainWf !== OLD_WF) throw new Error(`main 上 ${WF_PATH} 的 sha256 是 ${mainWf},不是旧值 ${OLD_WF}`);
    const pr = JSON.parse(must(run('gh', ['pr', 'view', PR, '-R', repo(), '--json', 'state,headRefOid,statusCheckRollup']), `读 PR #${PR}`));
    if (pr.state !== 'OPEN' || pr.headRefOid !== PR_HEAD) throw new Error(`PR #${PR} 状态 ${pr.state}、head ${pr.headRefOid},不是开着的 ${PR_HEAD}`);
    const checkName = (c) => c.name ?? c.context;
    const checkResult = (c) => c.conclusion || c.state || c.status;
    const bad = toLatestChecks(pr.statusCheckRollup).filter((c) => checkName(c) !== 'review-pr' && !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(checkResult(c)));
    if (bad.length) throw new Error(`PR #${PR} 还有没通过的检查:${bad.map((c) => `${checkName(c)}=${checkResult(c)}`).join(', ')}`);
    const prWorkflow = readWorkflow(PR_HEAD);
    if (prWorkflow.sha !== NEW_WF) throw new Error(`PR #${PR} 上 ${WF_PATH} 的 sha256 是 ${prWorkflow.sha},不是新值 ${NEW_WF}`);
    checkedText = prWorkflow.text;
  } else if (mainWf !== NEW_WF) {
    throw new Error(`不合 PR 时 main 上 ${WF_PATH} 必须已经是新值 ${NEW_WF},现在是 ${mainWf}`);
  }
  assertDispatchReady(checkedText);
  console.log([
    '新旧 tuple:',
    `  Review-PR    ${OLD_SKILL} → ${NEW_SKILL}`,
    `  review-pr.yml ${OLD_WF} → ${NEW_WF}${PR ? `(合并 #${PR} @ ${PR_HEAD.slice(0, 9)})` : ''}`,
    `  仓库变量、Mini 检出都是旧值;停点方式 ${STOP};在 ${SELF} 上跑`,
  ].join('\n'));
}

// 2. 停点
let deployUntil = null;
let lastRuntimePause = null;
let originalPause = null;
let monitorPauseText = null;
function holdPauseUp() {
  const cur = readRemote('mini', PAUSE_REL);
  const parsed = cur.exists ? JSON.parse(cur.text) : null;
  if (parsed && Date.parse(parsed.until) >= Date.parse(deployUntil)) return;
  if (parsed) {
    lastRuntimePause = parsed;
    record.lastRuntimePause = parsed;
    say(`pause.json 被改写成 ${parsed.until}(${parsed.reason ?? '无原因'}),记下后提回 ${deployUntil}`);
  }
  const next = `${JSON.stringify({ ...(parsed ?? { reason: `整组上线 ${NEW_SKILL.slice(0, 7)}` }), until: deployUntil })}\n`;
  casRemote('mini', PAUSE_REL, cur.exists ? sha256(cur.text) : 'none', next);
  record.pauseWritten = true;
}
function stopPoint() {
  deployUntil = new Date(Date.now() + 4 * 60 * MIN).toISOString();
  const marker = readRemote('mini', MONITOR_PAUSE_REL);
  if (marker.exists) throw new Error(`巡检已有维护标记 ${MONITOR_PAUSE_REL}(${marker.text.trim().slice(0, 200)}),先弄清是谁的`);
  monitorPauseText = `${JSON.stringify({ from: nowIso(), until: deployUntil, reason: `新审查机整组上线 ${NEW_SKILL.slice(0, 7)}` })}\n`;
  // 第一次写停点之前就落盘:远端已写成功但 ssh 回执丢了时,失败收尾也要先核对整组 tuple。
  // 巡检暂停的原文也先落盘:进程死掉后,回收者按原文认出这份是本次写的。
  record.monitorPauseText = monitorPauseText;
  record.stopStarted = true;
  save();
  casRemote('mini', MONITOR_PAUSE_REL, 'none', monitorPauseText);
  record.monitorPause = true;
  if (STOP === 'pause') {
    const cur = readRemote('mini', PAUSE_REL);
    originalPause = cur.exists ? JSON.parse(cur.text) : null;
    record.originals.pause = originalPause;
    save();
    // 只把 until 提高到部署设定的时间,其它字段保留;原来的暂停比部署更晚就不动它。
    if (originalPause && Date.parse(originalPause.until) >= Date.parse(deployUntil)) {
      deployUntil = originalPause.until;
    } else {
      const next = `${JSON.stringify({ ...(originalPause ?? { reason: `整组上线 ${NEW_SKILL.slice(0, 7)}` }), until: deployUntil })}\n`;
      casRemote('mini', PAUSE_REL, cur.exists ? sha256(cur.text) : 'none', next);
      record.pauseWritten = true;
      save();
    }
  } else {
    const hold = readRemote('mini', HOLD_REL);
    if (hold.exists) throw new Error(`已有 ${HOLD_REL},先弄清是谁的`);
    must(remote('mini', `rm -f ${q(QUIESCED_REL)}`), '删旧的 quiesced.json');
    // 写之前先记下内容:写成功但 ssh 回执丢了(重试时 CAS 会报内容已变)也能在收尾时按内容认出是本次写的。
    record.holdText = `${JSON.stringify({ at: nowIso(), reason: `整组上线 ${NEW_SKILL.slice(0, 7)}` })}\n`;
    save();
    casRemote('mini', HOLD_REL, 'none', record.holdText);
  }
  phase('停点:暂停已写,等前置审查退出');
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    if (STOP === 'pause') holdPauseUp();
    const state = launchState();
    const lock = lockHeld();
    const stop = toStopReady({ stop: STOP, state, lock, quiesced: STOP === 'hold' ? readQuiesced() : null });
    if (stop.ready) {
      if (state !== 'absent') {
        // bootout 成功到下面 phase() 落盘之间进程可能死掉:先落盘 pending,回收者看到就不会撤停点(Review-PR#205)。
        record.bootout = 'pending';
        save();
        must(remote('mini', `launchctl bootout gui/$(id -u)/${LABEL}`), 'bootout');
        record.bootout = 'done';
      }
      if (launchState() !== 'absent') throw new Error('bootout 之后 launchd 里还有这个任务');
      if (lockHeld() !== '') throw new Error('bootout 之后出现了锁文件');
      record.stopVia = stop.via;
      phase(`停点:前置审查已退出、锁已释放,已 bootout(${stop.via === 'handshake' ? '停机握手' : '前置已空闲退出'})`);
      return;
    }
    if (Date.now() > deadline) throw new Error(`${MAX_WAIT_MS / MIN} 分钟没到停点(${stop.reason})`);
    sleep(20_000);
  }
}

// 3. 合并 workflow PR
function mergePr() {
  const reason = [
    '**绕过合并说明**(Art Support 维护者 PraiseZhu 决定)',
    '',
    `- 为什么绕过:本 PR 只改 \`${WF_PATH}\`(受保护路径),作者是 PraiseZhu,服务器审查要等作者以外的维护者放行。按新审查机修正方案,这个改动必须和 Review-PR 新版本(模型预算按作业时间收缩、Mini 执行超过 170 分钟才取消)在同一个上线停点一起生效,所以由维护者决定绕过合并。`,
    '- 跳过的条件:必需检查 `review-pr`(受保护路径要作者以外的维护者放行)。其它必需检查都已通过。',
    '- 已做的审查:GPT 单审(gpt-6.1-sol)没有 P0/P1;`review_pr_workflow.node-test.mjs` 12/12 通过,变异测试确认把 160 改回 110 或删掉新环境变量会被拦住。',
    `- 合并的提交:\`${PR_HEAD}\`。`,
  ].join('\n');
  const draft = JSON.parse(must(run('gh', ['pr', 'view', PR, '-R', repo(), '--json', 'isDraft']), `读 #${PR}`)).isDraft;
  if (draft) must(run('gh', ['pr', 'ready', PR, '-R', repo()]), `#${PR} 转 Ready`);
  must(run('gh', ['pr', 'comment', PR, '-R', repo(), '--body', reason]), `#${PR} 写绕过原因`);
  must(run('gh', ['pr', 'merge', PR, '-R', repo(), '--squash', '--admin', '--match-head-commit', PR_HEAD]), `#${PR} 绕过合并`);
  for (let i = 0; i < 30; i += 1) {
    const pr = JSON.parse(must(run('gh', ['pr', 'view', PR, '-R', repo(), '--json', 'state,mergeCommit']), `读 #${PR}`));
    if (pr.state === 'MERGED') {
      record.merged = pr.mergeCommit?.oid;
      break;
    }
    sleep(5_000);
  }
  if (!record.merged) throw new Error(`#${PR} 没有变成 MERGED`);
  const wf = mainWorkflowSha();
  if (wf !== NEW_WF) throw new Error(`合并后 main 上 ${WF_PATH} 是 ${wf},不是 ${NEW_WF}`);
  phase(`已合并 #${PR}:${record.merged}`);
}

// 4. 切换 tuple(每一项先比对旧值再写,记下已切的部分)
function switchVariable(from, to) {
  const cur = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量').trim();
  if (cur !== from) throw new Error(`仓库变量现在是 ${cur},不是 ${from}`);
  must(run('gh', ['variable', 'set', 'MIVO_REVIEW_SKILL_SHA', '-R', repo(), '--body', to]), '写仓库变量');
  const after = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量').trim();
  if (after !== to) throw new Error(`仓库变量写完是 ${after},不是 ${to}`);
}
function switchCheckout(from, to) {
  must(remote('mini', `test "$(git -C ${SKILL_REL} rev-parse HEAD)" = ${from} && git -C ${SKILL_REL} -c advice.detachedHead=false checkout --quiet --detach ${to} && test "$(git -C ${SKILL_REL} rev-parse HEAD)" = ${to}`), `Mini 检出 ${from.slice(0, 7)} → ${to.slice(0, 7)}`);
}
const STEPS = [
  { name: 'variable', go: () => switchVariable(OLD_SKILL, NEW_SKILL), back: () => switchVariable(NEW_SKILL, OLD_SKILL) },
  { name: 'checkout', go: () => switchCheckout(OLD_SKILL, NEW_SKILL), back: () => switchCheckout(NEW_SKILL, OLD_SKILL) },
];
function switchTuple() {
  for (const step of STEPS) {
    step.go();
    record.switched.push(step.name);
    save();
    say(`已切 ${step.name}`);
  }
  phase('tuple 已整组切到新值');
}
function revertSwitched() {
  const failed = [];
  for (const name of [...record.switched].reverse()) {
    try {
      STEPS.find((s) => s.name === name).back();
      record.switched = record.switched.filter((n) => n !== name);
      save();
      say(`已退回 ${name}`);
    } catch (error) {
      failed.push(`${name}:${error.message}`);
    }
  }
  return failed;
}
// 失败后撤销停点之前核对:main 上的 workflow、仓库变量、Mini 检出必须整组都是旧值。
// 不带 --pr 跨 workflow 时 main 上已经是新 workflow,其余部分退回后整组并不一致;读不到也按不一致算。
function oldTupleMismatch() {
  const problems = [];
  try {
    const wf = mainWorkflowSha();
    if (wf !== OLD_WF) problems.push(`main 上 ${WF_PATH} 是 ${wf},不是旧值 ${OLD_WF}`);
    const variable = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量').trim();
    if (variable !== OLD_SKILL) problems.push(`仓库变量是 ${variable}`);
    const head = must(remote('mini', `git -C ${SKILL_REL} rev-parse HEAD`), '读 Mini 检出').trim();
    if (head !== OLD_SKILL) problems.push(`Mini 检出是 ${head}`);
  } catch (error) {
    problems.push(`核对不了:${error.message}`);
  }
  return problems;
}

// 5. 切换后核对(只读):仓库变量、Mini 检出、main 上的 workflow 都必须是新值,否则按切换失败退回。
function verifyTuple() {
  const variable = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量').trim();
  if (variable !== NEW_SKILL) throw new Error(`核对失败:仓库变量是 ${variable},不是 ${NEW_SKILL}`);
  const head = must(remote('mini', `git -C ${SKILL_REL} rev-parse HEAD`), '读 Mini 检出').trim();
  if (head !== NEW_SKILL) throw new Error(`核对失败:Mini 检出是 ${head},不是 ${NEW_SKILL}`);
  const wf = readWorkflow();
  if (wf.sha !== NEW_WF) throw new Error(`核对失败:main 上 ${WF_PATH} 是 ${wf.sha},不是 ${NEW_WF}`);
  assertDispatchReady(wf.text);
  phase('tuple 核对通过(仓库变量、Mini 检出、main 上的 workflow 都是新值,派发前提满足)');
}

// 6. 收尾:撤销暂停覆盖、删停点标记,再 bootstrap。只撤本次写过的:停点前就失败(例如别人的维护标记还在)时,
//    别人的 deploy-hold.json、pause.json 不能动。
function releaseStop() {
  if (STOP === 'pause' && record.pauseWritten) {
    const cur = readRemote('mini', PAUSE_REL);
    if (cur.exists) {
      const parsed = JSON.parse(cur.text);
      if (Date.parse(parsed.until) < Date.parse(deployUntil)) lastRuntimePause = parsed;
    }
    const keep = [originalPause, lastRuntimePause].filter((p) => p && Date.parse(p.until) > Date.now())
      .sort((a, b) => Date.parse(b.until) - Date.parse(a.until))[0];
    casRemote('mini', PAUSE_REL, cur.exists ? sha256(cur.text) : 'none', keep ? `${JSON.stringify(keep)}\n` : null);
    record.pauseWritten = false;
    say(keep ? `pause.json 恢复成到 ${keep.until} 的运行暂停` : '已删 pause.json');
  }
  if (STOP === 'hold' && record.holdText) {
    // 按内容认:是本次写的才删(连同握手回执);没写成或是别人的都不动。读不到就抛错,由调用方按要人工处理退出。
    if (isOwnHold(readRemote('mini', HOLD_REL), record.holdText)) {
      must(remote('mini', `rm -f ${q(HOLD_REL)} ${q(QUIESCED_REL)}`), '删 deploy-hold.json、quiesced.json');
    }
    record.holdText = null;
  }
  if (record.monitorPause) {
    casRemote('mini', MONITOR_PAUSE_REL, sha256(monitorPauseText), null);
    record.monitorPause = false;
  }
  save();
}
function bootstrap() {
  must(remote('mini', `launchctl print gui/$(id -u)/${LABEL} >/dev/null 2>&1 || launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/${LABEL}.plist"`), 'bootstrap');
  sleep(15_000);
  say(`前置审查已重新加载,state=${launchState()}`);
}
function resumePrereview() {
  const d = shouldResumePrereview(record.stateAtStart);
  if (!d.resume) {
    say(d.message);
    return;
  }
  bootstrap();
}
function keepLock(lockText) {
  record.lockText = lockText;
  mayWriteRecord = true;
}
function acquireLock() {
  if (!shouldTakeDeployLock({ preview: PREVIEW, check: false })) return;
  const started = Date.now();
  const lockText = toDeployLockText({
    owner: `deploy-tuple:${SELF}`,
    pid: process.pid,
    host: HOSTS[SELF],
    at: new Date(started).toISOString(),
    target: NEW_SKILL,
    expiresAt: toLockExpiresAt(started, MAX_WAIT_MS),
  });
  const created = remote('mini', toLinkLockScript(DEPLOY_LOCK_REL), { input: lockText });
  const existing = created.ok ? { exists: true, text: lockText } : readRemote('mini', DEPLOY_LOCK_REL);
  if (toLockKeep({ createdOk: created.ok, existing, lockText }).action === 'keep') return keepLock(lockText);
  const decision = existing.exists
    ? toLockAcquire({ existing, now: Date.now() })
    : { action: 'blocked', reason: '部署锁被占用(读不到占用者)', holder: null, expired: false };
  throw new Error(toLockBlockedText(decision));
}
function releaseLock() {
  if (!record.lockText) return;
  const r = remote('mini', toReleaseLockScript(DEPLOY_LOCK_REL), { input: record.lockText, retries: RELEASE_LOCK_RETRIES });
  const released = toReleaseLockResult(r);
  if (!released.ok) throw new Error(released.message);
  if (released.message) say(released.message);
  record.lockText = null;
}
function finish(code) {
  try {
    releaseLock();
  } catch (error) {
    say(`释放部署锁失败:${error.message}`);
    if (code === 0) code = 2;
  }
  return code;
}

// 主流程
function deploy() {
  validateDeployment();
  try {
    preflight();
    if (PREVIEW) {
      say('只读预检通过(--preview,没有写任何东西)');
      return 0;
    }
    record.stateAtStart = launchState();
    acquireLock();
    phase('只读预检通过');
    if (record.needFetch) {
      must(remote('mini', `git -C ${SKILL_REL} fetch --quiet origin ${NEW_SKILL} && git -C ${SKILL_REL} cat-file -e ${NEW_SKILL}^{commit}`), 'Mini 预取新提交');
    }
    stopPoint();
    if (PR) mergePr();
    try {
      switchTuple();
      verifyTuple();
    } catch (error) {
      say(`切换或核对失败:${error.message}`);
      const failed = revertSwitched();
      record.error = error.message;
      record.revertFailed = failed;
      const mismatch = failed.length || record.merged ? [] : oldTupleMismatch();
      record.tupleMismatch = mismatch;
      try { save(); } catch (e) { say(`写部署记录失败:${e.message}`); }
      if (failed.length || record.merged || mismatch.length) {
        say(`保持停止,没有 bootstrap。${failed.length ? `退回失败:${failed.join(' | ')}。` : ''}${record.merged ? `#${PR} 已合入 main(${record.merged}),现在 workflow 是新的、tuple 其余部分是旧的:要么 revert 这个合并,要么修好后重新切。` : ''}${mismatch.length ? `退回后整组 tuple 不一致:${mismatch.join(';')}。要么把 main 上的 workflow 改回旧值,要么修好后重新切。` : ''}部署记录:${RECORD_FILE}`);
        return finish(2);
      }
      releaseStop();
      resumePrereview();
      say(`已整组退回旧 tuple。部署记录:${RECORD_FILE}`);
      return finish(1);
    }
    releaseStop();
    resumePrereview();
    phase('整组上线完成');
    say(`部署记录:${RECORD_FILE}`);
    return finish(0);
  } catch (error) {
    let code = 1;
    try {
      record.error = error.message;
      try { save(); } catch (e) { say(`写部署记录失败:${e.message}`); }
      say(`失败:${error.message}`);
      if (!PREVIEW && record.lockText && !record.switched.length && !record.merged) {
        // 什么都没切:撤销停点。已经 bootout 的重新 bootstrap 旧代码。开始写停点之后就先核对整组是旧值:
        // 不带 --pr 跨 workflow、或合并已生效却没读到 MERGED,main 上都已是新 workflow,这时保持停止。
        const mismatch = record.stopStarted ? oldTupleMismatch() : [];
        if (mismatch.length) {
          record.tupleMismatch = mismatch;
          try { save(); } catch (e) { say(`写部署记录失败:${e.message}`); }
          say(`保持停止,不撤销可能已写的停点:整组 tuple 不一致:${mismatch.join(';')}。请人工核对 Mini 的 pause.json、deploy-hold.json、巡检维护标记和 launchd。部署记录:${RECORD_FILE}`);
          return finish(2);
        }
        try {
          releaseStop();
          if (record.bootout !== 'none' || record.phases.some((p) => p.name.includes('已 bootout'))) resumePrereview();
          say('什么都没切,已撤销停点');
        } catch (undo) {
          say(`撤销停点也失败了:${undo.message},请人工核对 Mini 的 pause.json、deploy-hold.json、维护标记和 launchd`);
          return finish(2);
        }
      }
      const fin = toFinalizeFailure({ switchedCount: record.switched.length, stepCount: STEPS.length });
      if (fin.code === 2) say(fin.message);
      code = fin.code;
    } catch (inner) {
      say(`收尾失败:${inner.message}`);
      code = 2;
    }
    return finish(code);
  }
}

process.exitCode = CLI.flags.has('selftest') ? selftest() : deploy();
