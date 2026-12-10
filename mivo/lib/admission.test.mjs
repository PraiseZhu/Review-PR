import test from 'node:test';
import assert from 'node:assert/strict';
import * as admission from './admission.mjs';
import { decideGate } from './gates.mjs';
import { toFreeSlots, toAdmissionDecision, toBusyPrs, canReleaseDeferredGate, withDeferredGateRetries, toExcludedPrs, toHeldWake, toProtectedHoldWake, toRunTiming, toDispatchFailure, findDispatchRun, toGateSkip, isGateSkipCandidate, GATE_SKIP_MAX_MS, toOnlineRunners, toParallelLimit,
  MAX_ADMIT_MS, ADMIT_INTERVAL_MS, MAX_EXEC_MINUTES, MAX_QUEUE_MINUTES } from './admission.mjs';

const T0 = Date.parse('2026-10-14T10:00:00Z');
const round = (inflight, { queued = 0, finished = false } = {}) => ({ inflight, queued, finished });
const decide = (over = {}) => toAdmissionDecision({
  nowMs: T0 + 5 * 60_000, startedAtMs: T0, paused: false, inWindow: true, rounds: [round(1)], maxParallel: 10, ...over,
});

test('检查间隔 3 分钟;接单只剩 24 小时的保险上限', () => {
  assert.equal(ADMIT_INTERVAL_MS, 180_000);
  assert.equal(MAX_ADMIT_MS, 24 * 60 * 60_000);
});

test('空闲槽位 = maxParallel 减去所有轮次在审数之和,已结束和失败的轮次也算,不小于 0', () => {
  assert.equal(toFreeSlots({ rounds: [round(3), round(2)], maxParallel: 10 }), 5);
  assert.equal(toFreeSlots({ rounds: [round(3, { finished: true }), round(2)], maxParallel: 10 }), 5);
  assert.equal(toFreeSlots({ rounds: [round(8), round(4)], maxParallel: 10 }), 0);
  assert.equal(toFreeSlots({ rounds: [], maxParallel: 10 }), 10);
});

test('有空槽、没有积压、没暂停、在窗口内:另开一轮', () => {
  assert.deepEqual(decide(), { admit: true, freeSlots: 9 });
});

test('已经停止接单时原因原样返回', () => {
  assert.deepEqual(decide({ closedReason: 'round-failed' }), { admit: false, reason: 'round-failed' });
});

test('轮次重叠满 61 分钟仍接单,不再按运行时长关门;满 24 小时才停止接单', () => {
  assert.equal(decide({ nowMs: T0 + 61 * 60_000 }).admit, true);
  assert.equal(decide({ nowMs: T0 + MAX_ADMIT_MS - 1000 }).admit, true);
  assert.deepEqual(decide({ nowMs: T0 + MAX_ADMIT_MS }), { admit: false, reason: 'max-runtime', close: true });
});

test('进入维护窗口就停止接单,而且优先于暂停;暂停只是本次不接', () => {
  assert.deepEqual(decide({ inWindow: false }), { admit: false, reason: 'maintenance-window', close: true });
  assert.deepEqual(decide({ inWindow: false, paused: true }), { admit: false, reason: 'maintenance-window', close: true });
  assert.deepEqual(decide({ paused: true }), { admit: false, reason: 'paused' });
});

test('部署暂停:不开新轮并停止接单,先于维护窗口和暂停', () => {
  assert.deepEqual(decide({ deployHold: true }), { admit: false, reason: 'deploy-hold', close: true });
  assert.deepEqual(decide({ deployHold: true, inWindow: false, paused: true }), { admit: false, reason: 'deploy-hold', close: true });
});

test('未结束的轮次还有未领取任务时不接;已结束轮次的残留不挡', () => {
  assert.deepEqual(decide({ rounds: [round(1, { queued: 2 })] }), { admit: false, reason: 'queued-backlog' });
  assert.equal(decide({ rounds: [round(1), round(0, { queued: 2, finished: true })] }).admit, true);
});

test('全进程在审数到 maxParallel 时不接', () => {
  assert.deepEqual(decide({ rounds: [round(6), round(4)] }), { admit: false, reason: 'no-free-slot' });
});

test('忙 PR = 未完成计划的全部候选(含计划阶段跳过的)加分组里的 PR', () => {
  const plans = [
    { manifest: { candidates: [{ number: 941 }, { number: 927 }] }, groups: [{ prs: [{ pr: 941 }] }] },
    { groups: [{ prs: [{ pr: 950 }, { pr: 956 }] }] },
  ];
  assert.deepEqual([...toBusyPrs(plans)].sort((a, b) => a - b), [927, 941, 950, 956]);
  assert.equal(toBusyPrs([]).size, 0);
  assert.equal(toBusyPrs([null, {}]).size, 0);
});

test('暂缓判门只释放已收尾、绑定正确且无服务器派发的等待结果', () => {
  const task = { pr: 1025, head: 'head', base: 'base', phase: 'complete', agentId: 'mini-gate:1025:done' };
  const result = { pr: 1025, head: 'head', base: 'base', runId: 'round', mode: 'review-only',
    outcome: 'bot-pending', enteredReview: false, reviewed: false, errors: [] };
  const input = { task, result, roundId: 'round' };
  assert.equal(canReleaseDeferredGate(input), true);
  assert.equal(canReleaseDeferredGate({ ...input, result: { ...result, outcome: 'ci-pending' } }), true);
  for (const patch of [{ phase: 'cleanup-pending' }, { phase: 'running' }, { agentId: 'gha:1:dispatch' }]) {
    assert.equal(canReleaseDeferredGate({ ...input, task: { ...task, ...patch } }), false);
  }
  for (const patch of [{ outcome: 'approval' }, { outcome: 'error' }, { enteredReview: true }, { reviewed: true },
    { head: 'other' }, { base: 'other' }, { runId: 'other' }, { mode: 'auto' }, { errors: ['failure'] }, { retry: true }]) {
    assert.equal(canReleaseDeferredGate({ ...input, result: { ...result, ...patch } }), false);
  }
  for (const state of ['dispatching', 'sent', 'bound', 'not-submitted', 'unknown']) {
    assert.equal(canReleaseDeferredGate({ ...input, dispatchIntent: { state } }), false);
  }
  assert.equal(canReleaseDeferredGate({ ...input, result: null }), false);
});

test('只剩机器人 thread、静默期没过的判门结果:无动作的 bot-pending 提前释放,下一轮带 retry 重判', () => {
  const gate = decideGate({ ok: true, pr: 1148, meta: { author: 'outsider', mergeStateStatus: 'BLOCKED' }, files: [], approvalPolicy: { authorIsMaintainer: false },
    signoff: { triggers: [], held: null, labels: { hasAnyLabel: false } }, security: { hardHitCount: 0, hardHits: [] }, format: { formatPass: true, formatIssues: [] },
    gate: { unresolvedThreads: [{ id: 't1', isBot: true }], blockClass: 'threads-unresolved', ci: { status: 'pass' }, botSettle: { settled: false }, reviewerPushbacks: [] },
    auto: { action: 'skip-gate', reason: '前置门未通过' }, review: { tier: 'standard' } });
  assert.equal(gate.outcome, 'bot-pending');
  assert.deepEqual(gate.actions, []);
  const task = { pr: 1148, head: 'head', base: 'base', phase: 'complete', agentId: 'mini-gate:1148:done' };
  const result = { pr: 1148, head: 'head', base: 'base', runId: 'round', mode: 'review-only', outcome: gate.outcome,
    enteredReview: false, reviewed: false, errors: [], gate };
  assert.equal(canReleaseDeferredGate({ task, result, roundId: 'round' }), true);
  const next = withDeferredGateRetries({ version: 1, mode: 'review-only', prs: { 1148: { outcome: 'bot-pending', retry: false } } },
    [{ runId: 'round', manifest: { createdAt: '2026-11-03T01:00:00Z' }, released: { 1148: { reason: 'gate-deferred', roundId: 'round' } } }]);
  assert.equal(next.prs[1148].retry, true);
});

test('等作者的判门结果没有执行动作时也提前释放,有动作就留在原轮次', () => {
  const task = { pr: 1148, head: 'head', base: 'base', phase: 'complete', agentId: 'mini-gate:1148:done' };
  const result = { pr: 1148, head: 'head', base: 'base', runId: 'round', mode: 'review-only',
    enteredReview: false, reviewed: false, errors: [], gate: { stage: 'threads', actions: [] } };
  for (const outcome of ['conflict', 'changes-requested', 'ci-unknown', 'retarget', 'merge-blocked', 'threads-unresolved']) {
    assert.equal(canReleaseDeferredGate({ task, result: { ...result, outcome }, roundId: 'round' }), true, outcome);
    assert.equal(canReleaseDeferredGate({ task, result: { ...result, outcome, gate: { actions: [{ script: 'signoff-hold' }] } }, roundId: 'round' }), false, outcome);
    assert.equal(canReleaseDeferredGate({ task, result: { ...result, outcome, gate: undefined }, roundId: 'round' }), false, outcome);
    assert.equal(canReleaseDeferredGate({ task, result: { ...result, outcome, retry: true }, roundId: 'round' }), false, outcome);
  }
  for (const outcome of ['ci-failed', 'protected', 'security', 'format', 'rebase', 'maintainer-signoff', 'error']) {
    assert.equal(canReleaseDeferredGate({ task, result: { ...result, outcome }, roundId: 'round' }), false, outcome);
  }
});

test('已释放暂缓结果只在候选查询中请求重判,不修改共享状态或覆盖更新轮次', () => {
  const state = { version: 1, mode: 'review-only', prs: { 1025: { retry: false },
    1071: { retry: false, roundCreatedAt: '2026-10-18T02:00:00Z' } } };
  const marker = { reason: 'gate-deferred', roundId: 'round' };
  const plan = { runId: 'round', manifest: { createdAt: '2026-10-18T01:00:00Z' },
    released: { 1025: marker, 1071: marker, 1080: { reason: 'head-superseded' } } };
  const next = withDeferredGateRetries(state, [plan]);
  assert.equal(next.prs[1025].retry, true);
  assert.equal(next.prs[1071].retry, false);
  assert.equal(next.prs[1080], undefined);
  assert.equal(state.prs[1025].retry, false);
});

test('排除集:在审 PR,加上传递依赖它们的 PR;无关 PR 不受影响', () => {
  const roundState = { version: 1, mode: 'review-only', prs: {
    927: { dependencyPrs: [926] },
    930: { dependencyPrs: [927] },
    945: { dependencyPrs: [] },
    950: {},
  } };
  const excluded = toExcludedPrs({ busyPrs: new Set([926]), roundState });
  assert.deepEqual([...excluded].sort((a, b) => a - b), [926, 927, 930]);
});

test('排除集:round-state 版本或模式不对时只用忙 PR;字符串 PR 号也能匹配', () => {
  const prs = { 927: { dependencyPrs: ['926'] } };
  assert.deepEqual([...toExcludedPrs({ busyPrs: new Set([926]), roundState: { version: 1, mode: 'auto', prs } })], [926]);
  assert.deepEqual([...toExcludedPrs({ busyPrs: new Set([926]), roundState: { version: 2, mode: 'review-only', prs } })], [926]);
  assert.deepEqual([...toExcludedPrs({ busyPrs: new Set(['926']), roundState: { version: 1, mode: 'review-only', prs } })].sort(), [926, 927]);
});

test('held 唤醒:确认 issue 有新留言且 PR 不在审就唤醒;在审就延后并保留旧记录', () => {
  const issues = [
    { number: 952, title: '维护者确认 · PR #926 feat: x', updated_at: 't2' },
    { number: 954, title: '维护者确认 · PR #935 feat: y', updated_at: 't2' },
    { number: 960, title: '服务器收尾', updated_at: 't2' },
    { number: 961, title: '维护者确认 · PR #1 z', updated_at: 't2', pull_request: {} },
    { number: 970, title: '维护者确认 · PR #970 新开', updated_at: 't1', comments: 0 },
  ];
  const seen = { 952: { pr: 926, updatedAt: 't1' }, 954: { pr: 935, updatedAt: 't1' } };
  const r = toHeldWake({ issues, seen, busyPrs: new Set([935]) });
  assert.deepEqual(r.wake, [926]);
  assert.deepEqual(r.deferred, [935]);
  assert.deepEqual(r.next[952], { pr: 926, updatedAt: 't2' });
  assert.deepEqual(r.next[954], { pr: 935, updatedAt: 't1' });
  assert.deepEqual(r.next[970], { pr: 970, updatedAt: 't1' }, '第一次见到且没有评论只记录,不唤醒');
  assert.equal(r.next[960], undefined);
  assert.equal(r.next[961], undefined);
});

test('held 唤醒:第一次见到的 issue 已有评论也唤醒(创建到被记录之间收到的「同意放行」不能漏);在审的延后且不记录', () => {
  const issues = [
    { number: 980, title: '维护者确认 · PR #971 改 workflow', updated_at: 't1', comments: 2 },
    { number: 981, title: '维护者确认 · PR #972 b', updated_at: 't1', comments: 1 },
    { number: 982, title: '维护者确认 · PR #973 c', updated_at: 't1', comments: 0 },
  ];
  const r = toHeldWake({ issues, seen: {}, busyPrs: new Set([972]) });
  assert.deepEqual(r.wake, [971]);
  assert.deepEqual(r.deferred, [972]);
  assert.deepEqual(r.next[980], { pr: 971, updatedAt: 't1' });
  assert.equal(r.next[981], undefined, '在审的首次见到不记录,下个周期仍按首次处理');
  assert.deepEqual(r.next[982], { pr: 973, updatedAt: 't1' });
  // 已记录过、没有变化:不再重复唤醒
  assert.deepEqual(toHeldWake({ issues: [issues[0]], seen: r.next }).wake, []);
});

test('held 唤醒:审查熔断 issue(#209)有新评论(「继续审」)同样唤醒对应 PR;别的标题不认', () => {
  const issues = [
    { number: 990, title: '审查熔断 · PR #1704：审到第 10 版还没放行', updated_at: 't2', comments: 1 },
    { number: 991, title: '讨论 · PR #1705', updated_at: 't2', comments: 1 },
  ];
  const r = toHeldWake({ issues, seen: { 990: { pr: 1704, updatedAt: 't1' } } });
  assert.deepEqual(r.wake, [1704]);
  assert.equal(r.next[991], undefined);
});

test('提前释放的 PR(作者推了新提交、旧 run 已确认结束)不再算忙,同轮其它 PR 照旧算', () => {
  const plans = [{ manifest: { candidates: [{ number: 941 }, { number: 950 }] }, groups: [{ prs: [{ pr: 941 }, { pr: 950 }] }],
    released: { 950: { at: '2026-10-14T10:00:00Z' } } }];
  assert.deepEqual([...toBusyPrs(plans)], [941]);
});

const MIN = 60_000;
// REST workflow run 的 run 级字段:排队中 updated_at 也会变(创建时),只有 in_progress 才把它当开始执行的时刻。
const runAt = (createdMin, { startedMin = null } = {}) => ({ status: startedMin === null ? 'queued' : 'in_progress',
  created_at: new Date(T0 + createdMin * MIN).toISOString(), run_started_at: new Date(T0 + createdMin * MIN).toISOString(),
  updated_at: new Date(T0 + (startedMin ?? createdMin) * MIN).toISOString() });

test('取消线:排队和执行分开计时;排队 40 分钟加执行 160 分钟不取消', () => {
  assert.equal(MAX_EXEC_MINUTES, 170);
  assert.equal(MAX_QUEUE_MINUTES, 120);
  const long = toRunTiming({ nowMs: T0 + 200 * MIN, run: runAt(0, { startedMin: 40 }) });
  assert.equal(long.phase, 'running');
  assert.equal(long.cancel, null);
  assert.equal(Math.round(long.execMin), 160);
  assert.equal(toRunTiming({ nowMs: T0 + 171 * MIN, run: runAt(0, { startedMin: 0 }) }).cancel, 'exec', '执行超过 170 分钟才取消');
  assert.equal(toRunTiming({ nowMs: T0 + 169 * MIN, run: runAt(0, { startedMin: 0 }) }).cancel, null);
});

test('排队超过 30 分钟记慢,超过 120 分钟才取消;排队中的 run 不用 updated_at / run_started_at', () => {
  const slow = toRunTiming({ nowMs: T0 + 31 * MIN, run: runAt(0) });
  assert.deepEqual([slow.phase, slow.slow, slow.cancel], ['queued', true, null]);
  assert.equal(toRunTiming({ nowMs: T0 + 29 * MIN, run: runAt(0) }).slow, false);
  assert.equal(toRunTiming({ nowMs: T0 + 121 * MIN, run: runAt(0) }).cancel, 'queue');
  const queuedUpdated = { status: 'queued', created_at: new Date(T0).toISOString(), updated_at: new Date(T0 + 100 * MIN).toISOString() };
  assert.equal(toRunTiming({ nowMs: T0 + 171 * MIN, run: queuedUpdated }).cancel, 'queue', '排队中的 run 按排队算');
  assert.equal(toRunTiming({ nowMs: T0 + 5 * MIN, run: { status: 'in_progress', created_at: new Date(T0).toISOString() } }).phase, 'queued', '执行中但读不到 updated_at 时按排队算');
  assert.equal(toRunTiming({ nowMs: T0, run: { status: 'queued' } }).cancel, null, '读不到时间不取消');
});

test('派发失败:只有带错误内容的 HTTP 4xx 算明确被拒;超时、断线、5xx 都按不知道有没有派出', () => {
  assert.equal(toDispatchFailure({ stderr: 'could not create workflow dispatch event: HTTP 422: Unexpected inputs provided: ["x"]' }), 'rejected');
  assert.equal(toDispatchFailure({ stderr: 'HTTP 403: Must have admin rights to Repository.' }), 'rejected');
  assert.equal(toDispatchFailure({ stderr: 'HTTP 502: Bad Gateway' }), 'unknown');
  assert.equal(toDispatchFailure({ stderr: 'HTTP 404' }), 'unknown', '只有状态码没有内容');
  assert.equal(toDispatchFailure({ stderr: '', error: 'spawnSync gh ETIMEDOUT' }), 'unknown');
  assert.equal(toDispatchFailure({ stderr: 'HTTP 422: x', error: 'spawnSync gh ETIMEDOUT' }), 'unknown', '超时时不信半截输出');
  assert.equal(toDispatchFailure({ stderr: 'error connecting to api.github.com' }), 'unknown');
});

test('按 dispatch_id 找 run:分页结果里按 run 名找;列表不完整时如实标出', () => {
  const pages = [
    { total_count: 3, workflow_runs: [{ id: 11, display_title: 'review-pr #950 aaaa1111' }, { id: 12, display_title: 'review-pr #951 bbbb2222' }] },
    { total_count: 3, workflow_runs: [{ id: 13, display_title: 'review-pr #950 cccc3333' }] },
  ];
  assert.deepEqual(findDispatchRun(pages, { pr: 950, dispatchId: 'cccc3333' }), { runId: '13', complete: true });
  assert.deepEqual(findDispatchRun(pages, { pr: 950, dispatchId: 'dddd4444' }), { runId: null, complete: true });
  assert.deepEqual(findDispatchRun([pages[0]], { pr: 950, dispatchId: 'dddd4444' }), { runId: null, complete: false }, '只拿到第一页');
  assert.deepEqual(findDispatchRun(null, { pr: 950, dispatchId: 'x' }), { runId: null, complete: false });
  assert.deepEqual(findDispatchRun(pages, { pr: 95, dispatchId: 'aaaa1111' }), { runId: null, complete: true }, 'PR 号要完全对上');
});

test('派发自动收尾:列表完整、没找到、距意图满 30 分钟三条都成立才返回 not-submitted', () => {
  const intentAt = '2026-10-14T10:00:00Z';
  const at = (min) => Date.parse(intentAt) + min * 60_000;
  const decide = (found, nowMs, at0 = intentAt) => admission.toDispatchAutoResolution({ found, intentAt: at0, nowMs });
  assert.equal(admission.DISPATCH_AUTO_RESOLVE_MS, 30 * 60_000);
  assert.equal(decide({ runId: null, complete: true }, at(30)), 'not-submitted', '恰好 30 分钟');
  assert.equal(decide({ runId: null, complete: true }, at(300)), 'not-submitted');
  assert.equal(decide({ runId: null, complete: true }, at(30) - 1), null, '差 1 毫秒不满 30 分钟');
  assert.equal(decide({ runId: null, complete: false }, at(300)), null, '列表没拿全不能当没派出');
  assert.equal(decide({ runId: '123', complete: true }, at(300)), null, '找到了 run');
  assert.equal(decide({ runId: null }, at(300)), null, '没有 complete 字段(查询失败)');
  assert.equal(decide(null, at(300)), null);
  assert.equal(decide({ runId: null, complete: true }, at(300), 'not-a-date'), null, '意图时间读不懂不自动收尾');
  assert.equal(decide({ runId: null, complete: true }, at(300), null), null);
});

test('旧受保护记录只标 retry 一次,不清空缓存、不碰其它 PR', () => {
  const roundState = {
    version: 1, mode: 'review-only',
    prs: {
      951: { outcome: 'protected', retry: false, fingerprint: 'aa' },
      941: { outcome: 'approval', retry: false, fingerprint: 'bb' },
      978: { outcome: 'protected', retry: true, fingerprint: 'cc' },
    },
  };
  const first = toProtectedHoldWake({ roundState, alreadyDone: false });
  assert.equal(first.done, true);
  assert.deepEqual(first.wake, [951]);
  assert.equal(first.next.prs[951].retry, true);
  assert.equal(first.next.prs[951].fingerprint, 'aa');
  assert.equal(first.next.prs[941].retry, false);
  assert.equal(first.next.prs[941].fingerprint, 'bb');
  assert.equal(first.next.prs[978].retry, true);
  const again = toProtectedHoldWake({ roundState: first.next, alreadyDone: true });
  assert.deepEqual(again.wake, []);
  assert.equal(again.next, first.next);
});

// ---- [MIVO-PATCH gate-bases] 通用一次性唤醒 ----
import { toOutcomeWake, toGateBaseWake } from './admission.mjs';

test('toGateBaseWake 只把 dependency/retarget 的行标 retry,其它 outcome(含 protected)不动', () => {
  const roundState = { version: 1, mode: 'review-only', prs: {
    11: { outcome: 'dependency', head: 'h' }, 12: { outcome: 'retarget', head: 'h' }, 13: { outcome: 'protected', head: 'h' },
    14: { outcome: 'findings', head: 'h' }, 15: { outcome: 'unchanged', head: 'h' }, 16: { outcome: 'dependency', retry: true, head: 'h' } } };
  const before = JSON.stringify(roundState);
  const result = toGateBaseWake({ roundState });
  assert.deepEqual(result.wake, [11, 12]);
  assert.equal(result.done, true);
  assert.equal(result.next.prs[11].retry, true);
  assert.equal(result.next.prs[12].retry, true);
  for (const pr of [13, 14, 15, 16]) assert.deepEqual(result.next.prs[pr], roundState.prs[pr], String(pr));
  assert.equal(JSON.stringify(roundState), before, '不改入参');
  assert.equal(result.next.mode, 'review-only');
});

test('toOutcomeWake:alreadyDone 不唤醒、非法编号跳过、空输入安全、wake 升序', () => {
  const roundState = { prs: { 30: { outcome: 'dependency' }, 5: { outcome: 'dependency' }, abc: { outcome: 'dependency' }, '-3': { outcome: 'dependency' }, 0: { outcome: 'dependency' } } };
  const done = toOutcomeWake({ roundState, alreadyDone: true, outcomes: ['dependency'] });
  assert.deepEqual(done, { done: true, wake: [], next: roundState });
  assert.deepEqual(toOutcomeWake({ roundState, outcomes: ['dependency'] }).wake, [5, 30]);
  assert.deepEqual(toOutcomeWake({ roundState, outcomes: [] }).wake, []);
  assert.deepEqual(toOutcomeWake({ roundState: null, outcomes: ['dependency'] }).wake, []);
  assert.deepEqual(toOutcomeWake({}).wake, []);
  assert.deepEqual(toOutcomeWake().wake, []);
});

test('toProtectedHoldWake 与 toOutcomeWake(protected) 结果一致', () => {
  const roundState = { prs: { 1: { outcome: 'protected' }, 2: { outcome: 'dependency' } } };
  assert.deepEqual(toProtectedHoldWake({ roundState }), toOutcomeWake({ roundState, outcomes: ['protected'] }));
});

test('toGateSkip(#141):只有 updatedAt 变了、上轮是等讨论/等 CI 且没有 retry、30 分钟内真判过门,才沿用上轮结论', () => {
  const now = Date.parse('2026-10-29T12:00:00Z');
  const candidate = (reasonCodes, changedFields = []) => ({ number: 7, head: 'h7', selectionDiagnostics: { reasonCodes, changedFields } });
  const previous = { fingerprintFields: { head: 'h7' }, outcome: 'threads-unresolved', reason: '1 条 conversation 未 resolve', retry: false };
  const lastGate = { head: 'h7', atMs: now - 10 * 60_000 };
  assert.deepEqual(toGateSkip({ candidate: candidate(['fingerprint-changed'], ['updatedAt']), previous, lastGate, nowMs: now }),
    { outcome: 'threads-unresolved', reason: '1 条 conversation 未 resolve', retry: false });
  assert.deepEqual(toGateSkip({ candidate: candidate(['fingerprint-changed'], ['updatedAt']), previous: { ...previous, outcome: 'ci-pending' }, lastGate, nowMs: now }),
    { outcome: 'ci-pending', reason: '1 条 conversation 未 resolve', retry: false });
  // 要判门的情况
  for (const [label, args] of [
    ['ci 也变了', { candidate: candidate(['fingerprint-changed'], ['ci', 'updatedAt']) }],
    ['没有基线', { candidate: candidate(['no-baseline']) }],
    ['重试窗口到了', { candidate: candidate(['retry', 'retry-window-expired']) }],
    ['只因 retry 被选中(上轮动作失败要重试,单审 P2)', { candidate: candidate(['retry']), previous: { ...previous, retry: true } }],
    ['只有 updatedAt 变了但上轮标了 retry', { previous: { ...previous, retry: true } }],
    ['指纹变了且也带 retry', { candidate: candidate(['fingerprint-changed', 'retry'], ['updatedAt']) }],
    ['指纹变了但说不出哪项', { candidate: candidate(['fingerprint-changed', 'fingerprint-mismatch-unattributed']) }],
    ['上轮是 bot-pending(和时间有关)', { previous: { ...previous, outcome: 'bot-pending' } }],
    ['上轮是 protected', { previous: { ...previous, outcome: 'protected' } }],
    ['round-state 的 head 不同', { previous: { ...previous, fingerprintFields: { head: 'old' } } }],
    ['round-state 行只有顶层 head(生产不写这个字段)', { previous: { ...previous, fingerprintFields: undefined, head: 'h7' } }],
    ['从没真判过门', { lastGate: undefined }],
    ['上次真判门是别的 head', { lastGate: { ...lastGate, head: 'old' } }],
    ['距上次真判门满 30 分钟', { lastGate: { ...lastGate, atMs: now - GATE_SKIP_MAX_MS } }],
    ['时钟倒退', { lastGate: { ...lastGate, atMs: now + 60_000 } }],
  ]) {
    assert.equal(toGateSkip({ candidate: candidate(['fingerprint-changed'], ['updatedAt']), previous, lastGate, nowMs: now, ...args }), null, label);
  }
  // #155:上次真判门确认没有动作才带空 gate.actions(可提前释放);有动作、旧记录没写 actions 的不带
  const skip = (actions) => toGateSkip({ candidate: candidate(['fingerprint-changed'], ['updatedAt']), previous, lastGate: { ...lastGate, actions }, nowMs: now });
  assert.deepEqual(skip(0).gate, { actions: [] });
  assert.equal('gate' in skip(1), false);
  assert.equal('gate' in skip(null), false);
  assert.equal('gate' in skip(undefined), false);
  assert.equal(isGateSkipCandidate(undefined), false, '候选名单里找不到这一项');
});

test('toGateSkip(#155):用生产 nextRoundState 写出的行,下一轮只有 updatedAt 变了时跳过', async () => {
  const ROUND = await import('../../review-pr/scripts/review-round.mjs');
  const now = Date.parse('2026-10-30T00:00:00Z');
  const row = (updatedAt) => ({ number: 7, title: 't7', url: 'https://github.com/o/r/pull/7', createdAt: new Date(now - 3_600_000).toISOString(),
    head: '7'.repeat(40), headRefName: 'pr-7', baseRefName: 'main', base: 'a'.repeat(40), updatedAt, isDraft: false, unresolved: 1,
    ci: 'SUCCESS', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' });
  const first = ROUND.createCandidateList({ repo: 'o/r', snapshot: [row(new Date(now).toISOString())], now, mode: 'review-only' });
  const plan = ROUND.makeReviewPlan(first, [{ pr: 7, ok: true, meta: { state: 'OPEN', headRefOid: '7'.repeat(40) }, dependencies: [] }]);
  const item = plan.groups[0].prs[0];
  const result = { runId: plan.runId, mode: plan.mode, pr: 7, head: item.head, base: item.base, enteredReview: false, reviewed: false,
    reviewClean: false, merged: false, outcome: 'threads-unresolved', reason: '1 条 conversation 未 resolve', errors: [], gate: { actions: [] } };
  const state = ROUND.nextRoundState(plan, ROUND.collectRoundResults(plan, [result]), {}, now);
  assert.equal(state.prs[7].head, undefined, '生产行没有顶层 head');
  const second = ROUND.createCandidateList({ repo: 'o/r', snapshot: [row(new Date(now + 60_000).toISOString())], state, now: now + 60_000, mode: 'review-only' });
  const [candidate] = second.candidates;
  assert.deepEqual(candidate.selectionDiagnostics.reasonCodes, ['fingerprint-changed']);
  assert.deepEqual(candidate.selectionDiagnostics.changedFields, ['updatedAt']);
  assert.deepEqual(toGateSkip({ candidate, previous: state.prs[7], lastGate: { head: candidate.head, atMs: now }, nowMs: now + 60_000 }),
    { outcome: 'threads-unresolved', reason: '1 条 conversation 未 resolve', retry: false });
});

test('canReleaseDeferredGate(#155):跳过判门写出的等讨论结果(gate.actions 为空)可以提前释放', () => {
  const task = { pr: 7, head: 'h7', base: 'b', phase: 'complete', agentId: 'mini-gate:7:x' };
  const skipped = { runId: 'R1', mode: 'review-only', pr: 7, head: 'h7', base: 'b', enteredReview: false, reviewed: false,
    outcome: 'threads-unresolved', reason: 'x', retry: false, errors: [], gateSkipped: true, gate: { actions: [] } };
  assert.equal(canReleaseDeferredGate({ task, result: skipped, roundId: 'R1' }), true);
  assert.equal(canReleaseDeferredGate({ task, result: { ...skipped, gate: undefined }, roundId: 'R1' }), false, '不带 gate 的旧写法不能释放');
});

test('toParallelLimit(#142):上限取配置值和在线 runner 数中较小的一个;读失败用上一次成功读数', () => {
  assert.deepEqual(toParallelLimit({ maxParallel: 40, online: 40 }), { limit: 40, online: 40, readFailed: false, short: false });
  assert.deepEqual(toParallelLimit({ maxParallel: 40, online: 35 }), { limit: 35, online: 35, readFailed: false, short: true });
  assert.deepEqual(toParallelLimit({ maxParallel: 10, online: 40 }), { limit: 10, online: 40, readFailed: false, short: false });
  assert.equal(toParallelLimit({ maxParallel: 40, online: 0 }).limit, 0, '一个都不在线就不派');
  // SC7:读失败
  assert.deepEqual(toParallelLimit({ maxParallel: 40, online: null, lastOnline: 30 }), { limit: 30, online: 30, readFailed: true, short: true });
  assert.deepEqual(toParallelLimit({ maxParallel: 20, online: null, lastOnline: 30 }), { limit: 20, online: 30, readFailed: true, short: false });
  assert.deepEqual(toParallelLimit({ maxParallel: 40, online: null }), { limit: 40, online: null, readFailed: true, short: false });
});

test('toOnlineRunners(#142):只数带标签且在线的 runner;返回不完整按读失败', () => {
  const runner = (status, ...labels) => ({ status, labels: labels.map((name) => ({ name })) });
  const payload = { total_count: 4, runners: [runner('online', 'self-hosted', 'mivo-review'), runner('online', 'mivo-review'),
    runner('offline', 'mivo-review'), runner('online', 'other')] };
  assert.equal(toOnlineRunners(payload, 'mivo-review'), 2);
  assert.equal(toOnlineRunners({ ...payload, total_count: 150 }, 'mivo-review'), null, '分页没读全');
  for (const bad of [null, [], {}, { runners: [] }, { total_count: 1 }]) assert.equal(toOnlineRunners(bad, 'mivo-review'), null);
});

// 2026-11-03 #171:GitHub 还没算完能否合并时判 mergeable-pending,和 bot-pending 一样提前释放、下一轮带 retry 重判;不走「没变就不重判」。
test('#171 mergeable-pending 提前释放,下一轮带 retry 重判,toGateSkip 不沿用', () => {
  const task = { pr: 1171, head: 'head', base: 'base', phase: 'complete', agentId: 'mini-gate:1171:done' };
  const result = { pr: 1171, head: 'head', base: 'base', runId: 'round', mode: 'review-only', outcome: 'mergeable-pending',
    enteredReview: false, reviewed: false, errors: [], gate: { stage: 'gate', actions: [] } };
  assert.equal(canReleaseDeferredGate({ task, result, roundId: 'round' }), true);
  const next = withDeferredGateRetries({ version: 1, mode: 'review-only', prs: { 1171: { outcome: 'mergeable-pending', retry: false } } },
    [{ runId: 'round', manifest: { createdAt: '2026-11-03T01:00:00Z' }, released: { 1171: { reason: 'gate-deferred', roundId: 'round' } } }]);
  assert.equal(next.prs[1171].retry, true);
  const candidate = { number: 1171, head: 'h', selectionDiagnostics: { reasonCodes: ['fingerprint-changed'], changedFields: ['updatedAt'] } };
  assert.equal(toGateSkip({ candidate, previous: { fingerprintFields: { head: 'h' }, outcome: 'mergeable-pending', reason: 'x', retry: false },
    lastGate: { head: 'h', atMs: 1_000_000 }, nowMs: 1_000_000 + 60_000 }), null);
});

// ── #289 同一 head 重派什么都做不了时不派(toSameHeadSkip)──────────────────────────
// 基准夹具照 #108 b8c517a 2026-12-10T13:52Z 的真实状态:上次干净通过、审查机批准和 merge-ready 都在,主干前进 CLEAN→BEHIND。
const SH = 'b8c517aadbb43f00eb972590508e26382bdd650c';
const SH_OLD = '0e9048dd77d3b6c23ea26ba008d889b90008b155';
const SH_LABEL = 'mivo-review:merge-ready';
function shInput({ step = 1, candidate = {}, diagnostics = {}, previous = {}, record = {}, live = {}, verdict, labels, gateResult = { errors: [] }, mergeReadyDropped = false,
  gateDecision = { stage: 'review', actions: [], ...(step === 2 ? { pendingGates: ['reviewer-threads'] } : {}) }, reviewDecision = step === 2 ? 'CHANGES_REQUESTED' : null } = {}) {
  const base = step === 1
    ? { outcome: 'review-only', reviewClean: true, approval: { status: 'verified', head: SH } }
    : { outcome: 'findings', reviewClean: false };
  return {
    candidate: { head: SH, ...candidate, selectionDiagnostics: { reasonCodes: ['fingerprint-changed'], baseline: 'available', changedFields: ['mergeStateStatus'], ...diagnostics } },
    previous: { fingerprintFields: { head: SH }, retry: false, retryAt: null, ...base, ...previous },
    record: { cleanHead: step === 1 ? SH : null, ...record },
    live: { meta: { headRefOid: SH, reviewDecision, labels: labels ?? (step === 1 ? ['shared', SH_LABEL] : ['shared']) },
      gate: { reviewerVerdict: verdict === undefined ? { state: step === 1 ? 'APPROVED' : 'CHANGES_REQUESTED', commitId: SH } : verdict, selfFindingsAtHead: null }, ...live },
    gateResult, gateDecision, mergeReadyLabel: SH_LABEL, mergeReadyDropped,
  };
}

test('#289 第一步:上次干净通过、当前 head 上审查身份的批准还在、merge-ready 已挂、入选只因状态变化 → 不派(clean-settled)', () => {
  for (const changedFields of [['mergeStateStatus'], ['mergeStateStatus', 'updatedAt'], ['reviewDecision', 'mergeStateStatus', 'updatedAt'], ['updatedAt']]) {
    const skip = admission.toSameHeadSkip(shInput({ diagnostics: { changedFields } }));
    assert.equal(skip?.step, 'clean-settled', changedFields.join(','));
    assert.deepEqual(skip.changedFields, changedFields);
    assert.match(skip.reason, /同一版本已审完,收尾已到位/);
  }
});

test('#289 第二步:上次发了修改意见、head 相同、只有 mergeable/mergeStateStatus 变、updatedAt 没变 → 不派(findings-base-moved)', () => {
  for (const changedFields of [['mergeStateStatus'], ['mergeable', 'mergeStateStatus']]) {
    assert.equal(admission.toSameHeadSkip(shInput({ step: 2, diagnostics: { changedFields } }))?.step, 'findings-base-moved', changedFields.join(','));
  }
  // 之后判门因这条修改意见停住、round-state 这一行被写成 changes-requested,也算
  assert.equal(admission.toSameHeadSkip(shInput({ step: 2, previous: { outcome: 'changes-requested' } }))?.step, 'findings-base-moved');
  // 作者就是审查账号:没有 CR,只有当前 head 上的问题清单
  const self = shInput({ step: 2, verdict: null });
  self.live.gate.selfFindingsAtHead = { id: 1, submittedAt: '2026-12-10T01:17:43Z' };
  assert.equal(admission.toSameHeadSkip(self)?.step, 'findings-base-moved');
});

test('#289 SC4:必须照旧派的情况一条都不拦', () => {
  const cases = {
    '新 head(上一行是旧 head)': shInput({ previous: { fingerprintFields: { head: SH_OLD } } }),
    '新 head(候选 head 与 live 不一致)': shInput({ live: { meta: { headRefOid: SH_OLD, labels: [SH_LABEL] } } }),
    '上次 error': shInput({ previous: { outcome: 'error', reviewClean: false, retry: true } }),
    '上次 state-changed / 取消': shInput({ previous: { outcome: 'state-changed', reviewClean: false } }),
    '上次带 retry 标记': shInput({ previous: { retry: true } }),
    '上次有 retryAt(等 CI / 机器人)': shInput({ previous: { retryAt: '2026-12-10T22:00:00+08:00' } }),
    '前置门恢复但 merge-ready 没挂(要补挂)': shInput({ labels: ['shared'] }),
    '这一轮刚摘了 merge-ready': shInput({ mergeReadyDropped: true }),
    '本机记录没有在这个 head 挂过 merge-ready': shInput({ record: { cleanHead: SH_OLD } }),
    '同 head 有收口全量补跑游标': shInput({ record: { pendingFinalFull: { head: SH, runId: '1' } } }),
    '当前 head 上没有审查身份的批准(补证据后批准)': shInput({ verdict: null }),
    '批准在旧 head 上': shInput({ verdict: { state: 'APPROVED', commitId: SH_OLD } }),
    '批准被撤(DISMISSED)': shInput({ verdict: { state: 'DISMISSED', commitId: SH } }),
    '#218 自解路径:审查身份最后是旧 CR': shInput({ verdict: { state: 'CHANGES_REQUESTED', commitId: SH_OLD } }),
    '批准回执不是 verified': shInput({ previous: { approval: { status: 'pending', head: SH } } }),
    '批准回执绑的是旧 head': shInput({ previous: { approval: { status: 'verified', head: SH_OLD } } }),
    '上次不是干净通过': shInput({ previous: { reviewClean: false } }),
    '判门本身有错误': shInput({ gateResult: { errors: ['x'] } }),
    '判门要重试': shInput({ gateResult: { retry: true, errors: [] } }),
    '读不到判门结论': shInput({ gateDecision: null }),
    '判门不是送审': shInput({ gateDecision: { stage: 'gate', actions: [] } }),
    '判门这一轮执行了动作(打回)': shInput({ gateDecision: { stage: 'review', actions: [{ script: 'request-changes' }] } }),
    '机器人迟发 thread(送审但不放行:bot-threads)': shInput({ diagnostics: { changedFields: ['unresolved', 'updatedAt'] }, gateDecision: { stage: 'review', actions: [], pendingGates: ['bot-threads'] } }),
    '挂起门 bot-threads(变化字段只有 updatedAt)': shInput({ diagnostics: { changedFields: ['updatedAt'] }, gateDecision: { stage: 'review', actions: [], pendingGates: ['bot-threads'] } }),
    '作者删了界面证据(ui-evidence)': shInput({ diagnostics: { changedFields: ['updatedAt'] }, gateDecision: { stage: 'review', actions: [], pendingGates: ['ui-evidence'] } }),
    '交接不完整(handoff)': shInput({ diagnostics: { changedFields: ['updatedAt'] }, gateDecision: { stage: 'review', actions: [], pendingGates: ['handoff'] } }),
    'PR 改指目标分支(base 变了)': shInput({ diagnostics: { changedFields: ['base', 'updatedAt'] } }),
    '未解决数变了': shInput({ diagnostics: { changedFields: ['unresolved', 'updatedAt'] } }),
    'CI 变了': shInput({ diagnostics: { changedFields: ['ci'] } }),
    '依赖变了': shInput({ diagnostics: { changedFields: ['dependencies'] } }),
    '主干前进 BEHIND 时别人发了 Request Changes': shInput({ diagnostics: { changedFields: ['reviewDecision', 'updatedAt'] }, reviewDecision: 'CHANGES_REQUESTED' }),
    '修改意见 + 判门这一轮执行了动作': shInput({ step: 2, gateDecision: { stage: 'review', actions: [{ script: 'notify' }], pendingGates: ['reviewer-threads'] } }),
    '入选含 approval-due': shInput({ diagnostics: { reasonCodes: ['fingerprint-changed', 'approval-due'] } }),
    '入选含 author-notice-due': shInput({ diagnostics: { reasonCodes: ['fingerprint-changed', 'author-notice-due'] } }),
    '入选是 no-baseline': shInput({ diagnostics: { reasonCodes: ['no-baseline'], baseline: 'missing', changedFields: [] } }),
    '入选是 retry': shInput({ diagnostics: { reasonCodes: ['retry'], changedFields: [] } }),
    '入选含 retry-window-expired': shInput({ diagnostics: { reasonCodes: ['fingerprint-changed', 'retry-window-expired'] } }),
    '入选含 merge-retry-due': shInput({ diagnostics: { reasonCodes: ['fingerprint-changed', 'merge-retry-due'] } }),
    '入选含 fix-watchdog': shInput({ diagnostics: { reasonCodes: ['fingerprint-changed', 'fix-watchdog'] } }),
    '基线不完整': shInput({ diagnostics: { baseline: 'partial' } }),
    '修改意见 + 有新评论或维护者裁决(updatedAt 变了,#124/#127 重判)': shInput({ step: 2, diagnostics: { changedFields: ['mergeStateStatus', 'updatedAt'] } }),
    '修改意见 + 未解决数变了': shInput({ step: 2, diagnostics: { changedFields: ['unresolved', 'mergeStateStatus'] } }),
    '修改意见 + CI 变了(#78 19ea2c3)': shInput({ step: 2, diagnostics: { changedFields: ['unresolved', 'ci', 'updatedAt'] } }),
    '修改意见 + 审查身份最后一条不在当前 head': shInput({ step: 2, verdict: { state: 'CHANGES_REQUESTED', commitId: SH_OLD } }),
    '修改意见 + 审查身份后来批准了': shInput({ step: 2, verdict: { state: 'APPROVED', commitId: SH } }),
    '修改意见 + 上次 error': shInput({ step: 2, previous: { outcome: 'error', retry: true } }),
    '上次是别的判门结论(threads-unresolved)': shInput({ step: 2, previous: { outcome: 'threads-unresolved' } }),
    '上一行缺失': { ...shInput(), previous: null },
    '候选缺诊断': { ...shInput(), candidate: { head: SH } },
  };
  for (const [name, input] of Object.entries(cases)) assert.equal(admission.toSameHeadSkip(input), null, name);
  assert.equal(admission.toSameHeadSkip(), null);
});
