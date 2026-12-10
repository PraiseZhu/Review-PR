#!/usr/bin/env node
// 只读回放「同一 PR 同一 head 的重复派发」在 #289 修复后会不会被拦(mivo/lib/admission.mjs toSameHeadSkip)。
// 每条重复派发还原派发当时的判定输入:
//   candidate  = 那一轮 candidates.json 里这个 PR(带 selectionDiagnostics);
//   previous   = 那一轮之前、最近一次给这个 PR 写过结果的轮次(results/pr-<N>.json)+ 那一轮的观察,按 round-state 的写法还原;
//   record     = 之前最近一次服务器结果(cleanHead = 服务器挂 merge-ready 的 head);
//   live       = 那一轮的 pr-<N>-live.json,补上派发时刻审查身份最后一条实质 review(gate.reviewerVerdict);
//   gateResult = dispatch-intent 里落盘的判门结果;gateDecision = 用当时的 context 重跑 decideGate(stage、动作数、挂起门);mergeReadyDropped = 当天日志里这一轮这个 head 有没有 merge-ready-dropped。
// 不调用任何写 GitHub 或派审的入口:只读 ledger、轮次目录、轮次日志,外加一次只读 `gh api .../reviews`(可用 --reviews-file 换成本地文件)。
//   node tools/replay-same-head-skip.mjs --repo xindong/cindy-mivo-plugin [--state-root ~/mivo-prereview/state/mivo] \
//     [--logs-dir ~/Library/Logs/mivo-prereview/mivo] [--since 2026-12-09T07:07:00Z] [--until 2026-12-10T14:44:00Z] [--dump <fixture.json>]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toSameHeadSkip } from '../mivo/lib/admission.mjs';
import { decideGate } from '../mivo/lib/gates.mjs';

const readJson = (file, fallback = null) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };

/** ledger 里 [since, until) 内、同 PR 同 head 在此前(含窗口外)已派过的 review 派发。 */
export function selectRepeatDispatches(ledger, { since = '', until = '9' } = {}) {
  const seen = new Set();
  const repeats = [];
  for (const entry of ledger) {
    const key = `${entry.pr}:${entry.head}`;
    if (entry.action === 'review' && entry.at >= since && entry.at < until && seen.has(key)) repeats.push(entry);
    seen.add(key);
  }
  return repeats;
}

/** 派发时刻(at)审查身份最后一条实质 review;服务器批准回执里记过的 review 用派发前最近一次回执的 head(GitHub 会把批准的 commit 挪到后来的 head)。 */
export function verdictAt(reviews, { at, logins, receiptHeads = {} }) {
  let latest = null;
  for (const review of reviews) {
    const login = String(review.user?.login ?? '').toLowerCase();
    if (!logins.includes(login) || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    if (!(review.submitted_at <= at) || (latest && review.submitted_at < latest.submittedAt)) continue;
    latest = { state: review.state, commitId: String(receiptHeads[review.id] ?? review.commit_id ?? '').toLowerCase(), id: review.id, submittedAt: review.submitted_at };
  }
  return latest;
}

/** round-state 一行的还原(review-round.mjs nextRoundState 的写法):只取判定用到的字段。 */
export function toPreviousRow({ candidate, result }) {
  if (!candidate || !result) return null;
  const retry = result.retry === true || ['error', 'state-changed', 'merge-queued', 'approval-pending'].includes(result.outcome)
    || result.approval?.status === 'pending' || Boolean(result.errors?.length);
  return { fingerprintFields: candidate.fingerprintFields, outcome: result.outcome, reviewClean: result.reviewClean === true,
    ...(result.approval ? { approval: result.approval } : {}), retry,
    retryAt: ['bot-pending', 'ci-pending', 'mergeable-pending'].includes(result.outcome) ? 'set' : null };
}

/** 夹具只留判定用到的字段(不带链接、评论、其它标签)。 */
export function toFixtureRow({ at, pr, head, input }) {
  const { candidate, previous, record, live, gateResult, gateDecision, mergeReadyLabel, mergeReadyDropped } = input;
  const d = candidate.selectionDiagnostics ?? {};
  return { at, pr, head, input: {
    candidate: { head: candidate.head, selectionDiagnostics: { reasonCodes: d.reasonCodes, baseline: d.baseline, changedFields: d.changedFields } },
    previous: previous && { fingerprintFields: { head: previous.fingerprintFields?.head }, outcome: previous.outcome, reviewClean: previous.reviewClean,
      ...(previous.approval ? { approval: { status: previous.approval.status, head: previous.approval.head } } : {}), retry: previous.retry, retryAt: previous.retryAt },
    record: { cleanHead: record.cleanHead },
    live: { meta: { headRefOid: live.meta.headRefOid, reviewDecision: live.meta.reviewDecision, labels: live.meta.labels.filter((label) => label === mergeReadyLabel) },
      gate: { reviewerVerdict: live.gate.reviewerVerdict && { state: live.gate.reviewerVerdict.state, commitId: live.gate.reviewerVerdict.commitId },
        selfFindingsAtHead: live.gate.selfFindingsAtHead } },
    gateResult, gateDecision: { stage: gateDecision.stage, actions: gateDecision.actions.map((a) => ({ script: a.script })), pendingGates: gateDecision.pendingGates },
    mergeReadyLabel, mergeReadyDropped,
  } };
}

/** 用还原好的输入跑判定:{at, pr, head, step}(step=null 表示修复后照旧派)。 */
export function replayRows(rows) {
  return rows.map((row) => {
    const skip = toSameHeadSkip(row.input);
    return { at: row.at, pr: row.pr, head: row.head.slice(0, 7), step: skip?.step ?? null, changedFields: row.input.candidate?.selectionDiagnostics?.changedFields ?? [] };
  });
}

function loadRounds(stateDir) {
  return readdirSync(stateDir).filter((name) => name.startsWith('round-')).map((name) => {
    const dir = join(stateDir, name);
    const manifest = readJson(join(dir, 'candidates.json'));
    return { dir, createdAt: manifest?.createdAt ? new Date(manifest.createdAt).toISOString() : '', manifest };
  }).filter((r) => r.manifest).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function collect({ repo, stateRoot, logsDir, since, until, reviewsOf }) {
  const ledger = readJson(join(stateRoot, 'mivo', 'dispatch-ledger.json'), []);
  const keyDir = readdirSync(stateRoot).find((name) => existsSync(join(stateRoot, name, 'round-state.json')));
  const rounds = loadRounds(join(stateRoot, keyDir));
  const logEvents = readdirSync(logsDir).filter((n) => /^round-.*\.jsonl$/.test(n))
    .flatMap((n) => readFileSync(join(logsDir, n), 'utf8').split('\n').filter((line) => line.includes('"merge-ready-dropped"')))
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
  const rows = [];
  for (const entry of selectRepeatDispatches(ledger, { since, until })) {
    const round = rounds.find((r) => readJson(join(r.dir, `dispatch-intent-${entry.pr}.json`))?.dispatchId === entry.dispatchId);
    if (!round) { rows.push({ at: entry.at, pr: entry.pr, head: entry.head, missing: '找不到派发所在轮次' }); continue; }
    const intent = readJson(join(round.dir, `dispatch-intent-${entry.pr}.json`));
    const candidate = round.manifest.candidates.find((c) => c.number === entry.pr);
    const earlier = rounds.filter((r) => r.createdAt < round.createdAt && existsSync(join(r.dir, 'results', `pr-${entry.pr}.json`)));
    const prevRound = earlier.at(-1);
    const prevResult = prevRound ? readJson(join(prevRound.dir, 'results', `pr-${entry.pr}.json`)) : null;
    const prevCandidate = prevRound?.manifest.candidates.find((c) => c.number === entry.pr);
    const serverRound = [...earlier].reverse().find((r) => readJson(join(r.dir, 'results', `pr-${entry.pr}.json`))?.mivo?.runId);
    const server = serverRound ? readJson(join(serverRound.dir, 'results', `pr-${entry.pr}.json`)) : null;
    const record = { cleanHead: server?.mivo?.mergeReadyHead === server?.head ? server?.head : null };
    const live = readJson(join(round.dir, `pr-${entry.pr}-live.json`));
    // GitHub 在分支更新(合入主干)后会把仍有效的批准挪到新 head,REST 现在读到的 commit_id 是最后挪到的那个。
    // 派发当时的 commit 用派发之前最近一次服务器核实回执(approval.head,核实时 commit_id 等于它)代替。
    const receiptHeads = {};
    for (const r of earlier) {
      const res = readJson(join(r.dir, 'results', `pr-${entry.pr}.json`));
      if (res?.approval?.reviewId && res.approval.head && res.approval.verifiedAt <= entry.at) receiptHeads[res.approval.reviewId] = res.approval.head;
    }
    const reviewerVerdict = verdictAt(reviewsOf(entry.pr), { at: entry.at, logins: live?.reviewerIdentity?.logins ?? [], receiptHeads });
    const mergeReadyDropped = logEvents.some((e) => e.event === 'merge-ready-dropped' && e.pr === entry.pr && e.head === entry.head
      && e.at >= (live?.evidence?.observedAt ?? round.createdAt) && e.at <= entry.at);
    rows.push({ at: entry.at, pr: entry.pr, head: entry.head, input: {
      candidate: { head: candidate.head, selectionDiagnostics: candidate.selectionDiagnostics },
      previous: toPreviousRow({ candidate: prevCandidate, result: prevResult }),
      record,
      live: { meta: { headRefOid: live?.meta?.headRefOid, reviewDecision: live?.meta?.reviewDecision ?? null, labels: live?.meta?.labels ?? [] },
        gate: { reviewerVerdict, selfFindingsAtHead: live?.gate?.selfFindingsAtHead ?? null } },
      gateResult: { retry: intent?.gateResult?.retry === true, errors: intent?.gateResult?.errors ?? [] },
      gateDecision: (() => { const d = decideGate(live); return { stage: d.stage, actions: d.actions ?? [], pendingGates: d.pendingGates ?? [] }; })(),
      mergeReadyLabel: 'mivo-review:merge-ready',
      mergeReadyDropped,
    } });
  }
  return rows;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
  const repo = arg('--repo', 'xindong/cindy-mivo-plugin');
  const reviewsFile = arg('--reviews-file', null);
  const cache = reviewsFile ? readJson(reviewsFile, {}) : {};
  const reviewsOf = (pr) => (cache[pr] ??= JSON.parse(execFileSync('gh', ['api', `repos/${repo}/pulls/${pr}/reviews`, '--paginate', '--slurp'], { encoding: 'utf8' })).flat());
  const rows = collect({ repo, stateRoot: arg('--state-root', join(homedir(), 'mivo-prereview/state/mivo')),
    logsDir: arg('--logs-dir', join(homedir(), 'Library/Logs/mivo-prereview/mivo')),
    since: arg('--since', ''), until: arg('--until', '9'), reviewsOf });
  const dump = arg('--dump', null);
  if (dump) writeFileSync(dump, `${JSON.stringify(rows.filter((r) => r.input).map(toFixtureRow), null, 1)}\n`);
  const out = replayRows(rows.filter((r) => r.input));
  for (const row of out) console.log([row.at, `#${row.pr}`, row.head, row.step ?? '照旧派', row.changedFields.join(',')].join('\t'));
  const count = (step) => out.filter((r) => r.step === step).length;
  console.log(JSON.stringify({ repeats: out.length, cleanSettled: count('clean-settled'), findingsBaseMoved: count('findings-base-moved'), dispatched: count(null),
    missing: rows.filter((r) => !r.input).map((r) => ({ pr: r.pr, at: r.at, missing: r.missing })) }));
}
