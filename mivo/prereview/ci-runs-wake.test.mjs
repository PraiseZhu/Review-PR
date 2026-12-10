// 聚合唤醒用掉后按 Actions 运行状态再唤醒(#285,round.mjs 的 wakeCiRunsPrs)。
// 场景:同一 head 上被取消的 run 没起 job、不进检查汇总,聚合 ci 一直 SUCCESS,判门按 actions/runs 算失败;
// 作者重跑同一个 run 转绿,head 和聚合 ci 都不变。回放用 2026-12-10 xindong/cindy-mivo-plugin#108 的真实数据(字段裁剪)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import * as admission from '../lib/admission.mjs';
import { toCodeScanSweepSet } from '../lib/code-scan.mjs';

const { toActionsRunsState, toCiRunsWake, toCiWake } = admission;
const source = readFileSync(new URL('./round.mjs', import.meta.url), 'utf8');
function extractFunction(name) {
  const declaration = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm').exec(source);
  assert.ok(declaration, `round.mjs 里找不到函数 ${name}`);
  const closing = /^\}/m.exec(source.slice(declaration.index));
  assert.ok(closing, `${name} 没有顶格的结束括号`);
  return source.slice(declaration.index, declaration.index + closing.index + 1);
}

// #108 当前 head 上的 actions/runs(GET repos/xindong/cindy-mivo-plugin/actions/runs?head_sha=b8c517a…,按创建时间倒序)
const HEAD_108 = 'b8c517aadbb43f00eb972590508e26382bdd650c';
const run = (id, name, conclusion, attempt = 1, status = 'completed', path = `.github/workflows/${id}.yml`) =>
  ({ id, name, path, status, conclusion, run_attempt: attempt });
const runs108 = (responsibilities) => ({
  total_count: 6,
  workflow_runs: [
    run(48535612733, 'PR Handoff', 'success'),
    run(48535612719, 'Mivo review-chain tests', 'success'),
    run(48535612613, 'Mivo checks', 'success'),
    responsibilities,
    run(48535610198, 'Code Quality: PR #108', 'success', 1, 'completed', 'dynamic/github-code-scanning/codeql'),
    run(48535609571, 'PR #108', 'success', 1, 'completed', 'dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer'),
  ],
});
const RESP = (conclusion, attempt, status = 'completed') => run(48535612653, 'PR responsibilities', conclusion, attempt, status, '.github/workflows/pr-responsibilities.yml');
const AT_1151 = runs108(RESP('cancelled', 1)); // 第 1 次:没起 job 就被取消
const AT_1200 = runs108(RESP('failure', 2)); // 作者重跑第 2 次:失败
const AT_1201 = runs108(RESP(null, 3, 'in_progress')); // 第 3 次:进行中
const AT_1204 = runs108(RESP('success', 3)); // 第 3 次:成功,之后检查全绿

// round-state 里 #108 的那一行(~/mivo-prereview/state/mivo/<实例>/round-state.json,只留相关字段)与 ci-wake.json
const ROW_108 = {
  fingerprint: '97170080b56a8fbf42a637949b7ea12326cc318bc78ffee539446626f2d6d4f8',
  fingerprintFields: { head: HEAD_108, base: '64396473773460edc898d6fc4197844df7a1c07f', reviewDecision: null, unresolved: 0,
    mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', ci: 'SUCCESS', updatedAt: '2026-12-10T11:46:19Z', dependencies: [] },
  outcome: 'ci-failed', reason: '前置门未通过:mergeStateStatus=BLOCKED(CI 失败:PR responsibilities)', retry: false,
};
const CI_WAKE_SEEN = { 108: { head: HEAD_108, ci: 'SUCCESS' } };

test('toActionsRunsState:口径同判门,重跑同一个 run 也会改 sig', () => {
  assert.equal(toActionsRunsState(AT_1151).state, 'fail', 'cancelled 算失败');
  assert.equal(toActionsRunsState(AT_1200).state, 'fail');
  assert.equal(toActionsRunsState(AT_1201).state, 'pending');
  assert.equal(toActionsRunsState(AT_1204).state, 'pass');
  assert.notEqual(toActionsRunsState(AT_1151).sig, toActionsRunsState(AT_1204).sig, '同一个 run id 重跑,sig 要变');
  // 同名 workflow 只看最新一条(倒序第一条)
  const rerun = { workflow_runs: [run(9, 'X', 'success'), run(8, 'X', 'failure')] };
  assert.equal(toActionsRunsState(rerun).state, 'pass');
  // 忽略的 workflow(本流程自己的 review-pr.yml)不算
  const ignored = { workflow_runs: [run(9, 'review-pr', 'failure', 1, 'completed', '.github/workflows/review-pr.yml'), run(8, 'X', 'success')] };
  assert.equal(toActionsRunsState(ignored, ['.github/workflows/review-pr.yml']).state, 'pass');
  assert.equal(toActionsRunsState(ignored).state, 'fail');
  // 待批准不算通过;形状不对按没读到
  assert.equal(toActionsRunsState({ workflow_runs: [run(1, 'X', 'action_required')] }).state, 'pending');
  assert.equal(toActionsRunsState({}), null);
  // 进行中的和失败的同时存在 → fail(不会因为顺序被 pending 盖掉)
  assert.equal(toActionsRunsState({ workflow_runs: [run(2, 'A', null, 1, 'in_progress'), run(1, 'B', 'failure')] }).state, 'fail');
});

test('toCiRunsWake:转绿唤醒一次;一直红不唤醒;同一 sig 不重复;换 head 重新算;在审推迟', () => {
  const watched = [{ pr: 108, head: HEAD_108 }];
  const red = toCiRunsWake({ watched, observed: { 108: toActionsRunsState(AT_1151) } });
  assert.deepEqual(red.wake, []);
  assert.deepEqual(red.next, {});
  const green = toCiRunsWake({ watched, observed: { 108: toActionsRunsState(AT_1204) }, seen: red.next });
  assert.deepEqual(green.wake, [108]);
  const again = toCiRunsWake({ watched, observed: { 108: toActionsRunsState(AT_1204) }, seen: green.next });
  assert.deepEqual(again.wake, [], '同一组运行状态只唤醒一次');
  assert.deepEqual(again.next, green.next);
  const notRead = toCiRunsWake({ watched, observed: {}, seen: green.next });
  assert.deepEqual(notRead.next, green.next, '本次没读的保留基线');
  const newHead = toCiRunsWake({ watched: [{ pr: 108, head: 'h2' }], observed: { 108: toActionsRunsState(AT_1204) }, seen: green.next });
  assert.deepEqual(newHead.wake, [108]);
  const busy = toCiRunsWake({ watched, observed: { 108: toActionsRunsState(AT_1204) }, busyPrs: new Set([108]) });
  assert.deepEqual(busy.wake, []);
  assert.deepEqual(busy.deferred, [108]);
  assert.deepEqual(busy.next, {}, '推迟时不记基线,在审结束后照样唤醒');
});

function makeWorld({ rows, watch, runsByHead }) {
  const files = new Map();
  files.set('/state/key/round-state.json', { version: 1, mode: 'review-only', prs: structuredClone(rows) });
  files.set('/state/mivo/ci-wake.json', { seen: structuredClone(watch) });
  files.set('/rules.json', { ciIgnoreWorkflows: { paths: ['.github/workflows/review-pr.yml'] } });
  const logs = [];
  const calls = [];
  const sandbox = {
    toCiWake, toActionsRunsState, toCiRunsWake, toCodeScanSweepSet, join,
    CI_RUNS_SWEEP_EVERY_MS: admission.CI_RUNS_SWEEP_EVERY_MS,
    CI_RUNS_MAX_WATCHED: admission.CI_RUNS_MAX_WATCHED,
    CONFIG: { targetRepo: 'xindong/cindy-mivo-plugin', stateDir: '/state', repoRoot: '/repo', profile: { rulesFile: '/rules.json' } },
    stateFile: (name) => `/state/mivo/${name}`,
    roundStateKey: () => 'key',
    nowIso: () => new Date().toISOString(),
    readJson: (file, fallback) => (files.has(file) ? structuredClone(files.get(file)) : fallback),
    writeJson: (file, value) => files.set(file, structuredClone(value)),
    log: (event, detail) => logs.push({ event, ...detail }),
    ghRead: (args) => {
      calls.push(args);
      const head = /head_sha=([0-9a-f]+)/.exec(args[1])?.[1];
      const payload = runsByHead.current[head];
      return payload ? { ok: true, stdout: JSON.stringify(payload) } : { ok: false, stderr: 'HTTP 502' };
    },
  };
  vm.runInNewContext(`${extractFunction('wakeCiFailedPrs')}\n${extractFunction('wakeCiRunsPrs')}\nglobalThis.api = { wakeCiFailedPrs };`, sandbox);
  const issues = Object.keys(rows).map((number) => ({ number: Number(number), pull_request: {} }));
  return {
    sweep: (busy = new Set()) => sandbox.api.wakeCiFailedPrs(issues, busy),
    // 模拟过了 5 分钟:把上次读取时间往前推
    later: () => {
      const w = files.get('/state/mivo/ci-runs-wake.json');
      if (w) files.set('/state/mivo/ci-runs-wake.json', { ...w, lastSweepAt: new Date(Date.now() - admission.CI_RUNS_SWEEP_EVERY_MS - 1000).toISOString() });
    },
    retry: (pr) => files.get('/state/key/round-state.json').prs[pr].retry,
    clearRetry: (pr) => { files.get('/state/key/round-state.json').prs[pr].retry = false; },
    files, logs, calls,
  };
}

test('回放 12-10 #108:main 只靠聚合唤醒一直卡住;修复后检查转绿 5 分钟内唤醒重判,之后不再重复', () => {
  // main 上的行为:聚合唤醒已用掉,toCiWake 不唤醒,也没有别的入口会再看这个 PR
  const onMain = toCiWake({ watched: [{ pr: 108, head: HEAD_108, ci: 'SUCCESS' }], seen: CI_WAKE_SEEN });
  assert.deepEqual(onMain.wake, []);

  const runsByHead = { current: { [HEAD_108]: AT_1151 } };
  const world = makeWorld({ rows: { 108: ROW_108 }, watch: CI_WAKE_SEEN, runsByHead });
  world.sweep(); // 11:56 左右:检查还是红的
  assert.equal(world.retry(108), false);
  assert.equal(world.calls.length, 1);
  assert.match(world.calls[0][1], /^repos\/xindong\/cindy-mivo-plugin\/actions\/runs\?head_sha=b8c517a[0-9a-f]+&per_page=100$/);

  runsByHead.current[HEAD_108] = AT_1200;
  world.sweep(); // 3 分钟后的检查点:没到 5 分钟,不读
  assert.equal(world.calls.length, 1, '节流:5 分钟内不重复读');
  world.later();
  world.sweep(); // 重跑第 2 次失败:不唤醒
  assert.equal(world.retry(108), false);
  assert.equal(world.calls.length, 2);

  runsByHead.current[HEAD_108] = AT_1204;
  world.later();
  world.sweep(); // 12:04 之后:第 3 次成功 → 唤醒
  assert.equal(world.retry(108), true, '检查转绿后要唤醒重判');
  assert.deepEqual(world.logs.find((entry) => entry.event === 'wake-ci-runs')?.prs, [108]);

  // 重判后仍是 ci-failed(例如还有别的门),同一组运行状态不再唤醒
  world.clearRetry(108);
  world.later();
  world.sweep();
  assert.equal(world.retry(108), false);
  assert.equal(world.logs.filter((entry) => entry.event === 'wake-ci-runs').length, 1);
  assert.equal(world.logs.some((entry) => /skip/.test(entry.event)), false, JSON.stringify(world.logs));
});

test('回放 12-10 #125:检查一直是 cancelled,只按节流读、从不唤醒', () => {
  const head = '3c7a153a4242367472bcbcdca36247db26896958';
  const payload = { workflow_runs: [
    run(48535179346, 'Mivo review-chain tests', 'success'),
    run(48535178409, 'Mivo checks', 'success'),
    run(48535173862, 'PR Handoff', 'success'),
    run(48535174110, 'PR responsibilities', 'cancelled', 1, 'completed', '.github/workflows/pr-responsibilities.yml'),
  ] };
  const row = { ...ROW_108, fingerprintFields: { ...ROW_108.fingerprintFields, head } };
  const world = makeWorld({ rows: { 125: row }, watch: { 125: { head, ci: 'SUCCESS' } }, runsByHead: { current: { [head]: payload } } });
  for (let i = 0; i < 6; i++) { world.sweep(); world.sweep(); world.later(); }
  assert.equal(world.retry(125), false);
  assert.equal(world.calls.length, 6, '每 5 分钟最多读一次');
  assert.equal(world.logs.some((entry) => entry.event === 'wake-ci-runs'), false);
});

test('聚合唤醒还没用掉、本次刚唤醒、或聚合仍红的不读 actions/runs', () => {
  const runsByHead = { current: { [HEAD_108]: AT_1204 } };
  const fresh = makeWorld({ rows: { 108: ROW_108 }, watch: {}, runsByHead });
  fresh.sweep();
  assert.equal(fresh.retry(108), true, '先走原有的聚合唤醒');
  assert.equal(fresh.calls.length, 0);
  const red = makeWorld({ rows: { 108: { ...ROW_108, fingerprintFields: { ...ROW_108.fingerprintFields, ci: 'FAILURE' } } }, watch: {}, runsByHead });
  red.sweep();
  assert.equal(red.calls.length, 0);
  assert.equal(red.retry(108), false);
});

test('读失败不唤醒、不抛;在审的推迟', () => {
  const world = makeWorld({ rows: { 108: ROW_108 }, watch: CI_WAKE_SEEN, runsByHead: { current: {} } });
  assert.doesNotThrow(() => world.sweep());
  assert.equal(world.retry(108), false);
  const busy = makeWorld({ rows: { 108: ROW_108 }, watch: CI_WAKE_SEEN, runsByHead: { current: { [HEAD_108]: AT_1204 } } });
  busy.sweep(new Set([108]));
  assert.equal(busy.retry(108), false);
  assert.ok(busy.logs.some((entry) => entry.event === 'wake-ci-runs-deferred'));
  busy.later();
  busy.sweep();
  assert.equal(busy.retry(108), true, '在审结束后照样唤醒');
});
