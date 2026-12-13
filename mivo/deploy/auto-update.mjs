// 每天在运维时间把本仓 main 整组换上(Mini 上的 Cindy 定时任务调用,见 mivo/README.md「每天自动换版本」)。
//
// 用法(在 Mini 上):
//   node auto-update.mjs --check           只读判断:已是最新、CI 还没出结果 exit 2(定时任务跳过本轮);要换或要人看
//                                         exit 0;查不了 exit 1。检查完整成功时最后打印 CINDY_PRECHECK_OK。
//   node auto-update.mjs [--cindy-script]  要换就调 deploy-tuple.mjs --on mini --stop hold 整组换上(停点最多等 40 分钟);
//                                         换好后在 06:00–07:00 维护窗口结束后对核对员和主审各跑一次服务器冒烟;
//                                         格式类失败整组退回上一版,临时故障不回滚只报警。
//                                         --cindy-script 时 stdout 只有一行 cindy-script/1 收尾帧,过程写日志。
//   node auto-update.mjs --smoke-only      不换版本,只对当前线上版本的核对员和主审各跑一次服务器冒烟。
//   [--log-dir <目录>]                     日志与部署记录目录,默认 ~/Library/Logs/mivo-prereview/deploy。
//   --help                                打印用法后退出 0。不认识的参数(拼错的选项、多余的词)报错退出 1,什么都不做、不读 gh。
// 执行模式在判断要不要换之前,先回收上一个换版本进程死后留下的孤儿停点和部署锁(PraiseZhu/Review-PR#205,规则见 orphan-hold.mjs)。
// 整组换好且没有因冒烟失败回滚时,跑新检出里的 issue-agent-consumers.mjs 同步 issue-agent 的放行版本哈希(PraiseZhu/Review-PR#165),结果写进收尾那句话。
// 执行模式退出码:0 换好了且冒烟通过、已是最新或今天先不换;1 不能自动换(要人看)、没换成但线上仍是旧版本、冒烟失败已退回上一版、或冒烟临时故障未回滚;
// 2 换失败或回滚未完成且前置可能保持停止,要人工处理。--check 不调 deploy-tuple,不拿锁。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  WF_PATH, toCliArgs, toUpdateDecision, toCheckExit, toCompleteFrame, toDeployArgs, toRollbackArgs,
  toAutoUpdateFinish, msUntilBusinessWindow, classifySmokeItem, toSmokeDecision, toSmokeAutoUpdateFinish,
} from './tuple-lib.mjs';
import { reconcileOrphanHold } from './orphan-hold.mjs';
import { toConsumerStepNote } from './issue-agent-consumers.mjs';
import { MINI_CONFIG_REL, toWorkflowRepo } from '../lib/common.mjs';
import { loadFeatures } from '../lib/verify.mjs';
import { toEffectiveRoles, ROLE_TEXT } from '../lib/model-switch.mjs';
import { readVariables, serverCheck } from '../models/switch.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_REPO = 'PraiseZhu/Review-PR';
const MAX_WAIT_MIN = 40;
const SMOKE_ROLES = ['verifier', 'primary'];
const USAGE = `用法:node auto-update.mjs [--check | --cindy-script | --smoke-only] [--log-dir <目录>]
  --check            只读判断要不要换(exit 0 要换或要人看,2 跳过本轮,1 查不了);完整成功时最后打印 CINDY_PRECHECK_OK
  --cindy-script     执行换版本,stdout 只有一行 cindy-script/1 收尾帧,过程写日志
  --smoke-only       不换版本,只对当前线上版本的核对员和主审各跑一次服务器冒烟
  --log-dir <目录>   日志与部署记录目录,默认 ~/Library/Logs/mivo-prereview/deploy
  --help             打印本用法后退出 0
不带 --check、--cindy-script 和 --smoke-only 直接执行换版本。不认识的参数报错退出 1,不做任何事。
`;

function ghRouterEnv(home, baseEnv) {
  const routerBin = path.join(home, 'mivo-gh-router/praisebuild/bin');
  if (!fs.existsSync(path.join(routerBin, 'gh'))) return baseEnv;
  const currentPath = String(baseEnv.PATH ?? '');
  if (currentPath.split(path.delimiter).includes(routerBin)) return baseEnv;
  return { ...baseEnv, PATH: `${routerBin}${path.delimiter}${currentPath}` };
}

/**
 * 换版本主流程(可注入 spawnImpl / sleepFn / now 做离线单元测试)。
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function runAutoUpdate({
  argv = process.argv.slice(2),
  env = process.env,
  home = os.homedir(),
  spawnImpl = spawnSync,
  sleepFn = sleep,
  now = () => new Date(),
  pollMs,
} = {}) {
  const cli = toCliArgs(argv, { flags: ['check', 'cindy-script', 'smoke-only'], values: ['log-dir'] });
  if (cli.help) return { code: 0, stdout: USAGE, stderr: '' };
  if (cli.error) return { code: 1, stdout: '', stderr: `${cli.error}\n${USAGE}` };

  const CHECK = cli.flags.has('check');
  const CINDY = cli.flags.has('cindy-script');
  const SMOKE_ONLY = cli.flags.has('smoke-only');
  const LOG_DIR = cli.values.get('log-dir') ?? path.join(home, 'Library/Logs/mivo-prereview/deploy');
  const SKILL_DIR = path.join(home, 'mivo-prereview/skill');
  const ghEnv = ghRouterEnv(home, env);

  const run = (cmd, args, { useRouter = false } = {}) => {
    const opts = { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...(useRouter ? { env: ghEnv } : {}) };
    const r = spawnImpl(cmd, args, opts);
    return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? '', stderr: String(r.stderr || r.error || '').trim() };
  };
  const must = (r, what) => {
    if (!r.ok) throw new Error(`${what} 失败(exit ${r.status}):${r.stderr.slice(0, 300)}`);
    return r.stdout.trim();
  };
  const finish = (code, text) => (code === 0
    ? { code: 0, stdout: CINDY ? toCompleteFrame(text) : `${text}\n`, stderr: '' }
    : { code, stdout: '', stderr: `${text}\n` });

  let targetRepo = null;
  const repo = () => {
    if (targetRepo) return targetRepo;
    const file = path.join(home, MINI_CONFIG_REL);
    if (!fs.existsSync(file)) throw new Error(`没有 ~/${MINI_CONFIG_REL},不知道目标仓`);
    targetRepo = toWorkflowRepo(fs.readFileSync(file, 'utf8'), `~/${MINI_CONFIG_REL}`);
    return targetRepo;
  };

  const inspect = () => {
    const current = must(run('gh', ['variable', 'get', 'MIVO_REVIEW_SKILL_SHA', '-R', repo()]), '读仓库变量 MIVO_REVIEW_SKILL_SHA');
    const checkout = must(run('git', ['-C', SKILL_DIR, 'rev-parse', 'HEAD']), `读 ${SKILL_DIR} 的检出`);
    const target = must(run('gh', ['api', `repos/${SKILL_REPO}/commits/main`, '--jq', '.sha']), '读 Review-PR main');
    if (checkout !== current || target === current) {
      return { current, target, decision: toUpdateDecision({ current, checkout, target, compare: null, checks: [] }) };
    }
    const compare = must(run('gh', ['api', `repos/${SKILL_REPO}/compare/${current}...${target}`, '--jq', '.status']), '比对线上提交和 main');
    const checks = JSON.parse(must(run('gh', ['api', `repos/${SKILL_REPO}/commits/${target}/check-runs?per_page=100`,
      '--jq', '[.check_runs[] | {name, status, conclusion}]']), '读 main 的 CI'));
    return { current, target, decision: toUpdateDecision({ current, checkout, target, compare, checks }) };
  };

  const mainWorkflowSha = () => {
    const raw = must(run('gh', ['api', `repos/${repo()}/contents/${WF_PATH}?ref=main`, '--jq', '.content']), `读 ${repo()} main 上的 ${WF_PATH}`);
    return createHash('sha256').update(Buffer.from(raw.replace(/\s/g, ''), 'base64')).digest('hex');
  };

  const runTuple = (args, prefix = 'auto-update') => {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const log = path.join(LOG_DIR, `${prefix}-${now().toISOString().replace(/[:.]/g, '').slice(0, 15)}.log`);
    const fd = fs.openSync(log, 'a');
    const r = spawnImpl(process.execPath, [path.join(HERE, 'deploy-tuple.mjs'), ...args], { stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-3).join('\n');
    return { status: r.status ?? 1, log, tail: r.error ? `${r.error.message}\n${tail}` : tail };
  };

  const syncIssueAgentConsumers = () => {
    const script = path.join(SKILL_DIR, 'mivo/deploy/issue-agent-consumers.mjs');
    if (!fs.existsSync(script)) return '';
    return toConsumerStepNote(spawnImpl(process.execPath, [script, '--skill-dir', SKILL_DIR], { encoding: 'utf8', timeout: 60_000 }));
  };

  const reclaimOrphan = () => {
    try {
      const r = reconcileOrphanHold({ dir: path.join(home, 'mivo-prereview/state/mivo/mivo') });
      if (r.action === 'revoke') return `已撤掉孤儿停点:${r.reason}(撤掉 ${r.removed.map((f) => path.basename(f)).join('、')})。`;
      if (r.action === 'alert') return `发现孤儿停点但不能自动撤:${r.reason}。`;
    } catch (error) {
      return `回收孤儿停点失败:${error.message}。`;
    }
    return '';
  };

  const runPostDeploySmoke = async (logFile) => {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const appendLog = (line) => fs.appendFileSync(logFile, `${now().toISOString()} [smoke] ${line}\n`);
    const waitMs = msUntilBusinessWindow(now());
    if (waitMs > 0) {
      appendLog(`当前在 06:00–07:00 维护窗口内,等待 ${Math.ceil(waitMs / 1000)} 秒至窗口结束后执行冒烟`);
      await sleepFn(waitMs);
    }
    const runGh = (args) => run('gh', args, { useRouter: true });
    let variables;
    try {
      variables = readVariables(repo(), { runGh });
    } catch (error) {
      appendLog(`读取仓库变量失败:${error.message}`);
      return toSmokeDecision([{ role: 'verifier', model: '', effort: '', runId: null, kind: 'infra', reason: error.message, warnings: [] }]);
    }
    const featuresFile = path.join(SKILL_DIR, 'mivo/config/review-features.json');
    const verifierDef = loadFeatures(featuresFile).verify;
    const effective = toEffectiveRoles(variables, verifierDef);
    const items = [];
    for (const role of SMOKE_ROLES) {
      const cfg = effective[role];
      if (!cfg?.model || !cfg?.effort) {
        const msg = `${ROLE_TEXT[role]}没有配置模型或档位`;
        appendLog(msg);
        items.push({ role, model: cfg?.model ?? '', effort: cfg?.effort ?? '', runId: null, kind: 'infra', reason: msg, warnings: [] });
        continue;
      }
      const requestId = `au-${role}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      appendLog(`开始 ${ROLE_TEXT[role]} 冒烟:${cfg.model} / ${cfg.effort} (request ${requestId})`);
      const checked = await serverCheck({
        repo: repo(), role, model: cfg.model, effort: cfg.effort, requestId,
        log: appendLog, runGh, sleepFn, ...(pollMs !== undefined ? { pollMs } : {}),
      });
      if (checked.check) {
        const checkPath = path.join(LOG_DIR, `smoke-${role}-${requestId}.check.json`);
        fs.writeFileSync(checkPath, `${JSON.stringify(checked.check, null, 2)}\n`);
        appendLog(`${ROLE_TEXT[role]} check.json 已保存:${checkPath}`);
      }
      const classified = classifySmokeItem({
        role, model: cfg.model, effort: cfg.effort, requestId,
        check: checked.check, runId: checked.runId, error: checked.error,
      });
      appendLog(`${ROLE_TEXT[role]} 冒烟结论:${classified.kind} — ${classified.reason}${classified.runId ? ` (run ${classified.runId})` : ''}`);
      items.push(classified);
    }
    return toSmokeDecision(items);
  };

  if (SMOKE_ONLY) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const log = path.join(LOG_DIR, `auto-update-smoke-${now().toISOString().replace(/[:.]/g, '').slice(0, 15)}.log`);
    let smoke;
    try {
      repo();
      smoke = await runPostDeploySmoke(log);
    } catch (error) {
      return finish(1, `冒烟执行失败:${error.message}`);
    }
    if (smoke.action === 'pass') return finish(0, `核对员冒烟通过（${smoke.reason}）。日志 ${log}`);
    if (smoke.action === 'alert') return finish(1, `冒烟未完成（临时故障），未回滚（${smoke.reason}）。日志 ${log}`);
    return finish(1, `冒烟失败（${smoke.reason}）。日志 ${log}`);
  }

  const orphan = CHECK ? '' : reclaimOrphan();
  const note = (text) => (orphan ? `${orphan}${text}` : text);
  let found;
  try {
    found = inspect();
  } catch (error) {
    return finish(1, note(`查不了线上或 main 的状态:${error.message}`));
  }
  const { current, target, decision } = found;
  if (CHECK) {
    return { code: toCheckExit(decision), stdout: `${decision.reason}\nCINDY_PRECHECK_OK\n`, stderr: '' };
  }
  if (decision.action === 'blocked') return finish(1, note(`今天不自动换:${decision.reason}`));
  if (decision.action !== 'update') return finish(0, note(`今天不换:${decision.reason}`));

  let wf;
  try {
    wf = mainWorkflowSha();
  } catch (error) {
    return finish(1, note(`查不了线上 workflow 状态:${error.message}`));
  }
  const result = runTuple(toDeployArgs({ current, target, wf, recordDir: LOG_DIR, maxWaitMin: MAX_WAIT_MIN }), 'auto-update');
  const done = toAutoUpdateFinish(result.status ?? 1, { reason: decision.reason, current, log: result.log, tail: result.tail });
  if (done.code !== 0) return finish(done.code, note(done.text));

  const smoke = await runPostDeploySmoke(result.log);
  if (smoke.action === 'rollback') {
    const rollback = runTuple(toRollbackArgs({ current, target, wf, recordDir: LOG_DIR, maxWaitMin: MAX_WAIT_MIN }), 'auto-update-rollback');
    const out = toSmokeAutoUpdateFinish({ deployReason: decision.reason, current, log: result.log, smoke, rollback });
    return finish(out.code, note(out.text));
  }
  const consumers = syncIssueAgentConsumers();
  const out = toSmokeAutoUpdateFinish({ deployReason: decision.reason, current, log: result.log, smoke, consumers });
  return finish(out.code, note(out.text));
}

// 写完结果只设退出码、不调 process.exit:macOS 上 stdout 是管道时写入是异步的,提前退出会丢掉收尾帧。
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runAutoUpdate().then(({ code, stdout, stderr }) => {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`自动换版本异常:${error.message}\n`);
    process.exitCode = 1;
  });
}
