// publish 之后在旧 thread 里回复「已修复,由盯梢关闭」的编排契约(Review-PR #115,#185 起只回复、不关闭):什么时候调用 runner、传什么、失败怎么办。
// runner 用替身(记录 stdin 请求、回放预设回执);runner 自己和生产写入路径的行为见 lib/resolve-fixed-threads.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, cpSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const LIB_DIR = join(SERVER_DIR, '..', 'lib');
const SHA = 'a'.repeat(40);
const OLD = '1'.repeat(12);
const FINDING_ID = '123456789abc';
const RUN_URL = 'https://github.com/xindong/mivo-canvas-plugin/actions/runs/42';
const REVIEWER = 'reviewer-bot';
const REPORT = ['## Findings', '无', '## Rule coverage', 'AGENTS.md', '## Verification', '未执行', '## Overall', 'pass —— 没有 P0/P1/P2。'].join('\n');
const DIFF = ['diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,1 +1,2 @@', ' keep', '+added'].join('\n');
const AUTHOR = { code: 'independent-approval-required', reason: '当前 viewer 是 PR 作者，未核验到另一位维护者的有效 Approve，不能自批' };
const THREADS = { code: 'threads-unresolved', reason: '仍有 conversation 未 resolve' };
const PASS_GATES = { ok: true, headVerified: true, baseVerified: true, threadsVerified: true, unresolvedThreads: [], ci: { status: 'pass' },
  mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', canMerge: false, codeScanning: { rules: [], rulesError: null, checks: [] } };

const oldThread = (patch = {}) => ({ id: 'PRRT_1', isResolved: false, path: 'src/a.ts',
  comments: [{ id: 'c1', author: { login: REVIEWER }, body: `[P1] 旧问题\n\n<!-- mivo-finding key=${FINDING_ID} round=1 head=${OLD} -->` }], ...patch });

function makeRoot({ runnerSummary }) {
  const root = mkdtempSync(join(tmpdir(), 'mivo-resolve-publish-'));
  for (const dir of [['mivo', 'lib'], ['mivo', 'server'], ['mivo', 'config'], ['review-pr', 'scripts', 'vendor']]) mkdirSync(join(root, ...dir), { recursive: true });
  for (const file of readdirSync(LIB_DIR).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) copyFileSync(join(LIB_DIR, file), join(root, 'mivo', 'lib', file));
  for (const file of ['review.mjs', 'codex.mjs', 'keys.mjs']) copyFileSync(join(SERVER_DIR, file), join(root, 'mivo', 'server', file));
  // prompt.mjs 加载时读统一分级(单一来源 mivo/config/severity.md)。
  copyFileSync(join(LIB_DIR, '..', 'config', 'severity.md'), join(root, 'mivo', 'config', 'severity.md'));
  const scripts = join(SERVER_DIR, '..', '..', 'review-pr', 'scripts');
  for (const file of ['self-write-receipts.mjs', 'gh-read-route.mjs', 'gate-bases.mjs', 'reviewer-identity.mjs']) copyFileSync(join(scripts, file), join(root, 'review-pr', 'scripts', file));
  // [MIVO-PATCH gate-bases] review.mjs 按目标分支取检查名:要规则配置里的 gateBases。
  mkdirSync(join(root, 'review-pr', 'config'), { recursive: true });
  copyFileSync(join(SERVER_DIR, '..', '..', 'review-pr', 'config', 'pr-rules.json'), join(root, 'review-pr', 'config', 'pr-rules.json'));
  const reviewRoot = join(SERVER_DIR, '..', '..', 'review-pr');
  cpSync(join(reviewRoot, 'config', 'repos'), join(root, 'review-pr', 'config', 'repos'), { recursive: true });
  for (const file of ['lib.mjs', 'runtime-io.mjs', 'repo-profile.mjs']) copyFileSync(join(reviewRoot, 'scripts', file), join(root, 'review-pr', 'scripts', file));
  copyFileSync(join(scripts, 'vendor', 'gh-app-classify.mjs'), join(root, 'review-pr', 'scripts', 'vendor', 'gh-app-classify.mjs'));
  writeFileSync(join(root, 'review-pr', 'scripts', 'finish-reviewed-pr.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
const out = JSON.parse(readFileSync(process.env.STUB_FINISH, 'utf8'));
writeFileSync(process.argv[process.argv.indexOf('--result-file') + 1], JSON.stringify(out));
console.log(JSON.stringify(out));
`);
  writeFileSync(join(root, 'review-pr', 'scripts', 'pre-merge-check.mjs'), `console.log(JSON.stringify(${JSON.stringify(PASS_GATES)})); process.exit(2);\n`);
  // runner 替身:把 stdin 请求原样记下来,回放预设回执(或按 runnerSummary 为 'CRASH' 时返回非 JSON)
  writeFileSync(join(root, 'mivo', 'lib', 'resolve-fixed-threads.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
appendFileSync(process.env.STUB_RUNNER_LOG, readFileSync(0, 'utf8') + '\\n');
if (${JSON.stringify(runnerSummary)} === 'CRASH') { console.error('boom'); process.exit(1); }
console.log(JSON.stringify(${JSON.stringify(runnerSummary)}));
`);
  return root;
}

function fakeGh(dir) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'gh-calls.jsonl');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + '\\n');
if (args.includes('--paginate')) { process.stdout.write('[[]]'); process.exit(0); }
if (args.includes('DELETE')) { process.stderr.write('HTTP 404'); process.exit(1); }
if (args.length === 2 && args[0] === 'api' && args[1] === 'repos/xindong/mivo-canvas-plugin/pulls/7') { process.stdout.write(JSON.stringify({ head: { sha: ${JSON.stringify(SHA)} }, labels: [], updated_at: new Date(Date.now() - 1000).toISOString() })); process.exit(0); }
process.stdout.write(JSON.stringify({ id: 5, updated_at: new Date().toISOString() }));
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return { bin };
}

// 默认场景:作者是审查账号 + 还有未 resolve 的讨论 → 走 advisory 评论(本轮新发的报告评论,id=5)。
function setup({ threads = [oldThread()], mode = 'live', scopeMode = 'full', runnerSummary = { ok: true, status: 'completed', skippedReason: null, plannedCount: 1, repliedCount: 1, items: [{ id: 'PRRT_1', key: FINDING_ID, status: 'replied', commentId: 'reply-PRRT_1' }], warnings: [] },
  receipt = null, pendingGates = [] } = {}) {
  const root = makeRoot({ runnerSummary });
  const work = join(root, 'work');
  for (const dir of ['input', 'out', 'repo']) mkdirSync(join(work, dir), { recursive: true });
  writeFileSync(join(work, 'input', 'context.json'), JSON.stringify({ pr: 7, meta: {}, approvalPolicy: { viewer: REVIEWER }, history: { reviewThreads: threads } }));
  writeFileSync(join(work, 'input', 'pr.diff'), DIFF);
  const input = { targetRepo: 'xindong/mivo-canvas-plugin', workflowRepo: 'xindong/mivo-canvas-plugin', pr: 7, head: SHA, base: SHA, tier: 'standard', prevRunId: '',
    roundId: 'round-12345678', attempt: 1, mode, action: 'review', skillSha: SHA, runId: '42', runUrl: RUN_URL };
  writeFileSync(join(work, 'state.json'), JSON.stringify({ version: 1, input, phase: 'prepared', tier: 'standard', warnings: [], errors: [],
    lockToken: 'lock-token', authorityDigest: 'digest',
    context: { file: join(work, 'input', 'context.json'), diffFile: join(work, 'input', 'pr.diff'), url: 'https://github.com/xindong/mivo-canvas-plugin/pull/7', viewer: REVIEWER,
      evidence: { head: SHA, base: SHA, baseRefName: 'main', diffHash: 'd1' }, baseRefName: 'main', viewerIsAuthor: true },
    current: { specDigest: 'spec-xyz', filePatchHashes: { 'src/a.ts': 'h' }, totalDiffLines: 1, triggerKinds: [] },
    scope: { mode: scopeMode, reason: '没有上一轮审查记录', files: ['src/a.ts'], previousFindings: [] }, checkRunId: 99, pendingGates,
    deferrals: { verified: [], rejected: [] }, codex: { attempts: [{ ok: true }] } }));
  writeFileSync(join(work, 'answer.json'), JSON.stringify({ report: REPORT, findings: [] }));
  const approval = { status: 'blocked', code: AUTHOR.code, reason: [AUTHOR, THREADS].map((f) => f.reason).join('; ') };
  const finish = receipt ?? { stage: 'approval-blocked', ok: true, reason: approval.reason, approval, retry: false,
    approvalResult: { ok: true, pr: 7, approved: false, approval, retry: false, failedChecks: [AUTHOR.reason, THREADS.reason], reason: approval.reason, failures: [AUTHOR, THREADS] } };
  writeFileSync(join(work, 'finish-stub.json'), JSON.stringify(finish));
  return { root, work };
}

function publish({ root, work }, gh) {
  const env = { ...process.env, MIVO_REVIEW_WORK: work, STUB_FINISH: join(work, 'finish-stub.json'), STUB_RUNNER_LOG: join(work, 'runner-calls.jsonl'),
    GH_TOKEN: 'x', CHECKS_TOKEN: 'y', PATH: `${gh.bin}${delimiter}${process.env.PATH}` };
  const r = spawnSync(process.execPath, [join(root, 'mivo', 'server', 'review.mjs'), 'publish'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const log = join(work, 'runner-calls.jsonl');
  return { result: JSON.parse(readFileSync(join(work, 'out', 'result.json'), 'utf8')),
    runnerCalls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [] };
}

const run = (options, check) => {
  const env = setup(options);
  try { check(publish(env, fakeGh(env.work))); } finally { rmSync(env.root, { recursive: true, force: true }); }
};

test('SC1/SC4 本轮结论(报告评论)已发布 → 调用 runner,请求带绑定、排除集合与 prepare 快照路径', () => {
  run({}, ({ result, runnerCalls }) => {
    assert.equal(result.outcome, 'merge-blocked');
    assert.equal(runnerCalls.length, 1);
    const [request] = runnerCalls;
    assert.equal(request.binding.head, SHA);
    assert.equal(request.binding.reviewer, REVIEWER);
    assert.equal(request.binding.lockToken, 'lock-token');
    assert.equal(request.binding.authorityDigest, 'digest');
    assert.equal(request.binding.runUrl, RUN_URL);
    assert.equal(request.binding.mode, 'live');
    assert.equal(request.round.scopeMode, 'full');
    assert.equal(request.round.sourceComplete, true);
    assert.equal(request.round.published, true);
    assert.deepEqual(request.excludedKeys, []);
    assert.match(request.contextFile, /context\.json$/);
    // result.json:记录已回复的条数,不再有关闭 / 已关闭的计数;thread 没关,放行判断照旧(merge-blocked)。
    assert.deepEqual(result.mivo.threadResolution, { status: 'completed', skippedReason: null, plannedCount: 1, repliedCount: 1,
      items: [{ id: 'PRRT_1', key: FINDING_ID, status: 'replied', commentId: 'reply-PRRT_1' }] });
    assert.deepEqual(result.warnings.filter((w) => /resolve|修复说明回复/.test(w)), [], JSON.stringify(result.warnings));
    assert.ok(!JSON.stringify(request).includes('"x"'), '令牌不进请求');
  });
});

test('SC4 回复修复说明不改本轮结论:outcome / reviewClean / approval / retry / errors 与不调 runner 时一致', () => {
  let withRunner;
  run({}, ({ result }) => { withRunner = result; });
  run({ threads: [] }, ({ result, runnerCalls }) => {
    assert.equal(runnerCalls.length, 0);
    for (const field of ['outcome', 'reason', 'reviewClean', 'retry']) assert.deepEqual(withRunner[field], result[field], field);
    assert.deepEqual(withRunner.approval, result.approval);
    assert.deepEqual(withRunner.errors, result.errors);
  });
});

// #185 SC4:放行判断不变。审查机自己开的 thread 没关之前,不管回复发没发、发成功没有,结论逐字是改动前的 merge-blocked
// (下面的期望值是改动前同一用例的实测输出,逐字保留),也没有 Approve / 合并相关的结论变化。
const MERGE_BLOCKED = {
  outcome: 'merge-blocked', reason: '代码审查没有 P0/P1/P2,但还不能放行:仍有 conversation 未 resolve', reviewClean: false, retry: false,
  approval: { status: 'blocked', code: 'gates-pending', reason: '仍有 conversation 未 resolve' }, errors: [],
};
test('SC4(#185) 审查机自己的旧 thread 未关:runner 成功 / 部分失败 / 崩溃 / 不调用,结论逐字是 merge-blocked', () => {
  const failed = { ok: true, status: 'partial', skippedReason: null, plannedCount: 1, repliedCount: 0,
    items: [{ id: 'PRRT_1', key: FINDING_ID, status: 'failed', reason: '回复未返回 comment id' }], warnings: [`旧 thread 修复说明回复失败(${FINDING_ID}):回复未返回 comment id`] };
  for (const options of [{}, { runnerSummary: failed }, { runnerSummary: 'CRASH' }, { threads: [] }]) {
    run(options, ({ result }) => {
      const { outcome, reason, reviewClean, retry, approval, errors } = result;
      assert.deepEqual({ outcome, reason, reviewClean, retry, approval, errors }, MERGE_BLOCKED, JSON.stringify(Object.keys(options)));
    });
  }
});

test('SC4 dry-run:不调用 runner', () => {
  run({ mode: 'dry-run' }, ({ runnerCalls }) => assert.equal(runnerCalls.length, 0));
});

test('没有旧 thread 候选(prepare 快照里没有 / 已 resolve / 别人发的 / 当前 head 上发的)→ 不调用 runner', () => {
  const other = oldThread(); other.comments[0].author.login = 'someone';
  const resolved = oldThread({ isResolved: true });
  const sameHead = oldThread(); sameHead.comments[0].body = `[P1] x\n\n<!-- mivo-finding key=${FINDING_ID} round=1 head=${SHA.slice(0, 12)} -->`;
  run({ threads: [] }, ({ runnerCalls }) => assert.equal(runnerCalls.length, 0));
  run({ threads: [other, resolved, sameHead] }, ({ runnerCalls }) => assert.equal(runnerCalls.length, 0));
});

test('SC4 runner 崩溃 / 返回非 JSON → 只加 warning,本轮结论不变、不进 errors', () => {
  run({ runnerSummary: 'CRASH' }, ({ result, runnerCalls }) => {
    assert.equal(runnerCalls.length, 1);
    assert.equal(result.outcome, 'merge-blocked');
    assert.deepEqual(result.errors, []);
    assert.ok(result.warnings.some((w) => w.includes('旧 thread 修复说明回复没有完成')));
    assert.ok(!result.warnings.some((w) => w.includes('代 resolve')), '不再有「代 resolve 未完成」');
    assert.equal(result.mivo.threadResolution.status, 'failed');
  });
});

test('runner 的逐条 warning 进结果 warnings,状态进 mivo.threadResolution;回复失败时 repliedCount 为 0', () => {
  const summary = { ok: true, status: 'partial', skippedReason: null, plannedCount: 1, repliedCount: 0,
    items: [{ id: 'PRRT_1', key: FINDING_ID, status: 'failed', reason: '回复未返回 comment id' }], warnings: ['旧 thread 修复说明回复失败(123456789abc):回复未返回 comment id'] };
  run({ runnerSummary: summary }, ({ result }) => {
    assert.ok(result.warnings.includes(summary.warnings[0]));
    assert.equal(result.mivo.threadResolution.status, 'partial');
    assert.equal(result.mivo.threadResolution.repliedCount, 0);
    assert.ok(!('resolvedCount' in result.mivo.threadResolution) && !('alreadyResolvedCount' in result.mivo.threadResolution));
    assert.equal(result.outcome, 'merge-blocked');
  });
});

test('已核验 Approve:只有本轮新提交的(alreadyApproved=false)才算本轮已发布;已有 Approve / 恢复旧写入不调用', () => {
  const approval = { status: 'verified', reviewId: '9', reviewer: REVIEWER, head: SHA, verifiedAt: new Date().toISOString() };
  const receipt = (extra) => ({ stage: 'reviewed-only', ok: true, approval, preMerge: PASS_GATES, retry: false,
    approvalResult: { ok: true, approved: true, approval, ...extra } });
  run({ receipt: receipt({ alreadyApproved: false, reconciled: false }) }, ({ runnerCalls, result }) => {
    assert.equal(result.outcome, 'review-only');
    assert.equal(runnerCalls.length, 1);
  });
  for (const extra of [{ alreadyApproved: true, reconciled: false }, { alreadyApproved: false, reconciled: true }, {}]) {
    run({ receipt: receipt(extra) }, ({ runnerCalls, result }) => {
      assert.equal(result.outcome, 'review-only');
      assert.equal(runnerCalls.length, 0, JSON.stringify(extra));
    });
  }
});

// F2:request-changes 回执 alreadySubmitted=true 表示命中同 head 旧 review、本轮没有新写,不能当本轮新发布去回复修复说明。
function runWithRequestChanges(receipt, check) {
  const env = setup({ threads: [oldThread()] });
  try {
    const { root, work } = env;
    const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'commit.gpgsign=false', ...args], { cwd: join(work, 'repo'), encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git('init', '-q');
    mkdirSync(join(work, 'repo', 'src'));
    writeFileSync(join(work, 'repo', 'src', 'a.ts'), 'keep\nadded\n');
    git('add', '.');
    git('commit', '-q', '-m', 'head');
    const head = git('rev-parse', 'HEAD');
    const state = JSON.parse(readFileSync(join(work, 'state.json'), 'utf8'));
    state.input.head = head; state.input.base = head;
    state.context.evidence = { ...state.context.evidence, head, base: head };
    state.context.viewerIsAuthor = false;
    writeFileSync(join(work, 'state.json'), JSON.stringify(state));
    const finding = { severity: 'P1', title: '空指针', trigger: '未登录', behavior: '抛错', impact: '白屏', fix: '判空', verify: '补测',
      evidence: [{ path: 'src/a.ts', line: 2 }], origin: 'introduced', bugClass: 'null-deref', instances: [], supersedes: null,
      path: 'src/a.ts', line: 2, side: 'RIGHT', deferredTo: null };
    writeFileSync(join(work, 'answer.json'), JSON.stringify({ report: REPORT.replace('无', '见下'), findings: [finding] }));
    writeFileSync(join(root, 'review-pr', 'scripts', 'request-changes-reviewed-pr.mjs'), `console.log(JSON.stringify(${JSON.stringify(receipt)}));\n`);
    check(publish(env, fakeGh(work)));
  } finally { rmSync(env.root, { recursive: true, force: true }); }
}
const REVIEW_RECEIPT = { ok: true, submitted: true, reviewId: 77, reviewUrl: 'https://github.com/xindong/mivo-canvas-plugin/pull/7#pullrequestreview-77', action: 'REQUEST_CHANGES', threadUrls: [] };

test('F2 request-changes 本轮确实新发布(alreadySubmitted=false)→ 调用 runner', () => {
  runWithRequestChanges({ ...REVIEW_RECEIPT, alreadySubmitted: false }, ({ result, runnerCalls }) => {
    assert.equal(result.outcome, 'findings');
    assert.equal(runnerCalls.length, 1);
  });
});

test('F2 request-changes 命中同 head 旧 review(alreadySubmitted=true)或回执缺该字段 → 不调用 runner', () => {
  for (const extra of [{ alreadySubmitted: true }, {}]) {
    runWithRequestChanges({ ...REVIEW_RECEIPT, ...extra }, ({ result, runnerCalls }) => {
      assert.equal(result.outcome, 'findings');
      assert.equal(runnerCalls.length, 0, JSON.stringify(extra));
    });
  }
});
