// admission.mjs — Mini 前置审查的滚动接单:什么时候另开一轮、哪些 PR 不能进新一轮、held PR 何时唤醒。
//
// 已有轮次在等服务器审查时,每 3 分钟检查一次要不要另开一轮:
//   - 轮次重叠多久都照常接单(用户 2026-10-14:白天不停接单);所有轮次结束时进程退出,launchd 用新代码重启。
//     运行满 24 小时只是保险上限;检出新 SHA、维护者名单变化、部署暂停时停止接单,手上的跑完退出;
//   - 进入 06:00–07:00 维护窗口就停止接单(先于暂停判断),手上的跑完退出,07:00 后 launchd 拉起的进程照常接单;
//   - 暂停(额度或工具链)期间本次不接;
//   - 任何未结束的轮次还有未领取的任务时不接(先让它领完);
//   - 全进程在审(已派发还没收回结果的服务器 run,以及还不知道有没有派出的派发)达到 maxParallel 时不接,也不再领取任务。
// 同一个 PR 不能同时出现在两个未完成的轮次里(作者推了新提交、旧 run 已确认结束而提前释放的除外);
// 依赖在审 PR 的 PR 一起延后,否则它的指纹少了依赖 head,每个检查点都会被当成「有变化」的候选。纯函数,无 I/O。
export const ADMIT_INTERVAL_MS = 180_000;
export const MAX_ADMIT_MS = 24 * 60 * 60_000;
// 服务器审查的取消线:作业上限 160 分钟;执行超过 170 分钟才取消。排队单独计时:超过 30 分钟记慢,超过 120 分钟才取消。
export const MAX_EXEC_MINUTES = 170;
export const MAX_QUEUE_MINUTES = 120;
export const QUEUE_SLOW_MINUTES = 30;

/** 全进程还剩几个服务器审查槽位。rounds[i].inflight 是该轮已派发未收回的 run 数;已结束、失败的轮次也算。 */
// 同时在审的上限(#142):配置的 maxParallel 和在线 runner 数中较小的一个。Mini 派得比服务器槽位多,多出来的会在
// GitHub 上排队,排满 120 分钟就被取消重派。在线数每 3 分钟读一次;读不到时用上一次成功读数(没有就用配置值),并告警。
export const RUNNER_READ_EVERY_MS = 3 * 60_000;

/** 带 label 的在线 runner 数;返回不完整(分页没读全、字段不对)时返回 null,按读失败处理。 */
export function toOnlineRunners(payload, label) {
  const runners = payload?.runners;
  if (!Array.isArray(runners) || !Number.isInteger(payload.total_count) || runners.length < payload.total_count) return null;
  return runners.filter((r) => r?.status === 'online' && (r.labels ?? []).some((l) => l?.name === label)).length;
}

/** {limit, online, readFailed, short}:online 是这次读到的在线数(读失败传 null),lastOnline 是上一次成功读数。 */
export function toParallelLimit({ maxParallel, online = null, lastOnline = null }) {
  const readFailed = !Number.isInteger(online);
  const known = readFailed ? (Number.isInteger(lastOnline) ? lastOnline : null) : online;
  return { limit: known === null ? maxParallel : Math.min(maxParallel, known), online: known, readFailed,
    short: known !== null && known < maxParallel };
}

export function toFreeSlots({ rounds = [], maxParallel }) {
  const inflight = rounds.reduce((sum, r) => sum + (Number(r?.inflight) || 0), 0);
  return Math.max(0, maxParallel - inflight);
}

/** 这个检查点要不要另开一轮:{admit:true, freeSlots} 或 {admit:false, reason, close?}(close=从此不再接新轮)。 */
export function toAdmissionDecision({ nowMs, startedAtMs, maxRunMs = MAX_ADMIT_MS, closedReason = null,
  deployHold = false, paused = false, inWindow = true, rounds = [], maxParallel }) {
  if (closedReason) return { admit: false, reason: closedReason };
  if (nowMs - startedAtMs >= maxRunMs) return { admit: false, reason: 'max-runtime', close: true };
  if (deployHold) return { admit: false, reason: 'deploy-hold', close: true };
  if (!inWindow) return { admit: false, reason: 'maintenance-window', close: true };
  if (paused) return { admit: false, reason: 'paused' };
  if (rounds.some((r) => !r?.finished && (Number(r?.queued) || 0) > 0)) return { admit: false, reason: 'queued-backlog' };
  const freeSlots = toFreeSlots({ rounds, maxParallel });
  if (freeSlots <= 0) return { admit: false, reason: 'no-free-slot' };
  return { admit: true, freeSlots };
}

/**
 * 未完成轮次里的 PR(计划阶段被跳过的也算):这些 PR 不能进新一轮。
 * plan.released 里的 PR 除外:作者推了新提交、旧 run 已确认结束,已从这一轮提前释放(轮次目录的 mivo-released.json)。
 */
export function toBusyPrs(plans = []) {
  const busy = new Set();
  for (const plan of plans) {
    const released = new Set(Object.keys(plan?.released ?? {}).map(Number));
    const add = (value) => { const n = Number(value); if (Number.isSafeInteger(n) && n > 0 && !released.has(n)) busy.add(n); };
    for (const candidate of plan?.manifest?.candidates ?? []) add(candidate?.number);
    for (const group of plan?.groups ?? []) for (const item of group?.prs ?? []) add(item?.pr);
  }
  return busy;
}

// 判门已收尾、没进服务器审查的 PR 提前从轮次释放,不再等同轮别的 PR 的服务器审查跑完(状态标签曾因此晚摘 9~31 分钟)。
// 等 CI / 等机器人:照旧释放。等作者或等别的状态(冲突、要改、讨论未 resolve 等):只在判门没有执行任何动作时释放,
// 释放后下一轮会重判一次,有动作的结果(提醒、重跑 CI、确认 issue)重判会重复执行,所以留在原轮次。
const DEFERRED_GATE_OUTCOMES = new Set(['ci-pending', 'bot-pending', 'mergeable-pending']);
const IDLE_GATE_OUTCOMES = new Set(['conflict', 'changes-requested', 'ci-unknown', 'retarget', 'merge-blocked', 'threads-unresolved']);

export function canReleaseDeferredGate({ task, result, roundId, dispatchIntent = null }) {
  const releasable = DEFERRED_GATE_OUTCOMES.has(result?.outcome)
    || (IDLE_GATE_OUTCOMES.has(result?.outcome) && Array.isArray(result.gate?.actions) && result.gate.actions.length === 0);
  return task?.phase === 'complete' && String(task.agentId ?? '').startsWith(`mini-gate:${task.pr}:`)
    && dispatchIntent === null && result?.runId === roundId && result.pr === task.pr
    && result.head === task.head && result.base === task.base && result.mode === 'review-only'
    && result.enteredReview === false && result.reviewed === false && releasable
    && Array.isArray(result.errors) && result.errors.length === 0 && result.retry !== true;
}

export function withDeferredGateRetries(state, plans = []) {
  const prs = { ...(state?.version === 1 && state.mode === 'review-only' ? state.prs : {}) };
  for (const plan of plans) {
    for (const [number, released] of Object.entries(plan?.released ?? {})) {
      if (released.reason !== 'gate-deferred' || released.roundId !== plan.runId) continue;
      if (Date.parse(prs[number]?.roundCreatedAt ?? '') > Date.parse(plan.manifest?.createdAt ?? '')) continue;
      prs[number] = { ...prs[number], retry: true };
    }
  }
  return { ...state, version: 1, mode: 'review-only', prs };
}

/**
 * 草稿 PR 上要摘的标签:开放 issue 列表(REST,带 labels 和 pull_request)里挂着 label 的草稿 PR 编号,升序。
 * draftPrs 是 admit-candidates 快照里 isDraft 的编号;任一输入缺失或形状不对都返回空数组(读不到不摘)。
 */
export function toDraftMergeReadyPrs({ issues, draftPrs, label }) {
  if (!Array.isArray(issues) || !Array.isArray(draftPrs) || !label) return [];
  const drafts = new Set(draftPrs.map(Number));
  return issues
    .filter((issue) => issue?.pull_request && drafts.has(issue.number) && (issue.labels ?? []).some((l) => (typeof l === 'string' ? l : l?.name) === label))
    .map((issue) => issue.number)
    .sort((a, b) => a - b);
}

/** 新一轮要从快照里去掉的 PR:在审 PR,加上 round-state 里(传递地)依赖它们的 PR。 */
export function toExcludedPrs({ busyPrs = new Set(), roundState = {}, mode = 'review-only' }) {
  const excluded = new Set([...busyPrs].map(Number));
  if (roundState?.version !== 1 || roundState.mode !== mode) return excluded;
  const rows = Object.entries(roundState.prs ?? {});
  for (let grew = true; grew;) {
    grew = false;
    for (const [pr, row] of rows) {
      const n = Number(pr);
      if (excluded.has(n)) continue;
      if (!(row?.dependencyPrs ?? []).some((dep) => excluded.has(Number(dep)))) continue;
      excluded.add(n);
      grew = true;
    }
  }
  return excluded;
}

/**
 * 维护者确认 issue 有新留言(Slack「同意放行」同步过来)时唤醒对应 PR。
 * 在审 PR 先不唤醒、保留旧记录:现在写 retry 会被那一轮的 finalize 覆盖,放行就丢了;等它不在审时再触发。
 * 第一次见到的 issue:没有评论只记录;已经有评论(comments > 0)也要唤醒。issue 创建后最多隔一个周期才被第一次记录,
 * 维护者在这段时间里回复的「同意放行」否则要等到指纹再变化才被看到(受保护路径 PR 会白等)。多一次重判,没有副作用。
 */
/**
 * #68 上线前 round-state 里 outcome=protected 的 PR 指纹没变,下一轮会被当成 unchanged 跳过。
 * 只给这些记录标 retry=true 一次;不清空缓存,也不改其它 outcome。alreadyDone 后不再动。
 */
export function toProtectedHoldWake(args = {}) {
  return toOutcomeWake({ ...args, outcomes: ['protected'] });
}

/**
 * [MIVO-PATCH gate-bases] 通用一次性唤醒:round-state 里 outcome 命中 outcomes 的行标 retry=true 一次(不改入参)。
 * 已有 retry、编号不是正整数的行跳过;alreadyDone 后不再动。toProtectedHoldWake 是它的固定 outcomes 包装。
 */
export function toOutcomeWake({ roundState, alreadyDone = false, outcomes = [] } = {}) {
  if (alreadyDone) return { done: true, wake: [], next: roundState };
  const wanted = new Set(outcomes);
  const prs = roundState?.prs && typeof roundState.prs === 'object' ? roundState.prs : {};
  const nextPrs = { ...prs };
  const wake = [];
  for (const [pr, row] of Object.entries(prs)) {
    if (!wanted.has(row?.outcome) || row.retry === true) continue;
    const n = Number(pr);
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    nextPrs[pr] = { ...row, retry: true };
    wake.push(n);
  }
  wake.sort((a, b) => a - b);
  return { done: true, wake, next: { ...roundState, prs: nextPrs } };
}

/**
 * [MIVO-PATCH gate-bases] 门禁分支上线时,原先因叠放判定停在 dependency/retarget 的 PR 指纹没变,会被当成 unchanged。
 * 只给这些行标 retry 一次(其它 outcome、protected 的两次唤醒都不动)。
 */
export function toGateBaseWake(args = {}) {
  return toOutcomeWake({ ...args, outcomes: ['dependency', 'retarget'] });
}

export function toHeldWake({ issues = [], seen = {}, busyPrs = new Set() }) {
  const next = {};
  const wake = [];
  const deferred = [];
  for (const issue of issues) {
    if (issue?.pull_request) continue;
    // 审查熔断 issue(#209)同样靠新评论(「继续审」)唤醒。
    const m = String(issue?.title ?? '').match(/^(?:维护者确认|审查熔断) · PR #(\d+)/);
    if (!m) continue;
    const pr = Number(m[1]);
    const previous = seen[issue.number];
    const changed = Boolean(previous) && previous.updatedAt !== issue.updated_at;
    const firstSeenWithComments = !previous && Number(issue?.comments) > 0;
    if ((changed || firstSeenWithComments) && busyPrs.has(pr)) {
      // 首次见到的不记录:下个周期仍是首次,在审结束后照样唤醒。
      if (previous) next[issue.number] = previous;
      deferred.push(pr);
      continue;
    }
    next[issue.number] = { pr, updatedAt: issue.updated_at };
    if (changed || firstSeenWithComments) wake.push(pr);
  }
  return { next, wake, deferred };
}

/**
 * 上轮 outcome=ci-failed、已有快照聚合 ci=SUCCESS(或与上轮判定不同)时唤醒一次重判。
 * 不另打 GitHub:ci 用快照里的 statusCheckRollup.state。状态稳定后不重复唤醒,避免每 3 分钟重派。
 * watched = [{pr, head, ci}](round-state 里 outcome=ci-failed 的开放 PR,ci 来自 fingerprintFields);
 * observed = {pr: 当前聚合 ci},不传或没有该 key 时用 watched.ci;seen = {pr: {head, ci}};
 * busyPrs = 正在某一轮里的 PR(先推迟)。
 */
export function toCiWake({ watched = [], observed = {}, seen = {}, busyPrs = new Set() } = {}) {
  const next = {};
  const wake = [];
  const deferred = [];
  for (const { pr, head, ci } of watched) {
    const current = Object.prototype.hasOwnProperty.call(observed, pr) ? observed[pr] : ci;
    const previous = seen[pr]?.head === head ? seen[pr] : null;
    if (current !== 'SUCCESS') {
      if (previous) next[pr] = previous;
      continue;
    }
    if (previous?.ci === current) {
      next[pr] = { head, ci: current };
      continue;
    }
    if (busyPrs.has(pr)) {
      deferred.push(pr);
      if (previous) next[pr] = previous;
      continue;
    }
    wake.push(pr);
    next[pr] = { head, ci: current };
  }
  return { wake, deferred, next };
}

// 聚合唤醒用掉之后,按 Actions 运行状态再唤醒(#285)。每 5 分钟最多读 30 个 PR,一个 PR 一次 REST。
export const CI_RUNS_SWEEP_EVERY_MS = 5 * 60_000;
export const CI_RUNS_MAX_WATCHED = 30;

/**
 * head 上 Actions 运行的稳定结论(纯函数),口径与判门的 classifyHeadChecks 一致:忽略 ignoredPaths 里的 workflow,
 * 同名 workflow 只看最新一条(actions/runs 按创建时间倒序),cancelled / failure / timed_out / startup_failure 算失败。
 * 返回 {state, sig}:state = 'pass'(全部完成且没有失败) / 'fail' / 'pending'(没跑完或待批准);
 * sig 记每条最新 run 的 id、第几次运行和结论,重跑同一个 run 也会变。payload 形状不对返回 null(按没读到处理)。
 * queueCancelPaths(ciQueueCancelledWorkflows.paths):这些 workflow 的 cancelled 不算失败,只用来唤醒重判,放不放行由判门定(#287)。
 */
export function toActionsRunsState(payload, ignoredPaths = [], queueCancelPaths = []) {
  const runs = payload?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  const ignored = new Set((ignoredPaths ?? []).map(String));
  // #287:ciQueueCancelledWorkflows.paths 里的 workflow 排队被顶掉(cancelled)时,这里只当「可能已通过」去唤醒判门;
  // 判门(dropQueueCancelledRuns)再按检查汇总核对一个 job 没起、必需状态已成功,不满足仍判 ci-failed。
  const queueCancel = new Set((queueCancelPaths ?? []).map(String));
  const FAIL = new Set(['failure', 'startup_failure', 'timed_out', 'cancelled']);
  const seen = new Set();
  const latest = [];
  for (const run of runs) {
    if (ignored.has(String(run?.path ?? ''))) continue;
    if (seen.has(run?.name)) continue;
    seen.add(run?.name);
    latest.push(run);
  }
  let state = 'pass';
  for (const run of latest) {
    if (run?.status === 'completed' && run?.conclusion === 'cancelled' && queueCancel.has(String(run?.path ?? ''))) continue;
    if (FAIL.has(run?.conclusion) && run?.status === 'completed') state = 'fail';
    else if ((run?.status !== 'completed' || run?.conclusion === 'action_required') && state === 'pass') state = 'pending';
  }
  const sig = latest.map((run) => `${run?.name}#${run?.id}.${run?.run_attempt ?? 1}:${run?.status}/${run?.conclusion}`).sort().join('|');
  return { state, sig };
}

/**
 * 聚合唤醒已用掉、判门仍 ci-failed 的 PR,Actions 运行全部转绿时再唤醒一次重判(纯函数)。
 * 场景(#285):同一 head 上被取消的 run 没起 job、不进检查汇总,聚合 ci 一直是 SUCCESS;作者重跑同一个 run 转绿,
 * head 和聚合 ci 都不变,toCiWake 不会再唤醒。
 * watched = [{pr, head}];observed = {pr: toActionsRunsState 的结果},本次没读或没读到的不在里面;
 * seen = {pr: {head, sig}} 上次为它唤醒时的运行状态。同一 head、同一 sig 只唤醒一次;没转绿只读不唤醒;在审的 PR 先推迟。
 */
export function toCiRunsWake({ watched = [], observed = {}, seen = {}, busyPrs = new Set() } = {}) {
  const next = {};
  const wake = [];
  const deferred = [];
  for (const { pr, head } of watched) {
    const previous = seen[pr]?.head === head ? seen[pr] : null;
    const current = observed[pr];
    if (current?.state !== 'pass' || current.sig === previous?.sig) {
      if (previous) next[pr] = previous;
      continue;
    }
    if (busyPrs.has(pr)) {
      deferred.push(pr);
      if (previous) next[pr] = previous;
      continue;
    }
    wake.push(pr);
    next[pr] = { head, sig: current.sig };
  }
  return { wake, deferred, next };
}

/**
 * 还没结束的服务器 run 怎么办:排队和执行分开计时。run 是 REST 的 workflow run(runs 列表里的一项或 `actions/runs/<id>`),
 * 只用 run 级字段,不再逐个查 jobs。review-pr.yml 只有一个 job:run 变成 in_progress 就是 job 开始执行,
 * 这时 updated_at 停在开始执行的时刻(2026-10-29 实测与 job started_at 相差 1 秒内),执行时间从它算;
 * run_started_at 对第一次尝试等于 created_at,不能用。排队中的 run 按 created_at 算排队时间。
 * 返回 {phase, execMin?, queueMin?, cancel: 'exec'|'queue'|null, slow}。
 */
export function toRunTiming({ nowMs, run }) {
  const startedMs = run?.status === 'in_progress' ? Date.parse(run?.updated_at) : NaN;
  if (startedMs > 0) {
    const execMin = (nowMs - startedMs) / 60_000;
    return { phase: 'running', execMin, cancel: execMin > MAX_EXEC_MINUTES ? 'exec' : null, slow: false };
  }
  const queueMin = (nowMs - Date.parse(run?.created_at)) / 60_000;
  if (!Number.isFinite(queueMin)) return { phase: 'unknown', cancel: null, slow: false };
  return { phase: 'queued', queueMin, cancel: queueMin > MAX_QUEUE_MINUTES ? 'queue' : null, slow: queueMin > QUEUE_SLOW_MINUTES };
}

/**
 * `gh workflow run` 失败时这次派发算什么:带错误内容的 HTTP 4xx 是明确被拒(没派出,可以按失败重试);
 * 超时、断线、5xx 以及其它情况一律算「不知道有没有派出」,不能重发。
 */
export function toDispatchFailure({ stderr = '', error = null } = {}) {
  const text = String(stderr ?? '');
  const status = text.match(/\bHTTP 4\d\d\b/);
  if (error || !status) return 'unknown';
  return text.replace(status[0], '').replace(/[\s:]/g, '').length > 0 ? 'rejected' : 'unknown';
}

/**
 * 在 `gh api --paginate --slurp .../runs?created=>=…` 的分页结果里按 run 名「review-pr #<pr> <dispatch_id>」找自己派的 run。
 * complete=false 表示列表没拿全(total_count 比拿到的多),没找到也不能当作没派出。
 */
export function findDispatchRun(pages, { pr, dispatchId }) {
  const list = Array.isArray(pages) ? pages : pages ? [pages] : [];
  const runs = list.flatMap((page) => page?.workflow_runs ?? []);
  const title = `review-pr #${pr} ${dispatchId}`;
  const hit = runs.find((run) => run?.display_title === title);
  if (hit) return { runId: String(hit.id), complete: true };
  const total = Number(list[0]?.total_count);
  return { runId: null, complete: list.length > 0 && Number.isFinite(total) && runs.length >= total };
}

/**
 * 派发结果不明(runId 为 null)时能不能自动按「没派出去」收尾:查找结果完整(complete=true,列表拿全了)、里面没有这次派发
 * (runId 为 null)、距意图时间 intentAt 已满 30 分钟,三条都成立才返回 'not-submitted',否则 null(继续找)。
 * workflow_dispatch 的运行通常几秒内就出现在列表里,30 分钟后完整列表里还没有就当没派出去。查询失败、列表没拿全、
 * intentAt 读不懂都返回 null,仍走原来的 60 分钟 dispatch-unresolved 报警和人工解除。
 */
export const DISPATCH_AUTO_RESOLVE_MS = 30 * 60_000;
export function toDispatchAutoResolution({ found, intentAt, nowMs }) {
  if (!found || found.runId || found.complete !== true) return null;
  const intentMs = Date.parse(intentAt);
  if (!Number.isFinite(intentMs) || !Number.isFinite(nowMs)) return null;
  return nowMs - intentMs >= DISPATCH_AUTO_RESOLVE_MS ? 'not-submitted' : null;
}

/**
 * 判门要不要跳过(#141):这次被选中只是因为更新时间变了(打标签、留言),head、CI、讨论状态都没变,
 * 而上轮的结论只有 head、CI 或讨论状态变了才会解开时,不重判、沿用上轮结论。2026-10-29 Mini 上 24 小时 295 次判门里
 * 83 次是只有 updatedAt 变了。上轮标了 retry(动作失败、提醒没发出去等)的一律照常重判,失败的动作要重试(单审 P2)。
 * 只认两种结论:threads-unresolved(等作者 resolve,未解决数变了才解开)、ci-pending(等 CI,ci 变了才解开;retryAt 到了
 * 会带 retry-window-expired 重新判)。和时间有关的(bot-pending、维护者确认、受保护路径、出错重试)照常每轮重判。
 * 兜底:同一 head 距上次真正判门满 GATE_SKIP_MAX_MS 就重判。
 * candidate 是候选名单里的这一项(带 selectionDiagnostics),previous 是 round-state 里这个 PR 的行,
 * lastGate 是上次真正判门的 {head, atMs}。返回 {outcome, reason, retry} 或 null(要判门)。
 */
export const GATE_SKIP_OUTCOMES = Object.freeze(['threads-unresolved', 'ci-pending']);
export const GATE_SKIP_MAX_MS = 30 * 60_000;
/** 只看候选名单这一项能不能跳过(不读 round-state):被选中的原因只有「指纹变了,且只有 updatedAt 变了」。 */
export function isGateSkipCandidate(candidate) {
  const diagnostics = candidate?.selectionDiagnostics;
  const codes = diagnostics?.reasonCodes ?? [];
  if (codes.length !== 1 || codes[0] !== 'fingerprint-changed') return false;
  const fields = diagnostics.changedFields ?? [];
  return fields.length === 1 && fields[0] === 'updatedAt';
}

export function toGateSkip({ candidate, previous, lastGate, nowMs }) {
  if (!isGateSkipCandidate(candidate)) return null;
  // round-state 的行(review-round.mjs nextRoundState)没有顶层 head,head 在 fingerprintFields 里(#155)。
  if (!candidate.head || previous?.fingerprintFields?.head !== candidate.head || !GATE_SKIP_OUTCOMES.includes(previous.outcome)) return null;
  if (previous.retry === true) return null;
  const age = nowMs - Number(lastGate?.atMs);
  if (lastGate?.head !== candidate.head || !(age >= 0 && age < GATE_SKIP_MAX_MS)) return null;
  // 上次真判门确认没有执行动作(gate-last 记了 actions: 0)时才写空的 gate.actions,和没有动作的真判门一样可以提前释放;
  // 有动作或旧记录没写 actions 的不带 gate,留在原轮次,不让释放后的重判把提醒、确认 issue 这类动作再做一遍(#155)。
  return { outcome: previous.outcome, reason: String(previous.reason || previous.outcome), retry: false,
    ...(lastGate.actions === 0 ? { gate: { actions: [] } } : {}) };
}


/**
 * 同一 head 重派能不能不派(#289)。服务器审完会自己写 PR(Approve、贴 merge-ready、发修改意见),这些写入改了
 * reviewDecision / mergeStateStatus / unresolved / updatedAt,下一轮就当成「状态有变化」再送审一次;服务器同 head 只会沿用结论,
 * 什么也做不了,却占一个槽位 3~4 分钟。判门送审前在这里拦,两种情况(全部条件成立才拦,缺一样照旧派):
 *
 * 第一步 clean-settled:上次干净通过、收尾已到位。
 *   - 入选原因只有 fingerprint-changed(没有 retry、approval-due、author-notice-due 等待办),基线完整,
 *     变化字段只在 reviewDecision / mergeable / mergeStateStatus / updatedAt 里(改了 base、未解决数、CI、依赖都照旧派);
 *   - 上一行(round-state)就是当前 head、没有 retry / retryAt,outcome=review-only、reviewClean,批准回执 verified 且绑当前 head;
 *   - 本机记录 cleanHead 就是当前 head(服务器在这个 head 上挂过 merge-ready),没有这个 head 的收口全量补跑游标;
 *   - 审查身份最后一条实质 review 是当前 head 上的 APPROVED(没被撤、没被自己的 CR 盖掉);
 *   - 本轮前置门通过(调用方只在送审路径调用),而且没有「送审但不放行」的挂起门(pendingGates:机器人 / 审查机 thread、
 *     界面证据、交接)、这一轮判门没有执行动作、没有错误或重试;GitHub 的 reviewDecision 不是 CHANGES_REQUESTED
 *     (主干前进成 BEHIND 时判门不看别人的 Request Changes,要交给服务器摘 merge-ready);merge-ready 现在挂着、这一轮也没摘。
 * 第二步 findings-base-moved:上次发了修改意见、只是主干前进。
 *   - 入选原因只有 fingerprint-changed,变化字段只在 mergeable / mergeStateStatus 里(updatedAt 没变:没有新评论、裁决);
 *   - 上一行就是当前 head、没有 retry / retryAt,outcome=findings(服务器发了修改意见),或 changes-requested(之后判门因这条
 *     修改意见停住、覆盖了这一行);
 *   - 修改意见已在当前 head 上发出:审查身份最后一条实质 review 是当前 head 上的 CHANGES_REQUESTED,或作者就是审查账号时
 *     当前 head 上的问题清单(gate.selfFindingsAtHead);
 *   - 没有这个 head 的收口全量补跑游标,这一轮判门没有执行动作、没有错误或重试(上次已有的审查机 thread 挂起门不算新情况)。
 * 任一项读不到(字段缺失、形状不对)都按「不成立」处理,照旧派。返回 {step, reason, changedFields} 或 null。
 */
export const SAME_HEAD_SKIP_REASONS = Object.freeze({
  'clean-settled': '同一版本已审完,收尾已到位(批准和 merge-ready 都在),沿用上次结论,不再送服务器',
  'findings-base-moved': '同一版本已发过修改意见,只是主干前进,沿用上次结论,等作者推新提交',
});
const BASE_MOVE_FIELDS = new Set(['mergeable', 'mergeStateStatus']);
const SETTLED_FIELDS = new Set(['reviewDecision', 'mergeable', 'mergeStateStatus', 'updatedAt']);
const FINDINGS_OUTCOMES = new Set(['findings', 'changes-requested']);

export function toSameHeadSkip({ candidate, previous, record, live, gateResult, gateDecision, mergeReadyLabel, mergeReadyDropped = false } = {}) {
  const head = String(candidate?.head ?? '');
  const diagnostics = candidate?.selectionDiagnostics;
  const codes = diagnostics?.reasonCodes;
  const changedFields = diagnostics?.changedFields;
  if (!/^[0-9a-f]{40}$/i.test(head) || !Array.isArray(codes) || codes.length !== 1 || codes[0] !== 'fingerprint-changed') return null;
  if (diagnostics.baseline !== 'available' || !Array.isArray(changedFields) || changedFields.length === 0) return null;
  if (!previous || previous.fingerprintFields?.head !== head || previous.retry === true || previous.retryAt) return null;
  if (live?.meta?.headRefOid !== head) return null;
  if (gateResult?.retry === true || (gateResult?.errors ?? []).length > 0) return null;
  // 判门这一轮执行了动作(打回、提醒等)就是有新情况,照旧派;读不到判门结论也照旧派。
  if (gateDecision?.stage !== 'review' || !Array.isArray(gateDecision.actions) || gateDecision.actions.length > 0) return null;
  if (record?.pendingFinalFull?.head === head) return null;
  const verdict = live?.gate?.reviewerVerdict;
  const verdictAtHead = (state) => verdict?.state === state && verdict.commitId === head.toLowerCase();
  if (previous.outcome === 'review-only') {
    const labels = Array.isArray(live?.meta?.labels) ? live.meta.labels : [];
    const settled = changedFields.every((field) => SETTLED_FIELDS.has(field))
      && (gateDecision.pendingGates ?? []).length === 0 && live?.meta?.reviewDecision !== 'CHANGES_REQUESTED'
      && previous.reviewClean === true && previous.approval?.status === 'verified' && previous.approval.head === head
      && record?.cleanHead === head && verdictAtHead('APPROVED')
      && Boolean(mergeReadyLabel) && labels.includes(mergeReadyLabel) && mergeReadyDropped !== true;
    return settled ? { step: 'clean-settled', reason: SAME_HEAD_SKIP_REASONS['clean-settled'], changedFields: [...changedFields] } : null;
  }
  // 上次服务器发了修改意见(findings),或之后判门已因这条修改意见停住(changes-requested,会覆盖 round-state 这一行):
  // 两种都要求审查身份的修改意见确实在当前 head 上,别人的 Request Changes 不算。
  if (FINDINGS_OUTCOMES.has(previous.outcome)) {
    const baseOnly = changedFields.every((field) => BASE_MOVE_FIELDS.has(field));
    const posted = verdictAtHead('CHANGES_REQUESTED') || Boolean(live?.gate?.selfFindingsAtHead);
    return baseOnly && posted ? { step: 'findings-base-moved', reason: SAME_HEAD_SKIP_REASONS['findings-base-moved'], changedFields: [...changedFields] } : null;
  }
  return null;
}
