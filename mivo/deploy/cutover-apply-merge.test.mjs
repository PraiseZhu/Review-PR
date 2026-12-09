import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { toManifest } from './cutover-lib.mjs';
import { executeMergeGitHub, mergeChecks, readCutoverPr, readReviewSkillSha, readyLabel, toMergeGitHubPlan, toReviewShutdown, undoGitHub } from './cutover-apply-github.mjs';
import { checkRouterRelease, executeMini, hasMergePolicyRepo, miniPlist, prepareMiniStep, readMergeMini, toLiveMiniStep, toMergePolicyShutdownStep, toMonitorScript, toSweeperScript, undoMini } from './cutover-apply-mini.mjs';
import { readJournal, runMergeCutover, runRollback } from './cutover-apply.mjs';
import { toRunnerBatch, waitForSeats } from './cutover-apply-server.mjs';
import { checkMergeIntakePolicy, matchSelfTestRound, runOldRepoShutdown, verifySelfTestResult } from './cutover-apply-merge.mjs';
import { toCutoverInventory } from './cutover-apply-cindy.mjs';
import { praiseBuildProbes, verifyPraiseBuildRoutes } from './cutover-apply-praisebuild.mjs';

const cli = fileURLToPath(new URL('./cutover.mjs', import.meta.url));
const oldRepo = 'xindong/mivo-canvas-plugin';
const newRepo = 'xindong/cindy-mivo-plugin';
const skillSha = 'b'.repeat(40);
const head = 'a'.repeat(40);
const manifestRaw = { version: 1, oldRepo, newRepo, kind: 'fresh', rulesMode: 'merge', mergeRules: [mergeChecks],
  reviewPr: 23, slackPr: 26, selfTestPr: 100, migrationStart: '2026-01-01T00:00:00Z',
  server: { issue: 24, firstBatch: 5, seats: 40, timeoutSeconds: 1 } };
const manifest = toManifest(JSON.stringify(manifestRaw));
// 用户 2026-12-08 取消的批准规则集 B，只用来证明它不会再被建或删。
const formerApprovals = { target: 'branch', enforcement: 'active', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  name: 'mivo-merge-approvals', bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }],
  rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] };
const slack = ['merge-thanks.yml', 'slack-issue-inbound.yml'];
// GitHub 读回 pull_request 规则时补上的默认字段（2026-12-08 实查 xindong/mivo-canvas-plugin 的 main-squash-only）。
const asReadBack = (rule, extra = {}) => ({ ...rule, rules: rule.rules.map((entry) => entry.type !== 'pull_request' ? entry : { ...entry,
  parameters: { ...entry.parameters, dismissal_restriction: { allowed_actors: [], enabled: false },
    required_reviewers: [], ...extra } }) });
const workflows = (names, state) => names.map((file) => ({ path: '.github/workflows/' + file, state }));
const vars = (values) => Object.entries(values).map(([name, value]) => ({ name, value }));
const labels = (names) => names.map((name) => ({ name, color: 'cccccc' }));
// 摘自 xindong/cindy-mivo-plugin@1c24b692 的 .github/mivo-review/review-watchdog.mjs：checkStatusIssue 原样，
// parseStateFromBody 只留决定 ok 的那段。换仓脚本建出、重跑认出的 issue 都要过这套规则，看门狗才肯读写。
const STATUS_ISSUE_TITLE = '审查前置看门狗状态';
const STATE_HEADING = '看门狗状态(review-watchdog.yml 读写,请勿手改):';
const parseStateFromBody = (body) => ({ ok: String(body ?? '').replace(/\r\n/g, '\n').indexOf(STATE_HEADING) >= 0 });
function checkStatusIssue(issue) {
  if (!issue || typeof issue !== 'object' || issue.pull_request) return '不是 issue';
  if (issue.title !== STATUS_ISSUE_TITLE) return `标题不是「${STATUS_ISSUE_TITLE}」`;
  if (issue.state !== 'open') return '已关闭';
  if (!parseStateFromBody(issue.body).ok) return `正文里没有「${STATE_HEADING}」这一行`;
  return null;
}
// 看门狗写过一次后的样子（照 2026-12-09 新仓 #79 的实际正文缩写）：正文整段重写，换仓脚本留的标记已经没了。
const watchdogWritten = (number) => ({ number, state: 'open', title: STATUS_ISSUE_TITLE,
  body: '这个 issue 由 `.github/workflows/review-watchdog.yml` 自动维护,记录 Mini 前置审查心跳看门狗的状态。\n\n- 当前状态:健康\n\n' +
    STATE_HEADING + '\n\n```json\n{"status":"healthy","since":"2026-12-09T10:51:13.473Z","slackDeliveredAt":null}\n```\n' });

function fixture() {
  return { oldRules: [{ name: 'never copy' }], newRules: [{ name: 'trunk-guard' }, { name: 'mivo-team-boundaries' }],
    oldVariables: vars({ MIVO_SLACK_CHANNEL_ID: 'C_TEST', MIVO_SLACK_INBOUND_ENABLED: 'true', MIVO_REVIEW_SKILL_SHA: 'a'.repeat(40) }),
    newVariables: [], oldLabels: labels(['keep', 'create', 'review:merge-ready', 'status:ci-running']), newLabels: labels(['keep']),
    oldWorkflows: workflows([...slack, 'merge-thanks-stage.yml', 'review-pr.yml', 'review-model-check.yml', 'review-watchdog.yml', 'pr-handoff.yml'], 'active'),
    newWorkflows: [], secrets: [], environmentSecrets: [], branchPolicies: [], environment: null, issues: [] };
}

test('SC3/SC11/SC12/SC13: only additive labels and rule A only; old Slack off before new activation; old review shutdown excludes handoff', () => {
  const state = fixture();
  const prs = { skillSha, reviewPr: { head }, slackPr: { head } };
  const active = toMergeGitHubPlan(manifest, state, prs).filter(({ skip }) => !skip);
  const methods = active.map(({ operation }) => operation);
  assert.deepEqual(methods.filter(({ endpoint }) => endpoint?.includes('rulesets')).map(({ body }) => body), [mergeChecks]);
  assert.deepEqual(methods.filter(({ endpoint }) => endpoint?.endsWith('/labels')).map(({ body }) => body.name), ['create', readyLabel]);
  const pullRequest = mergeChecks.rules.find(({ type }) => type === 'pull_request').parameters;
  assert.deepEqual([mergeChecks.bypass_actors, pullRequest.required_approving_review_count, pullRequest.allowed_merge_methods,
    pullRequest.require_extra_approval_for_unattributed_changes], [[], 0, ['squash'], false]);
  assert.throws(() => toMergeGitHubPlan({ ...manifest, mergeRules: [mergeChecks, formerApprovals] }, fixture(), prs), /只建 A/);
  assert.throws(() => toManifest(JSON.stringify({ ...manifestRaw, mergeRules: [mergeChecks, formerApprovals] })), /只一套/);
  assert.equal(methods.find(({ body }) => body?.name === 'MIVO_REVIEW_SKILL_SHA').body.value, skillSha);
  assert.equal(methods[0].pr, 23);
  const later = methods.findIndex(({ pr }) => pr === 26);
  assert.ok(methods.findIndex(({ endpoint }) => endpoint?.endsWith('merge-thanks-stage.yml/disable')) < later);
  assert.ok(methods.findIndex(({ endpoint }) => endpoint?.endsWith('slack-issue-inbound.yml/enable')) > later);
  assert.equal(methods.find(({ secret }) => secret === 'MIVO_SLACK_BOT_TOKEN').source, 'SLACK_MIVO_BOT_TOKEN');
  assert.deepEqual(toReviewShutdown(manifest, state).map(({ target }) => target.split('/').at(-1)),
    ['review-pr.yml', 'review-model-check.yml', 'review-watchdog.yml']);
  state.newRules[1].enforcement = 'active';
  assert.throws(() => toMergeGitHubPlan(manifest, state, prs), /mivo-team-boundaries 已启用/);
  state.newRules[1].enforcement = 'disabled';
  state.newRules.push({ name: mergeChecks.name, body: { ...mergeChecks, enforcement: 'disabled' } });
  assert.throws(() => toMergeGitHubPlan(manifest, state, prs), /同名但内容不符/);
});

test('规则集 A 建完后读回比对：显式传 false，读回一致才继续，不符或读回失败停下报规则集名并保留 pending', async (t) => {
  const prs = { skillSha, reviewPr: { head }, slackPr: { head } };
  const ruleStep = toMergeGitHubPlan(manifest, fixture(), prs).find(({ action, target }) => action === '规则集' && target === mergeChecks.name);
  const postedPrRule = ruleStep.operation.body.rules.find(({ type }) => type === 'pull_request').parameters;
  assert.strictEqual(postedPrRule.require_extra_approval_for_unattributed_changes, false);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ruleset-readback-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const postFile = path.join(dir, 'post.json');
  const getFile = path.join(dir, 'get.json');
  const fakeGh = () => {
    const fs = require('node:fs');
    const [, , method, endpoint] = process.argv.slice(2);
    const input = process.argv.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
    fs.appendFileSync(process.env.GH_LOG, method + ' ' + endpoint + (input ? ' ' + input : '') + '\n');
    if (method === 'POST') {
      process.stdout.write(fs.readFileSync(process.env.GH_POST, 'utf8'));
      return;
    }
    if (method === 'GET') {
      if (process.env.GH_GET_FAIL) {
        process.stderr.write('gh: simulated error (HTTP ' + process.env.GH_GET_FAIL + ')\n');
        process.exit(1);
      }
      process.stdout.write(fs.readFileSync(process.env.GH_GET, 'utf8'));
      return;
    }
    process.exit(2);
  };
  fs.writeFileSync(path.join(dir, 'gh'), '#!' + process.execPath + '\n(' + fakeGh.toString() + ')();\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GH_LOG: process.env.GH_LOG, GH_POST: process.env.GH_POST, GH_GET: process.env.GH_GET, GH_GET_FAIL: process.env.GH_GET_FAIL };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: dir + path.delimiter + process.env.PATH, GH_LOG: log, GH_POST: postFile, GH_GET: getFile });
  delete process.env.GH_GET_FAIL;

  const rulesetsEndpoint = 'repos/' + newRepo + '/rulesets';
  const readBackEndpoint = rulesetsEndpoint + '/29028588';
  const runWithFollowUp = async (homeName) => {
    const home = fs.mkdtempSync(path.join(dir, homeName));
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let ranAfter = false;
    let code;
    try {
      code = await runMergeCutover({ manifest, segment: 'github', home, installer: null, isolated: true,
        prepare: () => null,
        execute: (_kind, op) => executeMergeGitHub(op, manifest, {}),
        phases: async (append) => {
          await append('github', [ruleStep]);
          ranAfter = true;
        },
      });
    } finally {
      console.error = origError;
    }
    const backupDir = path.join(home, 'mivo-prereview/cutover-backup');
    const [entry] = fs.readdirSync(backupDir);
    const { record } = readJournal(path.join(backupDir, entry), home);
    return { code, ranAfter, errors: errors.join('\n'), record };
  };

  // 1. 读回与期望一致（含 GitHub 自动补的默认字段）：建完立刻 GET 读回，继续后续步骤并落盘完成记录。
  fs.writeFileSync(postFile, JSON.stringify({ id: 29028588 }));
  fs.writeFileSync(getFile, JSON.stringify({ id: 29028588, ...asReadBack(mergeChecks) }));
  const ok = await runWithFollowUp('ok-');
  assert.equal(ok.code, 0, ok.errors);
  assert.equal(ok.ranAfter, true);
  assert.equal(ok.record.pending, null);
  assert.equal(ok.record.completed.length, 1);
  assert.equal(ok.record.completed[0].undo.endpoint, readBackEndpoint);
  const okCalls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(okCalls.map((line) => line.split(' ').slice(0, 2).join(' ')), ['POST ' + rulesetsEndpoint, 'GET ' + readBackEndpoint]);
  assert.match(okCalls[0], /"require_extra_approval_for_unattributed_changes":false/);

  // 2. 读回里 require_extra_approval_for_unattributed_changes 变成 true：停下、报出规则集名、不跑后续步骤、保留 pending。
  fs.writeFileSync(getFile, JSON.stringify({ id: 29028588, ...asReadBack(mergeChecks, { require_extra_approval_for_unattributed_changes: true }) }));
  await assert.rejects(() => executeMergeGitHub(ruleStep.operation, manifest, {}), /mivo-merge-checks.*不符/);
  const mismatch = await runWithFollowUp('mismatch-');
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.ranAfter, false);
  assert.match(mismatch.errors, /mivo-merge-checks/);
  assert.equal(mismatch.record.completed.length, 0);
  assert.equal(mismatch.record.pending?.target, '规则集 ' + mergeChecks.name);

  // 3. 读回缺少 require_extra_approval_for_unattributed_changes 字段：同样判不符（不把缺省当 false）。
  const omitted = asReadBack(mergeChecks);
  delete omitted.rules.find(({ type }) => type === 'pull_request').parameters.require_extra_approval_for_unattributed_changes;
  fs.writeFileSync(getFile, JSON.stringify({ id: 29028588, ...omitted }));
  await assert.rejects(() => executeMergeGitHub(ruleStep.operation, manifest, {}), /mivo-merge-checks.*不符/);

  // 4. POST 成功但读回 GET 404：停下、报规则集名、不跑后续步骤，且不得按 4xx 清掉 pending。
  process.env.GH_GET_FAIL = '404';
  const getFailed = await runWithFollowUp('getfail-');
  assert.equal(getFailed.code, 1);
  assert.equal(getFailed.ranAfter, false);
  assert.match(getFailed.errors, /mivo-merge-checks/);
  assert.equal(getFailed.record.completed.length, 0);
  assert.equal(getFailed.record.pending?.target, '规则集 ' + mergeChecks.name);
  delete process.env.GH_GET_FAIL;

  // 5. POST 返回缺少有效 ID：报规则集名，拒绝继续。
  fs.writeFileSync(postFile, JSON.stringify({}));
  await assert.rejects(() => executeMergeGitHub(ruleStep.operation, manifest, {}), /mivo-merge-checks.*ID/);
});

test('启用新仓工作流前等 GitHub 登记出来：延迟出现后启用成功，超时停下报文件名、不发启用请求且不留 pending', async (t) => {
  const prs = { skillSha, reviewPr: { head }, slackPr: { head } };
  const plan = toMergeGitHubPlan(manifest, fixture(), prs);
  const enableThanks = plan.find(({ operation }) => operation?.endpoint === 'repos/' + newRepo + '/actions/workflows/merge-thanks.yml/enable');
  const enableInbound = plan.find(({ operation }) => operation?.endpoint === 'repos/' + newRepo + '/actions/workflows/slack-issue-inbound.yml/enable');
  const disableOldThanks = plan.find(({ operation }) => operation?.endpoint === 'repos/' + oldRepo + '/actions/workflows/merge-thanks.yml/disable');
  assert.ok(enableThanks && enableInbound && disableOldThanks);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-wait-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const stateFile = path.join(dir, 'state.json');
  const fakeGh = () => {
    const fs = require('node:fs');
    const [, , method, endpoint] = process.argv.slice(2);
    fs.appendFileSync(process.env.GH_LOG, method + ' ' + endpoint + '\n');
    const state = JSON.parse(fs.readFileSync(process.env.GH_STATE, 'utf8'));
    if (method === 'GET' && endpoint.startsWith(state.listEndpoint)) {
      const index = Math.min(state.pollIndex, state.polls.length - 1);
      const workflows = state.polls[index];
      state.pollIndex += 1;
      for (const wf of workflows) {
        if (wf.path && wf.state !== 'deleted' && !state.registered.includes(wf.path)) state.registered.push(wf.path);
      }
      fs.writeFileSync(process.env.GH_STATE, JSON.stringify(state));
      process.stdout.write(JSON.stringify([{ workflows }]));
      return;
    }
    if (method === 'PUT' && endpoint.startsWith(state.newWorkflowPrefix) && endpoint.endsWith('/enable')) {
      const file = endpoint.slice(state.newWorkflowPrefix.length, -'/enable'.length);
      if (!state.registered.includes('.github/workflows/' + file)) {
        process.stderr.write('gh: Not Found (HTTP 404)\n');
        process.exit(1);
      }
      return;
    }
    if (method === 'PUT' && endpoint.startsWith(state.oldWorkflowPrefix)) return;
    process.exit(2);
  };
  fs.writeFileSync(path.join(dir, 'gh'), '#!' + process.execPath + '\n(' + fakeGh.toString() + ')();\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GH_LOG: process.env.GH_LOG, GH_STATE: process.env.GH_STATE };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: dir + path.delimiter + process.env.PATH, GH_LOG: log, GH_STATE: stateFile });

  const listEndpoint = 'repos/' + newRepo + '/actions/workflows?per_page=100';
  const newWorkflowPrefix = 'repos/' + newRepo + '/actions/workflows/';
  const oldWorkflowPrefix = 'repos/' + oldRepo + '/actions/workflows/';
  const resetMock = (polls) => {
    if (fs.existsSync(log)) fs.rmSync(log);
    fs.writeFileSync(stateFile, JSON.stringify({ listEndpoint, newWorkflowPrefix, oldWorkflowPrefix, pollIndex: 0, polls, registered: [] }));
  };
  const runSteps = async (homeName, steps, { timeoutMs = 10_000, intervalMs = 2_000 } = {}) => {
    const home = fs.mkdtempSync(path.join(dir, homeName));
    const errors = [];
    const pauses = [];
    let clock = 0;
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let ranAfter = false;
    let code;
    try {
      code = await runMergeCutover({ manifest, segment: 'github', home, installer: null, isolated: true,
        prepare: () => null,
        execute: (_kind, op) => executeMergeGitHub(op, manifest, {}, {
          now: () => clock,
          pause: (ms) => { pauses.push(ms); clock += ms; },
          timeoutMs,
          intervalMs,
        }),
        phases: async (append) => {
          await append('github', steps);
          ranAfter = true;
        },
      });
    } finally {
      console.error = origError;
    }
    const backupDir = path.join(home, 'mivo-prereview/cutover-backup');
    const [entry] = fs.readdirSync(backupDir);
    const directory = path.join(backupDir, entry);
    const { record } = readJournal(directory, home);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { code, ranAfter, errors: errors.join('\n'), pauses, calls, directory, record };
  };

  // SC1：一开始工作流列表里没有（含忽略 deleted 旧条目），第 3 次才出现；等到出现再启用，不报 404。
  resetMock([
    [{ path: '.github/workflows/review-pr.yml', state: 'active' }],
    [{ path: '.github/workflows/merge-thanks.yml', state: 'deleted' }],
    [{ path: '.github/workflows/merge-thanks.yml', state: 'active' }],
  ]);
  const delayed = await runSteps('delayed-', [enableThanks]);
  assert.equal(delayed.code, 0, delayed.errors);
  assert.equal(delayed.ranAfter, true);
  assert.equal(delayed.record.pending, null);
  assert.equal(delayed.record.completed.length, 1);
  assert.deepEqual(delayed.pauses, [2000, 2000]);
  assert.deepEqual(delayed.calls, [
    'GET ' + listEndpoint,
    'GET ' + listEndpoint,
    'GET ' + listEndpoint,
    'PUT ' + newWorkflowPrefix + 'merge-thanks.yml/enable',
  ]);

  // 首次即存在（如 disabled_manually）：零等待，直接启用。
  resetMock([[{ path: '.github/workflows/slack-issue-inbound.yml', state: 'disabled_manually' }]]);
  const immediate = await runSteps('immediate-', [enableInbound]);
  assert.equal(immediate.code, 0, immediate.errors);
  assert.deepEqual(immediate.pauses, []);
  assert.deepEqual(immediate.calls, [
    'GET ' + listEndpoint,
    'PUT ' + newWorkflowPrefix + 'slack-issue-inbound.yml/enable',
  ]);

  // SC2：到上限时间还没出现，停下报出文件名，不发启用请求，且不留 pending（可正常回滚）；停用老仓工作流不轮询。
  resetMock([[{ path: '.github/workflows/review-pr.yml', state: 'active' }]]);
  const timedOut = await runSteps('timeout-', [disableOldThanks, enableThanks], { timeoutMs: 5_000, intervalMs: 2_000 });
  assert.equal(timedOut.code, 1);
  assert.equal(timedOut.ranAfter, false);
  assert.match(timedOut.errors, /merge-thanks\.yml/);
  assert.doesNotMatch(timedOut.errors, /写入结果不确定/);
  assert.equal(timedOut.record.pending, null);
  assert.equal(timedOut.record.completed.length, 1);
  assert.deepEqual(timedOut.pauses, [2000, 2000, 1000]);
  assert.deepEqual(timedOut.calls, [
    'PUT ' + oldWorkflowPrefix + 'merge-thanks.yml/disable',
    'GET ' + listEndpoint,
    'GET ' + listEndpoint,
    'GET ' + listEndpoint,
    'GET ' + listEndpoint,
  ]);
  assert.ok(!timedOut.calls.some((line) => line.startsWith('PUT ' + newWorkflowPrefix)));
  runRollback({ directory: timedOut.directory, record: timedOut.record, undo: (op) => undoGitHub(op, manifest) });
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1), 'PUT ' + oldWorkflowPrefix + 'merge-thanks.yml/enable');
});

test('SC6: rollback deletes only an unchanged rule A; any other ruleset is refused before GitHub is read', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const body = path.join(dir, 'ruleset.json');
  fs.writeFileSync(body, JSON.stringify({ id: 9, ...asReadBack(mergeChecks) }));
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\necho "$3 $4" >> "$GH_LOG"\n[ "$3" = GET ] && cat "$GH_BODY"\nexit 0\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GH_LOG: process.env.GH_LOG, GH_BODY: process.env.GH_BODY };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: dir + path.delimiter + process.env.PATH, GH_LOG: log, GH_BODY: body });
  const endpoint = 'repos/' + newRepo + '/rulesets/9';
  undoGitHub({ method: 'DELETE', endpoint, expectedRule: mergeChecks }, manifest);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['GET ' + endpoint, 'DELETE ' + endpoint]);
  fs.rmSync(log);
  assert.throws(() => undoGitHub({ method: 'DELETE', endpoint, expectedRule: formerApprovals }, manifest), /A 规则集（mivo-merge-checks），不删除/);
  assert.equal(fs.existsSync(log), false, '不是 A 的规则集不该再读或删');
  fs.writeFileSync(body, JSON.stringify({ id: 9, ...asReadBack(mergeChecks, { required_reviewers: [{ minimum_approvals: 1 }] }) }));
  assert.throws(() => undoGitHub({ method: 'DELETE', endpoint, expectedRule: mergeChecks }, manifest), /A 规则集（mivo-merge-checks），不删除/);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['GET ' + endpoint], '读回后被人改过的 A 只读不删');
});

test('SC3: repeated GitHub stage preserves live mode and produces no writes', () => {
  const state = fixture();
  state.newRules.push({ name: mergeChecks.name, body: asReadBack(mergeChecks) });
  state.oldVariables = vars({ MIVO_SLACK_CHANNEL_ID: 'C_TEST', MIVO_SLACK_INBOUND_ENABLED: 'false' });
  state.newVariables = vars({ MIVO_SLACK_CHANNEL_ID: 'C_TEST', MIVO_SLACK_INBOUND_ENABLED: 'true', MIVO_REVIEW_MODE: 'live',
    MIVO_REVIEW_RUNNER_LABEL: 'mivo-review', MIVO_REVIEW_SKILL_SHA: skillSha, MIVO_REVIEW_WATCHDOG_ISSUE: '50' });
  state.newLabels = labels(['keep', 'create', readyLabel]);
  state.oldWorkflows = workflows([...slack, 'merge-thanks-stage.yml'], 'disabled_manually');
  state.newWorkflows = workflows(slack, 'active');
  state.environment = { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
  state.branchPolicies = [{ id: 1, name: 'main', type: 'branch' }];
  state.secrets = ['LITELLM_CREDENTIALS_JSON', 'PRAISEBUILD_PRIVATE_KEY', 'PRAISEREVIEW_PRIVATE_KEY'].map((name) => ({ name }));
  state.environmentSecrets = ['MIVO_SLACK_BOT_TOKEN', 'MIVO_CHANGELOG_PAT', 'MIVO_CHANGELOG_LLM_KEY'].map((name) => ({ name }));
  state.issues = [watchdogWritten(50)];
  const merged = { head, merged: true };
  assert.ok(toMergeGitHubPlan(manifest, state, { skillSha, reviewPr: merged, slackPr: merged }).every(({ skip }) => skip));
});

test('看门狗 issue：换仓脚本建出的 issue 看门狗认得；看门狗重写正文后重跑仍按变量或标题认出，不重建', () => {
  const prs = { skillSha, reviewPr: { head }, slackPr: { head } };
  // 按步骤认：建或改看门狗 issue、建或改 MIVO_REVIEW_WATCHDOG_ISSUE 都要算进来（改已有变量的 PATCH 正文里没有 name）。
  const touchesWatchdog = ({ skip, action, target, operation }) => !skip && (action === '看门狗 issue' ||
    target.endsWith('/MIVO_REVIEW_WATCHDOG_ISSUE') || /\/issues(\/\d+)?$/.test(operation?.endpoint ?? ''));
  for (const [target, endpoint] of [['repos/' + newRepo + '/MIVO_REVIEW_WATCHDOG_ISSUE', 'repos/' + newRepo + '/actions/variables/MIVO_REVIEW_WATCHDOG_ISSUE'],
    ['repos/' + newRepo + '/issues/79', 'repos/' + newRepo + '/issues/79']]) {
    assert.ok(touchesWatchdog({ skip: false, action: '变量', target, operation: { method: 'PATCH', endpoint, body: { value: '80' } } }), endpoint);
  }
  const watchdogOps = (state) => toMergeGitHubPlan(manifest, state, prs).filter(touchesWatchdog).map(({ operation }) => operation);
  const [create, assign, ...rest] = watchdogOps(fixture());
  assert.deepEqual([create.method, assign.body.value, rest], ['POST', '<本次新建 issue>', []]);
  assert.equal(checkStatusIssue({ number: 83, state: 'open', ...create.body }), null, '首跑建出的 issue 要过看门狗的校验');

  const withVariable = (value, issues) => ({ ...fixture(), newVariables: vars({ MIVO_REVIEW_WATCHDOG_ISSUE: value }), issues });
  assert.deepEqual(watchdogOps(withVariable('79', [watchdogWritten(79)])), [], '变量已指向看门狗写过的 issue：不另建、不改');
  const closed = { ...watchdogWritten(12), state: 'closed' };
  assert.deepEqual(watchdogOps({ ...fixture(), issues: [closed, watchdogWritten(79)] }).map(({ method, body }) => [method, body.value]),
    [['POST', '79']], '建了 issue 还没写变量就中断：按标题认出开着的那个，只补变量');
  assert.throws(() => watchdogOps({ ...fixture(), issues: [watchdogWritten(79), watchdogWritten(80)] }), /无法唯一核对/);
  for (const [issues, reason] of [
    [[{ ...watchdogWritten(79), title: 'Mivo 审查机看门狗状态' }], /看门狗认不了 #79（标题不是「审查前置看门狗状态」）/],
    [[{ ...watchdogWritten(79), state: 'closed' }], /看门狗认不了 #79（已关闭）/],
    [[{ ...watchdogWritten(79), body: '<!-- mivo-review-cutover:watchdog -->' }], /看门狗认不了 #79（正文里没有/],
    [[], /指向的 #79 读不到/],
  ]) assert.throws(() => watchdogOps(withVariable('79', issues)), reason);
});

test('看门狗 issue：首跑建 issue 后把 GitHub 回的编号写进 MIVO_REVIEW_WATCHDOG_ISSUE', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-issue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nprintf "%s %s " "$3" "$4" >> "$GH_LOG"\ncat >> "$GH_LOG"\necho >> "$GH_LOG"\n' +
    'case "$4" in */issues) echo \'{"number":83}\' ;; esac\nexit 0\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, GH_LOG: process.env.GH_LOG };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: dir + path.delimiter + process.env.PATH, GH_LOG: log });
  const ops = toMergeGitHubPlan(manifest, fixture(), { skillSha, reviewPr: { head }, slackPr: { head } }).map(({ operation }) => operation)
    .filter((operation) => operation?.endpoint?.endsWith('/issues') || operation?.body?.name === 'MIVO_REVIEW_WATCHDOG_ISSUE');
  const memory = {};
  for (const operation of ops) await executeMergeGitHub(operation, manifest, memory);
  assert.equal(memory.watchdog, 83);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split(' ').slice(0, 2).join(' ')),
    ['POST repos/' + newRepo + '/issues', 'POST repos/' + newRepo + '/actions/variables']);
  assert.match(fs.readFileSync(log, 'utf8'), /"name":"MIVO_REVIEW_WATCHDOG_ISSUE","value":"83"/);
});

test('SC4/SC12: read only, rejects unsafe PR and missing profile', () => {
  const repo = { full_name: newRepo };
  const pr = { state: 'open', mergeable: true, mergeable_state: 'clean', base: { ref: 'main', repo }, head: { sha: head } };
  let completed = true;
  let cutoff = '2026-01-01T00:00:00Z';
  let exists = true;
  const read = ({ method, endpoint }) => {
    assert.equal(method, 'GET');
    if (endpoint.endsWith('/pulls/23')) return pr;
    if (endpoint.includes('/check-runs')) return [{ check_runs: [{ name: 'mivo-verify', app: { id: 15368 }, status: completed ? 'completed' : 'in_progress', conclusion: 'success' }] }];
    if (endpoint.includes('/statuses')) return [[{ context: 'mivo-policy', creator: { login: 'github-actions[bot]' }, state: 'success' }]];
    if (endpoint.includes('/.github/mivo-review/')) return { content: Buffer.from(JSON.stringify({ handoff: { enforceFrom: cutoff } })).toString('base64') };
    if (endpoint.endsWith('/commits/main')) return { sha: skillSha };
    if (endpoint.includes('/profile.json')) return exists ? { type: 'file', content: Buffer.from(JSON.stringify({ mergeReadyLabel: readyLabel })).toString('base64') } : {};
    assert.fail(endpoint);
  };
  assert.deepEqual(readCutoverPr(manifest, 23, { read }), { head, merged: false });
  pr.draft = true;
  assert.throws(() => readCutoverPr(manifest, 23, { read }), /#23.*Draft/);
  pr.draft = false;
  completed = false;
  assert.throws(() => readCutoverPr(manifest, 23, { read }), /#23.*未全绿/);
  completed = true;
  cutoff = '2025-12-01T00:00:00Z';
  assert.throws(() => readCutoverPr(manifest, 23, { read }), /#23.*enforceFrom/);
  assert.equal(readReviewSkillSha(manifest, read), skillSha);
  exists = false;
  assert.throws(() => readReviewSkillSha(manifest, read), /未含新仓档案/);
});

test('SC2: unconfirmed commands leave fresh HOME and TMPDIR untouched even when read-only GitHub checks fail', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-cutover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify(manifest));
  for (const [index, [expected, ...argv]] of [[0, '--plan'], [0, '--plan', '--json'], [0, '--apply', 'all'],
    [0, '--apply', 'github'], [0, '--apply', 'mini'], [1, '--preview'], [2, '--drift']].entries()) {
    const home = fs.mkdirSync(path.join(root, 'home-' + index), { recursive: true });
    const tmp = fs.mkdirSync(path.join(root, 'tmp-' + index), { recursive: true });
    const result = spawnSync(process.execPath, [cli, '--manifest', file, ...argv],
      { encoding: 'utf8', env: { HOME: home, TMPDIR: tmp, PATH: '' } });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), manifest);
  }
});

test('SC7: only a clean full dry-run report on the same head, skill and first-batch runner passes', () => {
  const result = { pr: 100, head, enteredReview: true, reviewed: true, reviewClean: true, errors: [],
    mivo: { targetRepo: newRepo, skillSha, reportComplete: true, serverMode: 'dry-run', runnerName: 'mivo-review-l20-1-5' } };
  const binding = { manifest, head, skillSha, firstBatch: 5 };
  assert.equal(verifySelfTestResult(result, binding), true);
  for (const patch of [{ head: skillSha }, { reviewClean: false }, { mivo: { ...result.mivo, runnerName: 'mivo-review-l20-1-6' } }]) {
    assert.equal(verifySelfTestResult({ ...result, ...patch }, binding), false);
  }
});

test('SC7: self-test evidence is matched by the round directory, as Mini really writes dispatch-intent', () => {
  const name = 'round-d2364545-8c37-41ea-92c0-c8cd019c5808';
  const started = Date.parse('2026-12-09T06:00:00Z');
  // 字段照 Mini 上真实的 dispatch-intent（bound 状态）：没有轮次号。
  const dispatched = { pr: 100, head, dispatchId: 'd-1', attempt: 1, claimAttempt: 1, tier: 'standard', action: 'review',
    intentAt: '2026-12-09T06:10:00Z', state: 'bound', gateResult: {}, sentAt: '2026-12-09T06:10:01Z', runId: 48008234680, boundAt: '2026-12-09T06:10:30Z' };
  const result = { runId: name.slice('round-'.length), pr: 100, head, mivo: { runId: 48008234680 } };
  const options = { selfTestPr: 100, head, started };
  assert.equal(matchSelfTestRound(name, result, dispatched, options), '48008234680');
  assert.equal(matchSelfTestRound('round-fff7fb08-5f0b-48c1-bfd0-a6fb5844dc27', result, dispatched, options), null);
  assert.equal(matchSelfTestRound(name, { ...result, mivo: {} }, dispatched, options), null);
  assert.equal(matchSelfTestRound(name, result, { ...dispatched, pr: 101 }, options), null);
  assert.equal(matchSelfTestRound(name, result, { ...dispatched, head: 'c'.repeat(40) }, options), null);
  assert.equal(matchSelfTestRound(name, result, { ...dispatched, intentAt: '2026-12-09T05:59:59Z' }, options), null);
});

test('SC6: rollback restarts the prereview service only when it is not already loaded', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, path.dirname(miniPlist)), { recursive: true });
  fs.writeFileSync(path.join(home, miniPlist), 'plist');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'launchctl'), '#!/bin/sh\necho "$1" >> "$LAUNCHCTL_LOG"\n[ "$1" = print ] && exit "$LAUNCHCTL_PRINT"\n' +
    '[ "$1" = bootstrap ] && [ "$LAUNCHCTL_PRINT" = 0 ] && exit 5\nexit 0\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, LAUNCHCTL_LOG: process.env.LAUNCHCTL_LOG, LAUNCHCTL_PRINT: process.env.LAUNCHCTL_PRINT };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: dir + path.delimiter + process.env.PATH, LAUNCHCTL_LOG: log, LAUNCHCTL_PRINT: '0' });
  const start = { type: 'launchd-start', substitute: false };
  executeMini(start, { home });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['print'], '停止那步没停成时服务仍在加载，回滚不再 bootstrap');
  fs.rmSync(log);
  process.env.LAUNCHCTL_PRINT = '113';
  executeMini(start, { home });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['print', 'bootstrap']);
});

test('SC7: PraiseBuild probes use the exact new-repo requests and reject personal-account routes', () => {
  const probes = praiseBuildProbes(manifest.selfTestPr);
  assert.deepEqual(probes.map(({ argv }) => argv), [
    ['api', 'repos/xindong/cindy-mivo-plugin/collaborators', '--method', 'GET', '--paginate', '--slurp',
      '-f', 'affiliation=all', '-f', 'permission=admin', '-f', 'per_page=100'],
    ['api', 'repos/xindong/cindy-mivo-plugin/issues/100/labels', '--method', 'POST', '-f', 'labels[]=mivo-review:merge-ready'],
    ['api', 'repos/xindong/cindy-mivo-plugin/issues/100/labels/mivo-review%3Amerge-ready', '--method', 'DELETE'],
  ]);
  const explain = (home, argv) => {
    assert.equal(home, '/example-mini');
    return { app: 'praisebuild', route: argv[3] === 'GET' ? 'app' : 'app-write', category: 'issues' };
  };
  const binding = { home: '/example-mini', manifest, explain };
  assert.doesNotThrow(() => verifyPraiseBuildRoutes(binding));
  for (const route of ['user', 'app>user']) {
    assert.throws(() => verifyPraiseBuildRoutes({ ...binding, explain: () => ({ app: 'praisebuild', route }) }), /读协作者权限.*保留 dry-run/);
  }
  assert.throws(() => verifyPraiseBuildRoutes({ ...binding, explain: (home, argv) =>
    argv[3] === 'DELETE' ? { app: 'other', route: 'app-write', category: 'issues' } : explain(home, argv) }), /撤接单标签.*保留 dry-run/);
  assert.throws(() => verifyPraiseBuildRoutes({ ...binding, manifest: { ...manifest, newRepo: oldRepo } }), /仅限本次新仓/);
});

test('SC8: ordered, token-free batches, with timeout naming missing seats', async () => {
  for (const [batch, span] of [[1, '1-5'], [2, '6-40']]) {
    const { body } = toRunnerBatch(manifest, batch);
    assert.ok(body.indexOf('撤销老仓 ' + oldRepo) < body.indexOf('--dry-run'));
    assert.match(body, new RegExp('座位 ' + span));
    assert.ok(body.indexOf('--dry-run') < body.indexOf('--verify'));
  }
  const runner = (number, status = 'online', name = 'mivo-review') => ({ name: 'mivo-review-l20-1-' + number, status, labels: [{ name }] });
  const read = ({ method }) => {
    assert.equal(method, 'GET');
    return [{ runners: [runner(1), runner(2), runner(3), runner(4), runner(5, 'offline'), runner(6)] }];
  };
  let now = 0;
  await assert.rejects(waitForSeats(manifest, 1, { read, now: () => now, pause: (ms) => { now += ms; } }), /#24.*l20-1-5/);
  const online = Array.from({ length: 5 }, (_, index) => runner(index + 1));
  await assert.rejects(waitForSeats(manifest, 1, { read: () => [{ runners: online }] }), /新老仓同时在线/);
  await waitForSeats(manifest, 1, { read: ({ endpoint }) => [{ runners: endpoint.includes(newRepo) ? online : [] }] });
});

test('SC5/SC9: Mini target lookup uses config / per-worktree origin; known inventory gaps stay visible', () => {
  const oldScript = "const REPO = '" + oldRepo + "';\nconst q = 'query{repository(owner:\"xindong\",name:\"mivo-canvas-plugin\")}';";
  const patched = toMonitorScript(oldScript, oldRepo);
  assert.match(patched, /workflowRepo/);
  assert.match(patched, /JSON.stringify\(cutoverOwner\)/);
  assert.doesNotThrow(() => new Function(patched));
  const sweep = 'function prState(n) { return ghJson(["--repo", REPO, "--json", "state,mergedAt"]); }\n' +
    'function a() { const branch = \x60watch/pr-${n}\x60;\n    const st = prState(n); }\n' +
    'function b() { const dir = join(LEGACY_DIR, name);\n    const st = prState(n); }\n' +
    'function c() { const n = m[1];\n    const st = prState(n); }';
  const output = toSweeperScript(sweep, oldRepo, newRepo);
  assert.doesNotThrow(() => new Function(output));
  assert.match(output, /prState\(n, wt\)/);
  assert.match(output, /prState\(n, dir\)/);
  const inventory = toCutoverInventory();
  assert.match(inventory.devices['Cindy Linux'], /休眠不用.*重新开机时再查/);
  assert.deepEqual(inventory.external.map(({ issue }) => issue), [58, 48]);
  for (const row of inventory.tasks) assert.ok(row.id && row.original && row.next && ['改', '核对', '不迁移', '保留'].includes(row.disposition));
});

test('Mini 写入前挡住不匹配的接单标签、写入者和非 admin 批准门', () => {
  const auto_intake = { label: readyLabel, label_actors: ['praisebuild[bot]'] };
  const policy = { auto_intake, mivo_require_non_admin_approval: true };
  assert.doesNotThrow(() => checkMergeIntakePolicy(policy));
  assert.throws(() => checkMergeIntakePolicy({ ...policy, auto_intake: { ...auto_intake, label: 'review:merge-ready' } }), /标签未对齐/);
  assert.throws(() => checkMergeIntakePolicy({ ...policy, auto_intake: { ...auto_intake, label_actors: ['praisebuild[bot]', 'github-actions[bot]'] } }), /写入者必须仅为/);
  assert.throws(() => checkMergeIntakePolicy({ ...policy, mivo_require_non_admin_approval: false }), /未启用.*批准门/);
  assert.throws(() => checkMergeIntakePolicy({ auto_intake }), /未启用.*批准门/);
});

test('SC14: Mini 校验三个分流目录的固定版本和可执行文件', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-router-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const app of ['praisebuild', 'praisewatch', 'praisetriage']) {
    const dir = path.join(home, 'mivo-gh-router', app);
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin/gh'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'VERSION'), skillSha + '\n');
  }
  checkRouterRelease(home, skillSha);
  const watch = path.join(home, 'mivo-gh-router/praisewatch');
  fs.writeFileSync(path.join(watch, 'VERSION'), head + '\n');
  assert.throws(() => checkRouterRelease(home, skillSha), /praisewatch.*VERSION/);
  fs.writeFileSync(path.join(watch, 'VERSION'), skillSha + '\n');
  fs.chmodSync(path.join(watch, 'bin/gh'), 0o644);
  assert.throws(() => checkRouterRelease(home, skillSha), /praisewatch.*bin\/gh/);
});

test('Devin 与验收机不迁移；merge 演练只需 PraiseBuild，Vigil 分类仍迁', () => {
  const rehearsal = toManifest(JSON.stringify({ ...manifest, rehearsal: true, rehearsalInstallationIds: { praisebuild: 17 } }));
  assert.deepEqual(rehearsal.rehearsalInstallationIds, { praisebuild: 17 });
  const inventory = toCutoverInventory();
  assert.equal(inventory.devinExclusion.disposition, '不迁移');
  assert.match(inventory.devinExclusion.reason, /2026-12-02/);
  const tasks = inventory.tasks.filter(({ task }) => task.includes('Devin'));
  assert.equal(tasks.length, 2);
  for (const { disposition, original, next, reason } of tasks) {
    assert.equal(disposition, '不迁移');
    assert.equal(original, next);
    assert.match(reason, /2026-12-02/);
  }
  const qa = inventory.mini.find(({ name }) => name === '验收机');
  assert.equal(qa.disposition, '不迁移');
  assert.match(qa.path, /praise-qa-gh\.sh,check-queue\.sh/);
  assert.equal(inventory.mini.find(({ name }) => name === 'Vigil prio-sync').disposition, '改');
});

test('SC5/SC6: scoped fresh install archives just the instance and restores config, plist and old mirror bytes', async (t) => {
  const tmp = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, 'cutover-mini-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (name) => path.join(home, name);
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o640 });
  };
  const runGit = (repo, ...args) => {
    const result = spawnSync('git', ['-C', file(repo), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const root = 'mivo-prereview';
  const skill = root + '/skill';
  const mirror = root + '/repos/mivo';
  const config = root + '/config/mivo.json';
  const monitor = root + '/monitor/scripts/schedule-checks/';
  const router = 'mivo-gh-router/praisebuild/config.json';
  const policy = 'praise-merge-runtime/config/policy.json';
  const steward = '.config/pr-steward/profile.json';
  const sweeper = 'Library/Application Support/CindyGlobal/owners/fixture/bots/bot_1792783177411_ze41n4/workspace/scripts/watch-cleanup.mjs';
  const protectedPaths = [root + '/check-queue.sh', root + '/praise-qa-gh.sh', 'mivo-gh-router/praisewatch/config.json',
    'mivo-gh-router/praisetriage/config.json', '_ops/lifeline-v3/config.json', '_ops/mivo-watcher/config/profile.json',
    '_ops/issue-agent-code/preserved', '_ops/bug-doctor/preserved', 'product-rules/preserved'];
  for (const name of protectedPaths) write(name, name + '\n');
  for (const repo of [skill, mirror]) {
    fs.mkdirSync(file(repo), { recursive: true });
    runGit(repo, 'init', '-q', '-b', 'main');
    runGit(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
    runGit(repo, 'remote', 'add', 'origin', 'https://github.com/' + oldRepo + '.git');
  }
  write(config, '{"workflowRepo":"' + oldRepo + '","targetRepo":"' + oldRepo + '","mode":"live","workflowRef":"main"}\n');
  write(miniPlist, 'old plist bytes');
  write(root + '/state/mivo/state.json', 'old state');
  const buildConfig = { installationId: 17, repos: [oldRepo], routes: { writes: true, adminRead: true },
    writePermissions: { issues: 'write' }, tokenPermissions: { administration: 'read' } };
  write(router, buildConfig);
  write(policy, { repos: { [oldRepo]: { lane: 'mivo' } } });
  write('praise-merge-runtime/VERSION', skillSha);
  write(steward, { repos: [oldRepo], botScopes: ['PraiseZhu/*', oldRepo] });
  write(manifest.prioRepoClassFile, { mivo: [oldRepo], exclude: [] });
  write(monitor + 'mivo.mjs', "const REPO = '" + oldRepo + "';\nconst q = 'query{repository(owner:\"xindong\",name:\"mivo-canvas-plugin\")}';");
  write(monitor + 'mivo-2.mjs', 'auto-update.mjs');
  write(monitor + 'autofix-followup.mjs', 'AUTOFIX_LEDGER');
  write(root + '/monitor/scripts/praisebuild-write/pb.mjs', 'Review-PR');
  write(sweeper, 'function prState(n) { return ghJson(["--repo", REPO, "--json", "state,mergedAt"]); }\n' +
    'function a() { const branch = \x60watch/pr-${n}\x60;\n    const st = prState(n); }\n' +
    'function b() { const dir = join(LEGACY_DIR, name);\n    const st = prState(n); }\n' +
    'function c() { const n = m[1];\n    const st = prState(n); }');
  const original = new Map([...protectedPaths, config, miniPlist, router, policy, steward, manifest.prioRepoClassFile, sweeper, monitor + 'mivo.mjs',
    root + '/state/mivo/state.json', mirror + '/.git/config'].map((name) => [name, fs.readFileSync(file(name))]));
  const installer = file('installer');
  write('installer', [
    'set -eu', 'while [ "$#" -gt 0 ]; do case "$1" in --target-repo) target="$2"; shift;; --no-load) ;; *) shift;; esac; shift; done',
    'git init -q "$HOME/mivo-prereview/repos/mivo"', 'git -C "$HOME/mivo-prereview/repos/mivo" remote add origin "https://github.com/$target.git"',
    'mkdir -p "$HOME/mivo-prereview/state/mivo"',
    'printf \'{"targetRepo":"%s","workflowRepo":"%s","mode":"dry-run","workflowRef":"main"}\\n\' "$target" "$target" > "$HOME/mivo-prereview/config/mivo.json"',
    'printf "new plist" > "$HOME/Library/LaunchAgents/com.mivo.prereview.mivo.plist"',
  ].join('\n'));
  const rehearse = { ...manifest, rehearsal: true };
  const options = { home, installer, isolated: true };
  const deps = { skillSha, praiseBuildId: 17, readMergePolicy: () => ({ lane: 'mivo', mivo_integration: false }), verifyMergeVersion: () => true };
  assert.throws(() => readMergeMini(rehearse, options, { ...deps, praiseBuildId: 18 }), /installation/);
  for (const [change, message] of [
    [{ routes: { writes: {}, adminRead: true } }, /写入路由未启用/],
    [{ routes: { writes: true } }, /adminRead/],
    [{ writePermissions: { actions: 'write' } }, /issues: write/],
    [{ tokenPermissions: { metadata: 'read' } }, /administration: read/],
    [{ tokenPermissions: undefined }, /administration: read/],
  ]) {
    write(router, { ...buildConfig, ...change });
    assert.throws(() => readMergeMini(rehearse, options, deps), message);
  }
  write(router, buildConfig);
  for (const base of ['mivo-gh-router', 'mivo-gh-router/praisebuild']) {
    for (const flag of ['DISABLED', 'WRITES_DISABLED']) {
      const marker = base + '/' + flag;
      write(marker, '');
      assert.throws(() => readMergeMini(rehearse, options, deps), new RegExp(marker));
      fs.unlinkSync(file(marker));
    }
  }
  assert.throws(() => readMergeMini(rehearse, options, { ...deps, verifyMergeVersion: () => false }), /未部署/);
  const steps = readMergeMini(rehearse, options, deps);
  assert.equal(await runMergeCutover({ manifest: rehearse, segment: 'mini', ...options,
    prepare: (step, directory, index) => prepareMiniStep(step, home, directory, index),
    execute: (kind, op) => { assert.equal(kind, 'mini'); executeMini(op, options); },
    phases: (append) => append('mini', steps),
  }), 0);
  const current = JSON.parse(fs.readFileSync(file(config), 'utf8'));
  assert.equal(current.workflowRepo, newRepo);
  assert.equal(current.mode, 'dry-run');
  for (const name of protectedPaths) assert.deepEqual(fs.readFileSync(file(name)), original.get(name));
  assert.deepEqual(JSON.parse(fs.readFileSync(file(router))).repos, [oldRepo, newRepo]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(steward))).botScopes, ['PraiseZhu/*', oldRepo, newRepo]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(manifest.prioRepoClassFile))).mivo, [oldRepo, newRepo]);
  const dir = file(root + '/cutover-backup');
  const [journal] = fs.readdirSync(dir);
  runRollback({ ...readJournal(path.join(dir, journal), home), undo: (op, directory, kind) => {
    assert.equal(kind, 'mini'); undoMini(op, directory, options);
  } });
  for (const [name, bytes] of original) assert.deepEqual(fs.readFileSync(file(name)), bytes, name);

  // SC15: pre-cutover missing old repo is still rejected; full mini + live + shutdown allows post-shutdown re-run and restores original bytes on rollback
  write(policy, { repos: { [newRepo]: deps.readMergePolicy() } });
  assert.throws(() => readMergeMini(rehearse, options, deps), /缺老仓策略/);
  fs.writeFileSync(file(policy), original.get(policy));
  const fullSteps = readMergeMini(rehearse, options, deps);
  const githubOps = [];
  const githubUndos = [];
  assert.equal(await runMergeCutover({ manifest: rehearse, segment: 'all', ...options,
    prepare: (step, directory, index) => prepareMiniStep(step, home, directory, index),
    execute: (kind, op) => kind === 'mini' ? executeMini(op, options) : githubOps.push(op),
    phases: async (append) => {
      await append('mini', fullSteps);
      await append('mini', [toLiveMiniStep(home)]);
      await runOldRepoShutdown(append, { manifest: rehearse, shutdown: toReviewShutdown(rehearse, fixture()), home });
    },
  }), 0);
  assert.equal(hasMergePolicyRepo(home, oldRepo), false);
  assert.equal(hasMergePolicyRepo(home, newRepo), true);
  assert.deepEqual(githubOps.map(({ endpoint }) => endpoint.split('/').slice(-2).join('/')), [
    'review-pr.yml/disable', 'review-model-check.yml/disable', 'review-watchdog.yml/disable',
  ]);
  const rerunSteps = readMergeMini(rehearse, options, deps);
  assert.equal(rerunSteps.find(({ target }) => target === policy).skip, true);
  assert.equal(toMergePolicyShutdownStep(rehearse, home).skip, true);
  const journals = fs.readdirSync(dir).filter((entry) => entry !== journal);
  assert.equal(journals.length, 1);
  runRollback({ ...readJournal(path.join(dir, journals[0]), home), undo: (op, directory, kind) => {
    if (kind === 'mini') undoMini(op, directory, options);
    else githubUndos.push(op);
  } });
  assert.deepEqual(githubUndos.map(({ endpoint }) => endpoint.split('/').slice(-2).join('/')), [
    'review-watchdog.yml/enable', 'review-model-check.yml/enable', 'review-pr.yml/enable',
  ]);
  for (const [name, bytes] of original) assert.deepEqual(fs.readFileSync(file(name)), bytes, name);
});

test('SC15: stopping old review workflows also removes old repo from praise-merge policy, preserves new repo, restores exact bytes on rollback, and stays read-only without --yes', async (t) => {
  const tmp = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, 'cutover-sc15-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const policyRel = 'praise-merge-runtime/config/policy.json';
  const policyPath = path.join(home, policyRel);
  fs.mkdirSync(path.dirname(policyPath), { recursive: true });
  const newPolicyEntry = {
    lane: 'mivo',
    mivo_integration: false,
    mivo_require_non_admin_approval: true,
    required_checks: ['mivo-policy', 'mivo-verify', 'review-pr'],
    auto_intake: { label: readyLabel, label_actors: ['praisebuild[bot]'], base: 'main', authors: ['PraiseZhu'] },
  };
  const personalEntry = { lane: 'personal', required_checks: 'all', e2e: 'required' };
  // Deliberately non-standard spacing & key order to prove byte-for-byte restoration of the old repo section.
  const rawPolicy = '{\n  "repos": {\n' +
    '    "xindong/mivo-canvas-plugin": { "lane": "mivo", "auto_intake": { "label": "review:merge-ready" } },\n' +
    '    "xindong/cindy-mivo-plugin": ' + JSON.stringify(newPolicyEntry) + ',\n' +
    '    "PraiseZhu/*": ' + JSON.stringify(personalEntry) + '\n  }\n}\n';
  fs.writeFileSync(policyPath, rawPolicy, { mode: 0o640 });
  const originalBytes = fs.readFileSync(policyPath);
  const manifestPath = path.join(home, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  // Unconfirmed commands stay strictly read-only and advertise stopping praise-merge old repo.
  for (const argv of [['--plan'], ['--apply', 'all']]) {
    const res = spawnSync(process.execPath, [cli, '--manifest', manifestPath, ...argv],
      { encoding: 'utf8', env: { HOME: home, TMPDIR: tmp, PATH: '' } });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /合并伙伴停接老仓/);
    assert.deepEqual(fs.readFileSync(policyPath), originalBytes);
    assert.equal(fs.existsSync(path.join(home, 'mivo-prereview')), false);
  }

  // Same shutdown step removes old repo from policy.json FIRST, then disables the 3 old review workflows (not pr-handoff).
  const execTrace = [];
  const undoTrace = [];
  const options = { home, installer: null, isolated: true };
  assert.equal(await runMergeCutover({ manifest, segment: 'all', ...options,
    prepare: (step, directory, index) => prepareMiniStep(step, home, directory, index),
    execute: (kind, op) => {
      if (kind === 'mini') {
        execTrace.push('mini:' + op.file);
        executeMini(op, options);
      } else {
        execTrace.push('github:' + op.endpoint.split('/').slice(-2).join('/'));
      }
    },
    phases: (append) => runOldRepoShutdown(append, { manifest, shutdown: toReviewShutdown(manifest, fixture()), home }),
  }), 0);
  assert.deepEqual(execTrace, [
    'mini:' + policyRel,
    'github:review-pr.yml/disable',
    'github:review-model-check.yml/disable',
    'github:review-watchdog.yml/disable',
  ]);
  const updated = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(hasMergePolicyRepo(home, oldRepo), false);
  assert.equal(Object.keys(updated.repos).some((key) => key.toLowerCase() === oldRepo), false);
  assert.deepEqual(updated.repos[newRepo], newPolicyEntry);
  assert.deepEqual(updated.repos['PraiseZhu/*'], personalEntry);
  assert.equal(toMergePolicyShutdownStep(manifest, home).skip, true);

  // Rollback re-enables all 3 old workflows FIRST, then restores policy.json (including old repo section) byte-for-byte.
  const backupDir = path.join(home, 'mivo-prereview/cutover-backup');
  const [journal] = fs.readdirSync(backupDir);
  runRollback({ ...readJournal(path.join(backupDir, journal), home), undo: (op, directory, kind) => {
    if (kind === 'mini') {
      undoTrace.push('mini:' + op.file);
      undoMini(op, directory, options);
    } else {
      undoTrace.push('github:' + op.endpoint.split('/').slice(-2).join('/'));
    }
  } });
  assert.deepEqual(fs.readFileSync(policyPath), originalBytes);
  assert.equal(fs.statSync(policyPath).mode & 0o777, 0o640);
  assert.deepEqual(undoTrace, [
    'github:review-watchdog.yml/enable',
    'github:review-model-check.yml/enable',
    'github:review-pr.yml/enable',
    'mini:' + policyRel,
  ]);

  // When disabling the first old review workflow fails, old repo is already removed from policy.json (never review-off + merge-on).
  const failHome = fs.mkdtempSync(path.join(tmp, 'cutover-sc15-fail-'));
  t.after(() => fs.rmSync(failHome, { recursive: true, force: true }));
  const failPolicyPath = path.join(failHome, policyRel);
  fs.mkdirSync(path.dirname(failPolicyPath), { recursive: true });
  fs.writeFileSync(failPolicyPath, rawPolicy, { mode: 0o640 });
  const failOptions = { home: failHome, installer: null, isolated: true };
  assert.equal(await runMergeCutover({ manifest, segment: 'all', ...failOptions,
    prepare: (step, directory, index) => prepareMiniStep(step, failHome, directory, index),
    execute: (kind, op) => {
      if (kind === 'mini') return executeMini(op, failOptions);
      const err = new Error('simulated 502 on ' + op.endpoint);
      err.httpStatus = 502;
      throw err;
    },
    phases: (append) => runOldRepoShutdown(append, { manifest, shutdown: toReviewShutdown(manifest, fixture()), home: failHome }),
  }), 1);
  assert.equal(hasMergePolicyRepo(failHome, oldRepo), false);
  assert.equal(hasMergePolicyRepo(failHome, newRepo), true);

  // Case-insensitive old repo key is also removed; missing new repo is refused without modifying policy.json.
  fs.writeFileSync(policyPath, JSON.stringify({ repos: { 'Xindong/Mivo-Canvas-Plugin': { lane: 'mivo' }, [newRepo]: newPolicyEntry } }, null, 2) + '\n');
  const caseStep = toMergePolicyShutdownStep(manifest, home);
  assert.equal(caseStep.skip, false);
  executeMini(caseStep.operation, options);
  assert.equal(hasMergePolicyRepo(home, oldRepo), false);
  assert.equal(hasMergePolicyRepo(home, newRepo), true);

  const missingNewRaw = JSON.stringify({ repos: { [oldRepo]: { lane: 'mivo' } } }, null, 2) + '\n';
  fs.writeFileSync(policyPath, missingNewRaw);
  assert.throws(() => toMergePolicyShutdownStep(manifest, home), /缺少新仓策略，拒绝停接老仓/);
  assert.equal(fs.readFileSync(policyPath, 'utf8'), missingNewRaw);
});
