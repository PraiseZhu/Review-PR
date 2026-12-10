// #289:同一 head 审完、收尾已到位后,只因 PR 状态变化(审查机自己的批准、标签,或主干前进)又被送审一次。
// 用 round.mjs 里真实的 sameHeadSkipFor / finishGate / writeTaskResult(vm 抽出),和真实的 review-round.mjs 选候选、收尾写 round-state,
// 走一遍「上一轮干净通过 → 主干前进被选中(修复前会派服务器)→ 判门不派 → round-state 保留结论 → 下一轮同样状态不再入选」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { createCandidateList, makeReviewPlan, collectRoundResults, nextRoundState } from '../../review-pr/scripts/review-round.mjs';
import { toSameHeadSkip } from '../lib/admission.mjs';

const source = readFileSync(new URL('./round.mjs', import.meta.url), 'utf8');
function extractFunction(name) {
  const declaration = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm').exec(source);
  assert.ok(declaration, `round.mjs 里找不到函数 ${name}`);
  const closing = /^\}/m.exec(source.slice(declaration.index));
  return source.slice(declaration.index, declaration.index + closing.index + 1);
}

const LABEL = 'mivo-review:merge-ready';
const HEAD = 'b8c517aadbb43f00eb972590508e26382bdd650c';
const OLD = '0e9048dd77d3b6c23ea26ba008d889b90008b155';
const T0 = Date.parse('2026-12-10T13:40:00Z');
const pr = (over = {}) => ({ number: 108, title: 'feat(joint): 精修', url: 'https://github.com/o/r/pull/108', createdAt: '2026-12-09T18:17:09Z',
  head: HEAD, headRefName: 'feat/x', baseRefName: 'main', base: 'c'.repeat(40), updatedAt: '2026-12-10T13:30:56Z', isDraft: false,
  unresolved: 0, ci: 'SUCCESS', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, ...over });
const contexts = (rows) => rows.map((p) => ({ ok: true, pr: p.number, meta: { state: 'OPEN', headRefOid: p.head, baseRefOid: p.base, baseRefName: 'main' }, dependencies: [] }));

/** 上一轮服务器干净通过后的 round-state:用真实 nextRoundState 写出观察基线,再填上服务器收尾的结论字段。 */
function settledState(snapshot, now, conclusion) {
  const manifest = createCandidateList({ repo: 'o/r', snapshot, mode: 'review-only', now });
  const plan = makeReviewPlan(manifest, contexts(snapshot));
  const item = plan.groups[0].prs[0];
  const gate = { runId: plan.runId, mode: 'review-only', pr: item.pr, head: item.head, enteredReview: false, reviewed: false, reviewClean: false,
    merged: false, outcome: 'merge-blocked', reason: '占位', errors: [], warnings: [] };
  const state = nextRoundState(plan, collectRoundResults(plan, [gate]), {}, now);
  state.prs[108] = { ...state.prs[108], ...conclusion };
  return state;
}

function makeWorld({ roundState, store = {}, live }) {
  const results = new Map();
  const logs = [];
  const sandbox = {
    toSameHeadSkip, join, MERGE_READY_LABEL: 'review:merge-ready',
    CONFIG: { stateDir: '/state', profile: { mergeReadyLabel: LABEL } },
    roundStateKey: () => 'key',
    readJson: (file, fallback) => (file === '/state/key/round-state.json' ? structuredClone(roundState) : fallback),
    writeJson: (file, value) => results.set(file, structuredClone(value)),
    loadStore: () => ({ prs: { 108: structuredClone(store) } }),
    log: (event, detail) => logs.push({ event, ...detail }),
    toLiveBlockers: () => [],
    dropStaleProtectedNotice: (payload) => payload,
  };
  vm.runInNewContext(`${extractFunction('sameHeadSkipFor')}\n${extractFunction('finishGate')}\n${extractFunction('toGateEvent')}\n${extractFunction('writeTaskResult')}\nglobalThis.api = { sameHeadSkipFor };`, sandbox);
  return { sandbox, results, logs, live };
}

const liveFor = ({ labels = ['shared', LABEL], verdict = { state: 'APPROVED', commitId: HEAD } } = {}) => ({
  meta: { headRefOid: HEAD, labels }, gate: { reviewerVerdict: verdict, selfFindingsAtHead: null } });
const CLEAN = { outcome: 'review-only', reason: '审查通过,已 Approve', reviewClean: true, retry: false, retryAt: null,
  approval: { status: 'verified', reviewId: '6280757049', reviewer: 'praisebuild[bot]', head: HEAD } };

function runRound({ roundState, snapshot, now, store, live, mergeReadyDropped = false, decision = null }) {
  const manifest = createCandidateList({ repo: 'o/r', snapshot, mode: 'review-only', state: roundState, now });
  if (!manifest.candidates.length) return { manifest };
  const plan = makeReviewPlan(manifest, contexts(snapshot));
  const task = { ...plan.groups[0].prs[0], resultFile: '/round/results/pr-108.json' };
  const world = makeWorld({ roundState, store, live });
  const gateResult = { outcome: null, reason: '前置门全部通过,送服务器审查', errors: [], warnings: [], gate: { stage: 'review', actions: [] } };
  const outcome = world.sandbox.api.sameHeadSkipFor({ plan }, task, live, gateResult, { mergeReadyDropped, decision: decision ?? { stage: 'review', actions: [] } });
  return { manifest, plan, task, outcome, world };
}

test('#289 SC1/SC2:#108 b8c517a 干净通过后主干前进(CLEAN→BEHIND)→ 被选中但不派服务器;round-state 保留结论,下一轮不再入选', () => {
  const before = pr();
  const roundState = settledState([before], T0, CLEAN);
  const behind = pr({ mergeStateStatus: 'BEHIND' });
  const store = { cleanHead: HEAD };
  const { manifest, plan, task, outcome, world } = runRound({ roundState, snapshot: [behind], now: T0 + 12 * 60_000, store, live: liveFor() });
  // SC1:修复前就是这一步之后直接 dispatchReview
  assert.deepEqual(manifest.candidates[0].selectionDiagnostics.reasonCodes, ['fingerprint-changed']);
  assert.deepEqual(manifest.candidates[0].selectionDiagnostics.changedFields, ['mergeStateStatus']);
  assert.deepEqual(JSON.parse(JSON.stringify(outcome)), { dispatched: false }, '不派服务器');
  const skipEvent = world.logs.find((l) => l.event === 'same-head-skip');
  assert.deepEqual(JSON.parse(JSON.stringify(skipEvent)), { event: 'same-head-skip', pr: 108, head: HEAD, step: 'clean-settled', changedFields: ['mergeStateStatus'], lastOutcome: 'review-only' });
  const result = world.results.get(task.resultFile);
  assert.equal(result.outcome, 'unchanged');
  assert.match(result.reason, /同一版本已审完,收尾已到位/);
  assert.equal(result.enteredReview, false);
  assert.equal(result.sameHeadSkip.step, 'clean-settled');
  // 候选汇总里有可读原因
  const payload = collectRoundResults(plan, [result]);
  assert.match(payload.review.notEntered.find((p) => p.pr === 108).reason, /同一版本已审完/);
  // round-state:结论字段保留,只换基线和检查时间
  const next = nextRoundState(plan, payload, roundState, T0 + 13 * 60_000);
  const row = next.prs[108];
  assert.equal(row.outcome, 'review-only');
  assert.equal(row.reviewClean, true);
  assert.deepEqual(row.approval, CLEAN.approval);
  assert.equal(row.retry, false);
  assert.equal(row.fingerprintFields.mergeStateStatus, 'BEHIND');
  assert.notEqual(row.checkedAt, roundState.prs[108].checkedAt);
  assert.equal(row.sameHeadSkip.step, 'clean-settled');
  // 下一轮同样状态:不再入选,沿用上次结论
  const again = createCandidateList({ repo: 'o/r', snapshot: [behind], mode: 'review-only', state: next, now: T0 + 16 * 60_000 });
  assert.equal(again.candidates.length, 0);
  assert.equal(again.skipped[0].outcome, 'unchanged');
  assert.equal(again.skipped[0].lastOutcome, 'review-only');
});

test('#289 SC3:上次发了修改意见、只是主干前进(BLOCKED→BEHIND,updatedAt 没变)→ 不派;有新评论(updatedAt 变了)照旧派', () => {
  const findings = { outcome: 'findings', reason: '审查发现问题', reviewClean: false, retry: false, retryAt: null };
  const roundState = settledState([pr({ mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' })], T0, findings);
  const live = liveFor({ labels: ['shared'], verdict: { state: 'CHANGES_REQUESTED', commitId: HEAD } });
  const decision = { stage: 'review', actions: [], pendingGates: ['reviewer-threads'] };
  const moved = runRound({ roundState, snapshot: [pr({ mergeStateStatus: 'BEHIND', reviewDecision: 'CHANGES_REQUESTED' })], now: T0 + 60_000, live, decision });
  assert.deepEqual(JSON.parse(JSON.stringify(moved.outcome)), { dispatched: false });
  assert.equal(moved.world.logs.find((l) => l.event === 'same-head-skip')?.step, 'findings-base-moved');
  const next = nextRoundState(moved.plan, collectRoundResults(moved.plan, [moved.world.results.get(moved.task.resultFile)]), roundState, T0 + 2 * 60_000);
  assert.equal(next.prs[108].outcome, 'findings', '保留上次的修改意见结论');
  const commented = runRound({ roundState, snapshot: [pr({ mergeStateStatus: 'BEHIND', reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2026-12-10T13:45:00Z' })], now: T0 + 60_000, live, decision });
  assert.equal(commented.outcome, null, '有新评论或维护者裁决:照旧派(#124/#127 重判)');
  assert.equal(commented.world.logs.length, 0);
});

test('#289 SC4:必须照旧派的情况,sameHeadSkipFor 返回 null、不写结果、不记事件', () => {
  const roundState = settledState([pr()], T0, CLEAN);
  const behind = [pr({ mergeStateStatus: 'BEHIND' })];
  const cases = {
    'merge-ready 没挂(要补挂)': { live: liveFor({ labels: ['shared'] }), store: { cleanHead: HEAD } },
    '这一轮刚摘了 merge-ready': { live: liveFor(), store: { cleanHead: HEAD }, mergeReadyDropped: true },
    '审查身份的批准被撤': { live: liveFor({ verdict: { state: 'DISMISSED', commitId: HEAD } }), store: { cleanHead: HEAD } },
    '当前 head 上没有审查身份的批准': { live: liveFor({ verdict: null }), store: { cleanHead: HEAD } },
    '服务器没在这个 head 挂过 merge-ready': { live: liveFor(), store: { cleanHead: OLD } },
    '上次带 retry(入选原因含 retry)': { live: liveFor(), store: { cleanHead: HEAD }, roundState: { ...roundState, prs: { 108: { ...roundState.prs[108], retry: true } } } },
    '上次 error': { live: liveFor(), store: { cleanHead: HEAD }, roundState: { ...roundState, prs: { 108: { ...roundState.prs[108], outcome: 'error', reviewClean: false } } } },
    '机器人迟发 thread(判门挂起 bot-threads)': { live: liveFor(), store: { cleanHead: HEAD }, decision: { stage: 'review', actions: [], pendingGates: ['bot-threads'] } },
    '没传判门结论': { live: liveFor(), store: { cleanHead: HEAD }, decision: { stage: 'review' } },
    '批准待补(approval-due)': { live: liveFor(), store: { cleanHead: HEAD }, roundState: { ...roundState, prs: { 108: { ...roundState.prs[108], approval: undefined } } } },
  };
  for (const [name, c] of Object.entries(cases)) {
    const out = runRound({ roundState: c.roundState ?? roundState, snapshot: behind, now: T0 + 60_000, store: c.store, live: c.live, mergeReadyDropped: c.mergeReadyDropped, decision: c.decision });
    assert.equal(out.outcome, null, name);
    assert.equal(out.world.results.size, 0, name);
    assert.equal(out.world.logs.length, 0, name);
  }
  // 新 head:上一行是旧 head
  const newHead = createCandidateList({ repo: 'o/r', snapshot: [pr({ head: OLD })], mode: 'review-only', state: roundState, now: T0 + 60_000 });
  const plan = makeReviewPlan(newHead, contexts([pr({ head: OLD })]));
  const world = makeWorld({ roundState, store: { cleanHead: HEAD }, live: liveFor() });
  const live = { meta: { headRefOid: OLD, labels: [LABEL] }, gate: { reviewerVerdict: { state: 'APPROVED', commitId: OLD } } };
  assert.equal(world.sandbox.api.sameHeadSkipFor({ plan }, { ...plan.groups[0].prs[0], resultFile: '/r' }, live, { errors: [] }), null, '新 head 照旧派');
});

test('#289:判门送审前先过熔断再判同 head 重派,摘标签的结果传进去', () => {
  assert.match(source, /return \(await holdForFuse\(ctx, task, live, result\)\) \?\? sameHeadSkipFor\(ctx, task, live, result, \{ mergeReadyDropped, decision \}\)\n\s+\?\? dispatchReview\(ctx, task, \{ tier: decision\.tier, action: 'review' \}/);
  assert.match(source, /const mergeReadyDropped = !dry && dropStaleMergeReady\(live, task, result, decision\) === true;/);
  // 受保护路径复核(protected-approve)不受影响
  assert.match(source, /if \(next\.dispatch\) return \(await holdForFuse\(ctx, task, live, result\)\) \?\? dispatchReview\(ctx, task, \{ tier: live\.review\?\.tier \?\? 'standard', action: 'protected-approve' \}/);
});
