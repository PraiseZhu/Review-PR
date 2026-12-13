// auto-update.mjs 的命令行行为:临时 HOME 里放一个假的 skill 检出,PATH 最前面放 gh 替身,按场景文件回答。
// 不覆盖真正换版本那一步(要 ssh、launchctl),那一步由 deploy-tuple.mjs --selftest 和上线核对兜住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DEPLOY_LOCK_REL, HOSTS, toDeployLockText } from './tuple-lib.mjs';
import { RECORD_DIR_REL } from './orphan-hold.mjs';
import { runAutoUpdate } from './auto-update.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-update.mjs');
const B = 'b'.repeat(40);
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'));
const a = process.argv.slice(2).join(' ');
const out = (v) => process.stdout.write(String(v) + '\\n');
if (s.fail) { process.stderr.write('HTTP 502: Bad Gateway'); process.exit(1); }
if (a.startsWith('variable get MIVO_REVIEW_SKILL_SHA -R ' + s.repo)) out(s.variable);
else if (a.includes('/check-runs')) out(JSON.stringify(s.checks));
else if (a.includes('/compare/')) out(s.compare);
else if (a.startsWith('api repos/PraiseZhu/Review-PR/commits/main ')) out(s.main);
else { process.stderr.write('gh 替身没准备这个调用: ' + a); process.exit(1); }
`;

// helpers
// 场景的 repo 写进临时 HOME 的 Mini 实例配置(workflowRepo),gh 替身只回答这个仓;noMiniConfig 时不建配置文件。
function setup(t, toScenarioFor, prepare = () => {}) {
  const toScenario = (head) => ({ repo: 'xindong/mivo-canvas-plugin', ...toScenarioFor(head) });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mivo-auto-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skill = path.join(root, 'home/mivo-prereview/skill');
  fs.mkdirSync(skill, { recursive: true });
  const git = (...args) => spawnSync('git', ['-C', skill, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  assert.match(head, /^[0-9a-f]{40}$/);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  const scenario = toScenario(head);
  fs.writeFileSync(path.join(root, 'scenario.json'), JSON.stringify(scenario));
  if (!scenario.noMiniConfig) {
    fs.mkdirSync(path.join(root, 'home/mivo-prereview/config'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home/mivo-prereview/config/mivo.json'), JSON.stringify({ instance: 'mivo', targetRepo: scenario.repo, workflowRepo: scenario.repo }));
  }
  prepare(root);
  const env = { ...process.env, HOME: path.join(root, 'home'), PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_GH_SCENARIO: path.join(root, 'scenario.json') };
  return (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
}
const ok = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });

test('已是最新:前置检查跳过本轮(exit 2),检查完整成功时打印 CINDY_PRECHECK_OK', (t) => {
  const run = setup(t, (head) => ({ variable: head, main: head }));
  const r = run('--check');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /已是最新/);
  assert.match(r.stdout, /^CINDY_PRECHECK_OK$/m);
});

test('换仓:读的是 Mini 实例配置 workflowRepo 指向的仓;没有配置文件就报「查不了」(exit 1)', (t) => {
  // gh 替身只回答 acme/mivo-next 的仓库变量:还读旧仓就会失败
  const moved = setup(t, (head) => ({ repo: 'acme/mivo-next', variable: head, main: head }));
  const r = moved('--check');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /已是最新/);
  const missing = setup(t, (head) => ({ noMiniConfig: true, variable: head, main: head }));
  const m = missing('--check');
  assert.equal(m.status, 1);
  assert.match(m.stderr, /查不了线上或 main 的状态:没有 ~\/mivo-prereview\/config\/mivo\.json,不知道目标仓/);
  assert.doesNotMatch(m.stdout, /CINDY_PRECHECK_OK/);
});

test('有新版本且 CI 全部成功:前置检查放行(exit 0)', (t) => {
  const run = setup(t, (head) => ({ variable: head, main: B, compare: 'ahead', checks: [ok('node-test'), ok('personal-ci', 'skipped')] }));
  const r = run('--check');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /→ bbbbbbb/);
  assert.match(r.stdout, /^CINDY_PRECHECK_OK$/m);
});

test('main 的 CI 还没跑完:前置检查跳过本轮,执行模式也只报「今天不换」', (t) => {
  const run = setup(t, (head) => ({ variable: head, main: B, compare: 'ahead', checks: [{ name: 'node-test', status: 'queued', conclusion: null }] }));
  const check = run('--check');
  assert.equal(check.status, 2, check.stderr);
  assert.match(check.stdout, /还没跑完/);
  const exec = run('--cindy-script');
  assert.equal(exec.status, 0, exec.stderr);
  assert.match(JSON.parse(exec.stdout).resultText, /今天不换.*还没跑完/);
});

test('Mini 检出和仓库变量不一致:前置检查放行,执行那一轮报错退出,stdout 不写东西', (t) => {
  const run = setup(t, () => ({ variable: 'a'.repeat(40), main: B }));
  const check = run('--check');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /不一致/);
  const exec = run('--cindy-script');
  assert.equal(exec.status, 1);
  assert.equal(exec.stdout, '');
  assert.match(exec.stderr, /今天不自动换.*不一致/);
});

test('main 的 CI 没过或不是线上的后续提交:执行那一轮报错退出', (t) => {
  const failed = setup(t, (head) => ({ variable: head, main: B, compare: 'ahead', checks: [ok('node-test', 'failure')] }));
  const r = failed('--cindy-script');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /CI 没过:node-test=failure/);
  const diverged = setup(t, (head) => ({ variable: head, main: B, compare: 'diverged', checks: [ok('node-test')] }));
  assert.match(diverged('--cindy-script').stderr, /不是线上/);
});

test('读不到 GitHub:前置检查 exit 1,不打印 CINDY_PRECHECK_OK', (t) => {
  const run = setup(t, () => ({ fail: true }));
  const r = run('--check');
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /CINDY_PRECHECK_OK/);
  assert.match(r.stderr, /查不了.*HTTP 502/);
});

test('执行模式已是最新:stdout 只有一行 cindy-script/1 收尾帧', (t) => {
  const run = setup(t, (head) => ({ variable: head, main: head }));
  const r = run('--cindy-script');
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const frame = JSON.parse(lines[0]);
  assert.equal(frame.protocol, 'cindy-script/1');
  assert.equal(frame.type, 'complete');
  assert.match(frame.resultText, /今天不换:已是最新/);
});

// 孤儿停点(PraiseZhu/Review-PR#205):执行模式在判断要不要换之前,先撤掉已死换版本进程留下的停点和锁。
function plantOrphan(root, { switched }) {
  const home = path.join(root, 'home');
  const lockText = toDeployLockText({ owner: 'deploy-tuple:mini', pid: 99999999, host: HOSTS.mini, at: '2026-11-06T07:43:00.000Z', target: B, expiresAt: '2026-11-06T10:13:00.000Z' });
  const holdText = '{"at":"2026-11-06T07:44:00.000Z","reason":"整组上线 bbbbbbb"}\n';
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  put(path.join(home, DEPLOY_LOCK_REL), lockText);
  put(path.join(home, path.dirname(DEPLOY_LOCK_REL), 'deploy-hold.json'), holdText);
  put(path.join(home, RECORD_DIR_REL, 'deploy-bbbbbbb-20261106T0743.record.json'), JSON.stringify({ lockText, holdText, switched, phases: [], bootout: 'none' }));
  return { lock: path.join(home, DEPLOY_LOCK_REL), hold: path.join(home, path.dirname(DEPLOY_LOCK_REL), 'deploy-hold.json') };
}

test('孤儿停点:持有进程已不在、switched 为空,执行模式撤掉停点和锁并在结果里写明', (t) => {
  let planted;
  const run = setup(t, (head) => ({ variable: head, main: head }), (r) => { planted = plantOrphan(r, { switched: [] }); });
  const r = run('--cindy-script');
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).resultText, /已撤掉孤儿停点.*pid 99999999.*deploy-hold\.json.*deploy-tuple\.lock.*今天不换/);
  assert.equal(fs.existsSync(planted.hold), false);
  assert.equal(fs.existsSync(planted.lock), false);
});

test('孤儿停点:switched 非空时一个文件都不撤,只在结果里报警;--check 不碰', (t) => {
  let planted;
  const run = setup(t, (head) => ({ variable: head, main: head }), (r) => { planted = plantOrphan(r, { switched: ['variable'] }); });
  const r = run('--cindy-script');
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).resultText, /发现孤儿停点但不能自动撤.*switched 非空/);
  assert.equal(fs.existsSync(planted.hold), true);
  assert.equal(fs.existsSync(planted.lock), true);
  assert.equal(run('--check').status, 2);
  assert.equal(fs.existsSync(planted.hold), true);
});

test('孤儿停点:不认识的参数和 --help 在回收之前就结束,一个文件都不动', (t) => {
  let planted;
  const run = setup(t, (head) => ({ variable: head, main: head }), (r) => { planted = plantOrphan(r, { switched: [] }); });
  const bad = run('--cindy-scrpit');
  assert.equal(bad.status, 1);
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.equal(fs.existsSync(planted.hold), true);
  assert.equal(fs.existsSync(planted.lock), true);
});

// SC2: 注入子进程覆盖换版后冒烟三种结果(通过 / 格式类失败回滚 / 临时故障不回滚)与维护窗口等待。
function setupInjectedSmoke(t, { smokeByRole, rollbackStatus = 0, clock = '2026-12-13T04:00:00.000Z' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mivo-auto-update-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const logDir = path.join(root, 'logs');
  const repo = 'xindong/cindy-mivo-plugin';
  const current = 'a'.repeat(40);
  const target = 'b'.repeat(40);
  fs.mkdirSync(path.join(home, 'mivo-prereview/config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mivo-prereview/config/mivo.json'), JSON.stringify({ instance: 'mivo', targetRepo: repo, workflowRepo: repo }));
  fs.mkdirSync(path.join(home, 'mivo-prereview/skill/mivo/config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mivo-prereview/skill/mivo/config/review-features.json'), JSON.stringify({
    verify: { mode: 'enforce', model: 'openai/gpt-6.1-sol', effort: 'medium', tiers: ['standard', 'heavy'], maxFindings: 3, perCallTimeoutMin: 15, budgetMin: 20 },
  }));
  fs.mkdirSync(path.join(home, 'mivo-prereview/skill/mivo/deploy'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mivo-prereview/skill/mivo/deploy/issue-agent-consumers.mjs'), '// stub\n');

  const tupleCalls = [];
  const consumerCalls = [];
  const dispatched = [];
  const sleeps = [];
  let nextRunId = 7000;
  const runsByReq = new Map();

  const vars = {
    MIVO_REVIEW_ROLE_PRIMARY: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash', effort: 'max' }),
    MIVO_REVIEW_ROLE_VERIFIER: JSON.stringify({ model: 'openai/gpt-6.2-sol', effort: 'medium' }),
  };

  const spawnImpl = (cmd, args) => {
    if (cmd === process.execPath && String(args[0] ?? '').endsWith('deploy-tuple.mjs')) {
      tupleCalls.push(args.slice(1));
      const isRollback = tupleCalls.length > 1;
      return { status: isRollback ? rollbackStatus : 0, stdout: '', stderr: '' };
    }
    if (cmd === process.execPath && String(args[0] ?? '').endsWith('issue-agent-consumers.mjs')) {
      consumerCalls.push(args);
      return { status: 0, stdout: JSON.stringify({ action: 'unchanged' }), stderr: '' };
    }
    if (cmd === 'git') return { status: 0, stdout: `${current}\n`, stderr: '' };
    if (cmd === 'gh') {
      const joined = args.join(' ');
      if (joined.startsWith(`variable get MIVO_REVIEW_SKILL_SHA -R ${repo}`)) return { status: 0, stdout: `${current}\n`, stderr: '' };
      if (joined.startsWith('api repos/PraiseZhu/Review-PR/commits/main ')) return { status: 0, stdout: `${target}\n`, stderr: '' };
      if (joined.includes('/compare/')) return { status: 0, stdout: 'ahead\n', stderr: '' };
      if (joined.includes('/check-runs')) return { status: 0, stdout: JSON.stringify([ok('node-test')]), stderr: '' };
      if (joined.includes('/contents/.github/workflows/review-pr.yml')) {
        return { status: 0, stdout: `${Buffer.from('name: review-pr\n').toString('base64')}\n`, stderr: '' };
      }
      if (args[0] === 'api' && args[1].includes('/actions/variables')) {
        return { status: 0, stdout: `${Object.entries(vars).map((e) => JSON.stringify(e)).join('\n')}\n`, stderr: '' };
      }
      if (args[0] === 'api' && args[1].includes('/actions/workflows/review-model-check.yml')) {
        return { status: 0, stdout: 'active\n', stderr: '' };
      }
      if (args[0] === 'workflow' && args[1] === 'run') {
        const fields = Object.fromEntries(args.flatMap((a, i) => (a === '-f' ? [args[i + 1].split('=')] : [])));
        dispatched.push(fields);
        nextRunId += 1;
        runsByReq.set(fields.request_id, { runId: nextRunId, fields });
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'run' && args[1] === 'list') {
        const list = [...runsByReq.entries()].map(([reqId, r]) => ({ databaseId: r.runId, displayTitle: `review-model-check ${r.fields.role} ${reqId}` }));
        return { status: 0, stdout: JSON.stringify(list), stderr: '' };
      }
      if (args[0] === 'run' && args[1] === 'view') {
        return { status: 0, stdout: JSON.stringify({ status: 'completed', conclusion: 'success' }), stderr: '' };
      }
      if (args[0] === 'run' && args[1] === 'download') {
        const name = args[args.indexOf('-n') + 1];
        const outDir = args[args.indexOf('-D') + 1];
        const reqId = name.replace(/^review-model-check-/, '');
        const rec = runsByReq.get(reqId);
        const smoke = smokeByRole[rec.fields.role];
        const check = {
          version: 1, requestId: reqId, role: rec.fields.role, model: rec.fields.model, effort: rec.fields.effort,
          ok: smoke.ok === true, reason: smoke.ok ? '验证通过' : smoke.error,
          keys: { primary: { configured: true, models: { ok: true, present: true }, smoke }, backup: { configured: false } },
        };
        fs.writeFileSync(path.join(outDir, 'check.json'), JSON.stringify(check));
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    throw new Error(`未预期的子进程调用: ${cmd} ${args.join(' ')}`);
  };

  return {
    current, target, logDir, tupleCalls, consumerCalls, dispatched, sleeps,
    run: (argv = ['--cindy-script', '--log-dir', logDir]) => runAutoUpdate({
      argv, home, spawnImpl, pollMs: 1,
      sleepFn: async (ms) => { sleeps.push(ms); },
      now: () => new Date(clock),
    }),
  };
}

test('SC2 换版后冒烟全部通过:维护窗口内先等至 07:00 后跑核对员与主审冒烟,退出码 0 且含「核对员冒烟通过」', async (t) => {
  // 北京时间 06:34:00 (UTC 22:34:00)
  const fx = setupInjectedSmoke(t, {
    clock: '2026-12-12T22:34:00.000Z',
    smokeByRole: { verifier: { ok: true, error: null, keyFailure: null }, primary: { ok: true, error: null, keyFailure: null } },
  });
  const r = await fx.run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fx.sleeps[0], 26 * 60_000 + 5_000, '06:34 须先等到 07:00:05 维护窗口结束再跑冒烟');
  assert.equal(fx.tupleCalls.length, 1, '通过时不调用回滚');
  assert.deepEqual(fx.dispatched.map((d) => [d.role, d.model, d.effort]), [
    ['verifier', 'openai/gpt-6.2-sol', 'medium'],
    ['primary', 'deepseek/deepseek-v4.1-flash', 'max'],
  ]);
  assert.equal(fx.consumerCalls.length, 1);
  const frame = JSON.parse(r.stdout.trim());
  assert.match(frame.resultText, /核对员冒烟通过/);
  const saved = fs.readdirSync(fx.logDir).filter((f) => f.endsWith('.check.json'));
  assert.equal(saved.length, 2, '两份 check.json 落盘备查');
});

test('SC2 换版后冒烟格式类失败(400 invalid_json_schema):新旧参数对调调用回滚,不跑 consumers,退出码 1 且含「冒烟失败，已退回」', async (t) => {
  const fx = setupInjectedSmoke(t, {
    smokeByRole: {
      verifier: { ok: false, error: 'unexpected status 400 Bad Request: invalid_json_schema', keyFailure: null },
      primary: { ok: true, error: null, keyFailure: null },
    },
  });
  const r = await fx.run();
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /冒烟失败，已退回 aaaaaaa/);
  assert.equal(fx.tupleCalls.length, 2, '先上线、后回滚');
  assert.equal(fx.consumerCalls.length, 0, '回滚到旧版后不改 consumers 哈希');
  const [deployArgs, rollbackArgs] = fx.tupleCalls;
  const val = (arr, flag) => arr[arr.indexOf(flag) + 1];
  assert.equal(val(deployArgs, '--old-skill'), fx.current);
  assert.equal(val(deployArgs, '--new-skill'), fx.target);
  assert.equal(val(rollbackArgs, '--old-skill'), fx.target);
  assert.equal(val(rollbackArgs, '--new-skill'), fx.current);
  assert.equal(val(rollbackArgs, '--old-wf'), val(deployArgs, '--old-wf'));
  assert.equal(val(rollbackArgs, '--new-wf'), val(deployArgs, '--new-wf'));
  assert.equal(val(rollbackArgs, '--stop'), 'hold');
});

test('SC2 换版后冒烟临时故障(网关 502 / 超时):绝不调用回滚,退出码 1 且含「冒烟未完成（临时故障），未回滚」', async (t) => {
  for (const smoke of [
    { ok: false, error: 'unexpected status 502 Bad Gateway', keyFailure: null },
    { ok: false, error: 'codex 超时', timedOut: true, keyFailure: null },
    { ok: false, error: 'HTTP 401 Unauthorized', keyFailure: { kind: 'auth', status: 401 } },
  ]) {
    const fx = setupInjectedSmoke(t, {
      smokeByRole: { verifier: smoke, primary: { ok: true, error: null, keyFailure: null } },
    });
    const r = await fx.run();
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /冒烟未完成（临时故障），未回滚/);
    assert.equal(fx.tupleCalls.length, 1, `临时故障绝不回滚: ${smoke.error}`);
    assert.equal(fx.consumerCalls.length, 1, '保持新版在线时仍同步 consumers');
  }
});

test('SC2 --smoke-only 只跑冒烟不换版不回滚', async (t) => {
  const fx = setupInjectedSmoke(t, {
    smokeByRole: { verifier: { ok: true, error: null, keyFailure: null }, primary: { ok: true, error: null, keyFailure: null } },
  });
  const r = await fx.run(['--smoke-only', '--log-dir', fx.logDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fx.tupleCalls.length, 0);
  assert.match(r.stdout, /核对员冒烟通过/);
});
