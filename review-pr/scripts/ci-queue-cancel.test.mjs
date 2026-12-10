// ci-queue-cancel.test.mjs — [MIVO-PATCH ci-queue-cancel] 排队被顶掉的 run 不算 CI 失败(PraiseZhu/Review-PR#287)。
// 回放夹具 fixtures/queue-cancel-287.json 是 2026-12-10 只读抓的 xindong/cindy-mivo-plugin #123/#125/#128 当前 head 的真实数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  toHeadCiRuns,
  dropQueueCancelledRuns,
  classifyRollupContexts,
  filterIgnoredCiContexts,
  evaluateCiStatus,
  ciMergeStateIgnoring,
} from './lib.mjs';
import { toActionsRunsState } from '../../mivo/lib/admission.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(here, 'fixtures', 'queue-cancel-287.json'), 'utf8'));
const NEW_RULES = JSON.parse(readFileSync(join(here, '..', 'config', 'repos', 'xindong__cindy-mivo-plugin', 'pr-rules.json'), 'utf8'));
const DEFAULT_RULES = JSON.parse(readFileSync(join(here, '..', 'config', 'pr-rules.json'), 'utf8'));
const POLICY = '.github/workflows/pr-policy.yml';
const OWNER_URL = 'https://github.com/xindong/cindy-mivo-plugin/actions/runs';

// 与 fetchCiRollup 同一映射(它直接调 gh,不能注入)
const toContexts = (raw) => raw.map((c) => ({
  name: c.name ?? c.context ?? '(unnamed)',
  workflowName: c.workflowName || null,
  startedAt: c.startedAt ?? null,
  createdAt: c.createdAt ?? null,
  completedAt: c.completedAt ?? null,
  detailsUrl: c.detailsUrl ?? null,
  status: c.status ?? null,
  conclusion: c.conclusion ?? c.state ?? null,
}));

// 判门(context.mjs / pre-merge-check.mjs)的 CI 判定,withFix=false 等于 main 上的口径
function judge({ runs, contexts, rules = NEW_RULES, mergeStateStatus = 'BLOCKED', withFix = true }) {
  const rollup = contexts ? classifyRollupContexts(filterIgnoredCiContexts(contexts, rules)) : null;
  const raw = toHeadCiRuns(runs, rules.ciIgnoreWorkflows?.paths ?? []);
  const ciRuns = withFix ? dropQueueCancelledRuns(raw, contexts, rules) : raw;
  return evaluateCiStatus({ rollup, ciRuns, mergeStateStatus: ciMergeStateIgnoring(mergeStateStatus, contexts, rules) });
}

// #125 的最小场景:PR responsibilities 只有一次排队被顶掉的 cancelled,检查汇总全绿,mivo-policy 成功
const run = (id, name, path, conclusion, status = 'completed') => ({ id, name, path, status, conclusion });
const check = (runId, workflowName, name, conclusion) => ({
  name, workflowName, status: 'COMPLETED', conclusion, detailsUrl: `${OWNER_URL}/${runId}/job/${runId + 1}`, startedAt: '2026-12-10T11:25:30Z',
});
const status = (name, state) => ({ name, workflowName: null, status: null, conclusion: state, detailsUrl: null, createdAt: '2026-12-10T11:26:00Z' });
const baseRuns = () => [
  run(300, 'Mivo checks', '.github/workflows/checks.yml', 'success'),
  run(200, 'PR Handoff', '.github/workflows/pr-handoff.yml', 'success'),
  run(100, 'PR responsibilities', POLICY, 'cancelled'),
];
const baseContexts = () => [
  check(300, 'Mivo checks', 'mivo-verify', 'SUCCESS'),
  check(200, 'PR Handoff', 'pr-handoff-gate', 'SUCCESS'),
  status('mivo-policy', 'SUCCESS'),
];

test('SC1 #125 场景:排队被顶掉、检查汇总无失败、mivo-policy 成功 → 不再判 CI 失败', () => {
  assert.equal(judge({ runs: baseRuns(), contexts: baseContexts(), withFix: false }).status, 'failed', 'main 口径:cancelled 算失败');
  const ci = judge({ runs: baseRuns(), contexts: baseContexts() });
  assert.equal(ci.status, 'pass');
  assert.deepEqual(ci.failed, []);
  const dropped = dropQueueCancelledRuns(toHeadCiRuns(baseRuns()), baseContexts(), NEW_RULES);
  assert.deepEqual(dropped.queueCancelled, ['PR responsibilities']);
});

test('SC2 PR responsibilities 真失败或结果没由别处给出 → 仍判 CI 失败', () => {
  const cases = {
    'mivo-policy 失败': baseContexts().map((c) => (c.name === 'mivo-policy' ? status('mivo-policy', 'FAILURE') : c)),
    'mivo-policy 还在等': baseContexts().map((c) => (c.name === 'mivo-policy' ? status('mivo-policy', 'PENDING') : c)),
    'mivo-policy 缺席': baseContexts().filter((c) => c.name !== 'mivo-policy'),
    '检查汇总里 PR metadata policy 失败': [...baseContexts(), check(90, 'PR responsibilities', 'PR metadata policy', 'FAILURE')],
  };
  for (const [label, contexts] of Object.entries(cases)) {
    const ci = judge({ runs: baseRuns(), contexts });
    assert.equal(ci.status, 'failed', label);
  }
  for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
    const runs = baseRuns().map((w) => (w.path === POLICY ? { ...w, conclusion } : w));
    const ci = judge({ runs, contexts: baseContexts() });
    assert.equal(ci.status, 'failed', conclusion);
    assert.ok(ci.failed.includes('PR responsibilities'), conclusion);
  }
  // 起过 job 才被取消:检查汇总里有来自这条 run(id 100)的 check run。只看 ci.status 会被 rollup 自己的失败掩盖,
  // 这里直接核对 dropQueueCancelledRuns 没去掉它;job 本身是 SUCCESS / SKIPPED 时 rollup 不报失败,只能靠这条判定拦住。
  for (const jobConclusion of ['CANCELLED', 'SUCCESS', 'SKIPPED']) {
    const contexts = [...baseContexts(), check(100, 'PR responsibilities', 'PR metadata policy', jobConclusion)];
    const kept = dropQueueCancelledRuns(toHeadCiRuns(baseRuns()), contexts, NEW_RULES);
    assert.ok(kept.failed.includes('PR responsibilities'), `起过 job(${jobConclusion})才取消,不放过`);
    assert.equal(kept.queueCancelled, undefined, `起过 job(${jobConclusion})`);
    const ci = judge({ runs: baseRuns(), contexts });
    assert.equal(ci.status, 'failed', `起过 job(${jobConclusion})`);
    assert.ok(ci.failed.includes('PR responsibilities'), `起过 job(${jobConclusion})`);
  }
  const unreadable = judge({ runs: baseRuns(), contexts: null });
  assert.equal(unreadable.status, 'failed', '检查汇总读不到时不放宽');
});

test('SC3 别的 workflow 被取消或失败 → 照旧判 CI 失败;没登记的仓不放宽', () => {
  for (const conclusion of ['cancelled', 'failure', 'timed_out']) {
    const runs = baseRuns().map((w) => (w.name === 'Mivo checks' ? { ...w, conclusion } : w));
    const contexts = baseContexts().filter((c) => c.workflowName !== 'Mivo checks');
    const ci = judge({ runs, contexts });
    assert.equal(ci.status, 'failed', `Mivo checks ${conclusion}`);
    assert.deepEqual(ci.failed, ['Mivo checks'], `只放过 PR responsibilities,Mivo checks ${conclusion} 照拦`);
  }
  const legacy = judge({ runs: baseRuns(), contexts: baseContexts(), rules: DEFAULT_RULES });
  assert.equal(legacy.status, 'failed', '没配 ciQueueCancelledWorkflows 的仓口径不变');
});

test('SC4 真实回放:#123/#125/#128 当前 head 在 main 口径判 CI 失败,修复后不再被 PR responsibilities 拦住', () => {
  for (const [pr, data] of Object.entries(FIXTURE.prs)) {
    const contexts = toContexts(data.statusCheckRollup);
    const before = judge({ runs: data.workflow_runs, contexts, mergeStateStatus: data.mergeStateStatus, withFix: false });
    assert.equal(before.status, 'failed', `#${pr} main 口径`);
    assert.deepEqual(before.failed, ['PR responsibilities'], `#${pr} main 口径只因 PR responsibilities`);
    const after = judge({ runs: data.workflow_runs, contexts, mergeStateStatus: data.mergeStateStatus });
    assert.ok(!after.failed.includes('PR responsibilities'), `#${pr} 修复后`);
    assert.equal(after.status, 'pass', `#${pr} 修复后 CI 全绿`);
  }
});

test('唤醒口径:登记的 workflow 排队被顶掉时按「可能已通过」唤醒重判;别的取消照旧不唤醒', () => {
  const payload = { workflow_runs: FIXTURE.prs[125].workflow_runs };
  assert.equal(toActionsRunsState(payload, ['.github/workflows/review-pr.yml']).state, 'fail', '不传登记名单 = main 口径');
  assert.equal(toActionsRunsState(payload, ['.github/workflows/review-pr.yml'], [POLICY]).state, 'pass');
  const other = { workflow_runs: payload.workflow_runs.map((w) => (w.name === 'Mivo checks' ? { ...w, conclusion: 'cancelled' } : w)) };
  assert.equal(toActionsRunsState(other, [], [POLICY]).state, 'fail');
  const realFail = { workflow_runs: payload.workflow_runs.map((w) => (w.path === POLICY ? { ...w, conclusion: 'failure' } : w)) };
  assert.equal(toActionsRunsState(realFail, [], [POLICY]).state, 'fail');
});

test('判门与合并前检查两个入口都先过 dropQueueCancelledRuns 再算 CI', () => {
  for (const file of ['context.mjs', 'pre-merge-check.mjs']) {
    const src = readFileSync(join(here, file), 'utf8');
    assert.ok(src.includes('const ciRuns = dropQueueCancelledRuns(classifyHeadChecks('), file);
    assert.ok(src.indexOf('dropQueueCancelledRuns(classifyHeadChecks(') < src.indexOf('evaluateCiStatus({ rollup, ciRuns'), file);
  }
  const round = readFileSync(join(here, '..', '..', 'mivo', 'prereview', 'round.mjs'), 'utf8');
  assert.ok(round.includes(", ignoredPaths, queueCancelPaths)"), 'round.mjs 唤醒时要传 ciQueueCancelledWorkflows.paths');
});
