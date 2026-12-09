// #275 新仓规则简化:PR 没链接任务 issue 时从 PR 正文「本 PR 包含 / 明确不包含」生成任务范围材料(作者陈述),
// 范围外 P1/P2 不挡合并;已链接任务 issue 行为不变;新仓 handoff.mode=observe 时交接文件对不上不出交接类 P2。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  readTaskIssue, parsePrBodyScope, hasPrBodyScope, isTaskBoundaryActive, toTaskBoundary,
  toTaskIssuePlanText, toTaskIssueSummary, toTaskIssuePromptLines, toTaskIssueFocusLine,
  loadTaskIssueMode, PR_BODY_SCOPE_TRUST_NOTE,
} from './task-issue.mjs';
import { splitBeyondTask, validateAnswer, finalizeReport } from './report.mjs';
import { loadHandoffMode, loadRepoHandoff, toHandoffPending, handoffDirFor } from './handoff.mjs';
import { loadRepoProfile } from './repo-profile.mjs';

const CHILD = readFileSync(new URL('./fixtures/task-issue/child-v1.md', import.meta.url), 'utf8');
const NEW_REPO = 'xindong/cindy-mivo-plugin';
const HEAD = 'a'.repeat(40);
const NO_CLOSING = () => ({ ok: true, status: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } }), stderr: '' });

const finding = (over = {}) => ({
  severity: 'P1', title: '空指针', trigger: '未登录', behavior: '抛错', impact: '白屏', fix: '判空', verify: '补测',
  evidence: [{ path: over.path ?? 'modules/c/x.ts', line: 2 }], evidenceComplete: true, evidenceRegular: true,
  origin: 'introduced', bugClass: 'null-deref', instances: [], supersedes: null, seenRounds: 1,
  path: 'modules/c/x.ts', line: 2, side: 'RIGHT', deferredTo: null, beyondTask: 'none', beyondTaskQuote: '',
  ...over,
});

test('SC1:PR 没链接任务 issue,正文写「本 PR 包含 / 明确不包含」→ 生成作者陈述范围材料,modules/c/x.ts 的 P1/P2 归为范围外不挡合并', () => {
  const prBody = [
    '### 范围',
    '- 本 PR 包含：`modules/a/**`',
    '- 明确不包含：`modules/b/**`',
    '- 用户可见变化：无',
  ].join('\n');
  const material = readTaskIssue({
    repo: NEW_REPO, pr: 42, prBody, prTitle: 'feat(a): 改动 a 模块', baseRefName: 'main',
    files: ['modules/a/index.ts', 'modules/c/x.ts'], mode: 'enforce', ghFn: NO_CLOSING,
  });

  assert.equal(material.status, 'read');
  assert.equal(material.via, 'pr-body');
  assert.equal(material.ref, null);
  assert.equal(material.issue.trust, 'author');
  assert.equal(material.issue.trustLabel, '作者陈述');
  assert.equal(material.issue.trustNote, PR_BODY_SCOPE_TRUST_NOTE);
  assert.deepEqual(material.issue.scopePatterns, ['modules/a/**']);
  assert.deepEqual(material.issue.notDoPatterns, ['modules/b/**']);
  assert.match(material.issue.sections.范围, /modules\/a\/\*\*/);
  assert.match(material.issue.sections.不做, /modules\/b\/\*\*/);
  assert.deepEqual(material.derived.scopeOutside, ['modules/c/x.ts']);
  assert.equal(isTaskBoundaryActive(material), true);

  // 结果包摘要显式标出任务范围来源是 PR 正文(供 SC6 result.json 核对)
  const summary = toTaskIssueSummary(material);
  assert.equal(summary.ref, null);
  assert.equal(summary.via, 'pr-body');
  assert.equal(summary.source, 'pr-body');
  assert.equal(summary.trust, 'author');
  assert.equal(summary.status, 'read');

  // 范围判定:modules/c/x.ts 的 P1/P2 归为范围外、不挡合并;modules/a/index.ts 的 P1 和任意文件的 P0 照常阻断
  const boundary = toTaskBoundary(material);
  assert.equal(boundary.active, true);
  assert.equal(boundary.via, 'pr-body');
  const out = splitBeyondTask({
    findings: [
      finding({ key: '111111111111', severity: 'P1', path: 'modules/c/x.ts' }),
      finding({ key: '222222222222', severity: 'P2', path: 'modules/c/x.ts', title: '边界问题' }),
      finding({ key: '333333333333', severity: 'P1', path: 'modules/b/y.ts', title: 'b 模块问题', beyondTask: 'not-do', beyondTaskQuote: '明确不包含：`modules/b/**`' }),
      finding({ key: '444444444444', severity: 'P1', path: 'modules/a/index.ts', title: 'a 模块真实问题' }),
      finding({ key: '555555555555', severity: 'P0', path: 'modules/c/x.ts', title: 'c 模块严重泄露' }),
    ],
    boundary,
  });
  assert.deepEqual(out.beyond.map((f) => [f.path, f.severity]), [
    ['modules/c/x.ts', 'P1'],
    ['modules/c/x.ts', 'P2'],
    ['modules/b/y.ts', 'P1'],
  ]);
  assert.deepEqual(out.findings.map((f) => [f.path, f.severity]), [
    ['modules/a/index.ts', 'P1'],
    ['modules/c/x.ts', 'P0'],
  ]);

  // 任务书输出包含 PR 正文范围和越界文件
  const promptText = toTaskIssuePromptLines({ material, file: '/in/task-issue.json' }).join('\n');
  assert.match(promptText, /## 任务范围\(来自 PR 正文,作者陈述/);
  assert.match(promptText, /modules\/a\/\*\*/);
  assert.match(promptText, /modules\/b\/\*\*/);
  assert.match(promptText, /越界文件:modules\/c\/x\.ts/);
  assert.match(toTaskIssueFocusLine(material), /任务范围\(来自 PR 正文\)/);
});

test('SC1 解析边界:支持裸行、多行子列表、不做小节;忽略占位词、模板其他字段、HTML 注释与代码块', () => {
  const bare = parsePrBodyScope('本 PR 包含：`modules/a/**`\n明确不包含：`modules/b/**`');
  assert.deepEqual([bare.hasScope, bare.scopePatterns, bare.notDoPatterns], [true, ['modules/a/**'], ['modules/b/**']]);

  const multi = parsePrBodyScope('### 范围\n- 本 PR 包含：\n  - `modules/a/**`\n  - `modules/d/x.ts`\n- 明确不包含：\n  - `modules/b/**`\n');
  assert.deepEqual(multi.scopePatterns, ['modules/a/**', 'modules/d/x.ts']);
  assert.deepEqual(multi.notDoPatterns, ['modules/b/**']);

  const emptyTemplate = '### 范围\n- 本 PR 包含：\n- 明确不包含：<!-- 写这里 -->\n- 用户可见变化：无\n- 是否影响已有调用：无 / 有，说明：\n';
  assert.equal(hasPrBodyScope(emptyTemplate), false);
  assert.equal(hasPrBodyScope('- 本 PR 包含：无\n- 明确不包含：暂无'), false);
  assert.equal(hasPrBodyScope('```md\n- 本 PR 包含：`modules/a/**`\n```'), false);

  // observe 模式下不激活范围免阻断
  const obs = readTaskIssue({ repo: NEW_REPO, pr: 42, prBody: '本 PR 包含：`modules/a/**`', files: ['modules/c/x.ts'], mode: 'observe', ghFn: NO_CLOSING });
  assert.equal(obs.via, 'pr-body');
  assert.equal(isTaskBoundaryActive(obs), false);
  assert.equal(toTaskBoundary(obs), null);
});

test('SC2:PR 链接了任务 issue 时仍按 issue 取范围,不落入 PR 正文兜底,行为与改动前一致', () => {
  const childBody = CHILD.replace(/## 依赖[\s\S]*?(?=\n## )/, '## 依赖\n\n无\n');
  const issueNode = {
    number: 12, title: '[子] 导出选区', url: `https://github.com/${NEW_REPO}/issues/12`, body: childBody,
    createdAt: '2026-11-01T00:00:00Z', author: { login: 'PraiseZhu' },
    userContentEdits: { nodes: [] }, comments: { nodes: [] }, timelineItems: { totalCount: 0, nodes: [] },
  };
  const ghFn = (args, options = {}) => {
    if (args[1] !== 'graphql') return { ok: false, status: 1, stdout: JSON.stringify({ status: '404' }), stderr: 'HTTP 404' };
    const q = JSON.parse(options.input ?? '{}');
    if (/timelineItems/.test(q.query)) return { ok: true, status: 0, stdout: JSON.stringify({ data: { repository: { issue: issueNode } } }), stderr: '' };
    return { ok: true, status: 0, stdout: JSON.stringify({ data: { repository: {} } }), stderr: '' };
  };
  const prBody = '任务 issue：#12\n\n- 本 PR 包含：`modules/fake/**`\n- 明确不包含：`src/**`';
  const material = readTaskIssue({
    repo: NEW_REPO, pr: 42, prBody, baseRefName: 'main', files: ['src/export/regionPng.ts'],
    maintainers: ['PraiseZhu'], mode: 'enforce', ghFn,
  });
  assert.equal(material.status, 'read');
  assert.equal(material.via, 'line');
  assert.equal(material.ref, `${NEW_REPO}#12`);
  assert.equal(material.issue.trust, 'plan');
  assert.ok(material.issue.scopePatterns.some((p) => p.includes('regionPng')));
  assert.ok(!material.issue.scopePatterns.includes('modules/fake/**'));
  const summary = toTaskIssueSummary(material);
  assert.deepEqual(Object.keys(summary), ['ref', 'digest', 'trust', 'scList', 'parent', 'baseRef', 'status', 'truncated']);
  assert.equal(toTaskBoundary(material).via, undefined);
  assert.ok(toTaskIssuePlanText(material).notDo.length > 0);
});

test('SC5:新仓 handoff.mode=observe,PR 带交接文件且与改动对不上时不出交接类 P2(P0/P1 与代码 P2 仍阻断)', () => {
  const profile = loadRepoProfile(NEW_REPO);
  assert.equal(loadHandoffMode(profile.featuresFile).mode, 'observe');
  assert.equal(loadTaskIssueMode(profile.featuresFile).autoIssue.mode, 'off');

  // 交接门 observe 下不打回
  const handoff = loadRepoHandoff({
    profile, featureMode: 'observe', body: '变更范围：canvas', head: HEAD,
    ghFn: () => ({ ok: true, stdout: JSON.stringify({ workflow_runs: [] }) }),
  });
  assert.deepEqual(toHandoffPending(handoff, { firstReview: true }), []);

  // PR diff 带交接文件 review.md / qa.md 与实际代码改动;交接文件上的 P2 仅作提醒、不进 findings
  const dir = handoffDirFor(42, profile.paths);
  const reviewPath = `${dir}/review.md`;
  const qaPath = `${dir}/qa.md`;
  const codePath = 'modules/canvas/src/a.ts';
  const diffFiles = {
    [reviewPath]: { rightLines: new Set([1, 2]), addedLines: new Set([2]) },
    [qaPath]: { rightLines: new Set([1, 2]), addedLines: new Set([2]) },
    [codePath]: { rightLines: new Set([1, 2]), addedLines: new Set([2]) },
  };
  const baseReport = '## Findings\n\n[P2] 交接对不上\n\n## Rule coverage\n\nAGENTS.md\n\n## Verification\n\n未执行\n\n## Overall\n\nchanges-requested —— 1 条 P2\n';
  const handoffP2 = {
    severity: 'P2', title: 'review.md 改动地图与实际改动文件对不上', trigger: '审阅交接', behavior: '漏列文件', impact: '提示信息过时',
    fix: '更新 review.md', verify: '核对 diff', evidence: [{ path: reviewPath, line: 2 }], origin: 'introduced', bugClass: 'handoff-mismatch',
    instances: [{ path: qaPath, line: 1 }], supersedes: null, path: reviewPath, line: 2, side: 'RIGHT', deferredTo: null, handoffRiskIds: [],
    beyondTask: 'none', beyondTaskQuote: '',
  };
  const checkedObserve = validateAnswer(
    { report: baseReport, findings: [handoffP2], handoffCoverage: [] },
    { diffFiles, handoff: { featureMode: 'observe', dir } },
  );
  assert.equal(checkedObserve.ok, true);
  assert.deepEqual(checkedObserve.findings, [], 'observe 模式下交接文件 P2 不阻断');
  assert.match(checkedObserve.notes[0], /交接文件.*observe 模式仅作提醒、不阻断/);
  const finalReport = finalizeReport({
    report: checkedObserve.report, findings: checkedObserve.findings,
    pr: 42, url: `https://github.com/${NEW_REPO}/pull/42`, head: HEAD, base: HEAD, diffHash: 'd1', tier: 'standard', scope: { mode: 'full', reason: '首次审查' },
  });
  assert.match(finalReport, /## Findings\n\n无/);
  assert.match(finalReport, /pass —— 没有 P0\/P1\/P2。/);

  // 对照:同文件上的 P0/P1 或代码文件上的 P2 照常阻断;enforce 模式下交接 P2 照常阻断
  const codeP2 = { ...handoffP2, title: '代码逻辑缺陷', path: codePath, evidence: [{ path: codePath, line: 2 }], instances: [] };
  const handoffP0 = { ...handoffP2, severity: 'P0', title: 'review.md 泄露真实密钥', instances: [] };
  const checkedMixed = validateAnswer(
    { report: baseReport, findings: [handoffP2, codeP2, handoffP0], handoffCoverage: [] },
    { diffFiles, handoff: { featureMode: 'observe', dir } },
  );
  assert.deepEqual(checkedMixed.findings.map((f) => [f.path, f.severity]), [[codePath, 'P2'], [reviewPath, 'P0']]);

  const checkedEnforce = validateAnswer(
    { report: baseReport, findings: [handoffP2], handoffCoverage: [] },
    { diffFiles, handoff: { featureMode: 'enforce', dir } },
  );
  assert.equal(checkedEnforce.findings.length, 1, 'enforce 模式下照常保留');
});

test('预审回归:关联 issue 查询失败有 gaps 时不兜底到 PR 正文,保持 fail-closed', () => {
  const prBody = 'Closes #12\n\n### 范围\n- 本 PR 包含：`modules/a/**`\n- 明确不包含：`modules/b/**`\n';
  const failGh = () => ({ ok: false, status: 1, stdout: '', stderr: 'HTTP 502' });
  const material = readTaskIssue({
    repo: NEW_REPO, pr: 42, prBody, baseRefName: 'main', files: ['modules/a/index.ts', 'modules/c/x.ts'],
    mode: 'enforce', ghFn: failGh,
  });
  assert.equal(material.via, null);
  assert.equal(material.issue, null);
  assert.ok(material.gaps.length > 0);
  assert.equal(isTaskBoundaryActive(material), false);
  const out = splitBeyondTask({
    findings: [finding({ key: '666666666666', severity: 'P1', path: 'modules/c/x.ts' })],
    boundary: toTaskBoundary(material),
  });
  assert.equal(out.findings.length, 1, '读关联失败时不得凭 PR 正文免除阻断');
  assert.equal(out.beyond.length, 0);
});

test('预审回归:明确不包含/不做以否定词开头、+ 列表项、加粗冒号空字段、跨 notDo 与范围外的 instances 均正确判定', () => {
  // P2 #2: 明确不包含以「不改」开头时仍提取反引号路径
  const negScope = parsePrBodyScope([
    '### 范围',
    '- 本 PR 包含：`modules/**`',
    '- 明确不包含：不改 `modules/b/**`；不动 `modules/legacy/**`',
  ].join('\n'));
  assert.deepEqual(negScope.scopePatterns, ['modules/**']);
  assert.deepEqual(negScope.notDoPatterns, ['modules/b/**', 'modules/legacy/**']);

  // P2 #3: 冒号在加粗内或值被加粗包裹的空字段判为未填
  assert.equal(hasPrBodyScope('### 范围\n- **本 PR 包含：**\n- **明确不包含：**\n'), false);
  assert.equal(hasPrBodyScope('### 范围\n- **本 PR 包含**：**无**\n- **明确不包含**：*暂无*\n'), false);
  const boldFilled = parsePrBodyScope('### 范围\n- **本 PR 包含：** `modules/a/**`\n- **明确不包含：**\n');
  assert.equal(boldFilled.hasScope, true);
  assert.deepEqual(boldFilled.scopePatterns, ['modules/a/**']);

  // P2 #4: + 列表项在子列表与「不做」小节里均可提取路径
  const plusScope = parsePrBodyScope([
    '### 范围',
    '- 本 PR 包含：',
    '  + `modules/a/**`',
    '### 不做',
    '+ 不改 `modules/b/**`',
  ].join('\n'));
  assert.deepEqual(plusScope.scopePatterns, ['modules/a/**']);
  assert.deepEqual(plusScope.notDoPatterns, ['modules/b/**']);

  // P2 #6: path 在 notDo、instances 在范围外(所有位置都在本 PR 范围外)→ 归为范围外
  const material = readTaskIssue({
    repo: NEW_REPO, pr: 42,
    prBody: '- 本 PR 包含：`modules/**`\n- 明确不包含：不改 `modules/b/**`\n',
    baseRefName: 'main', files: ['modules/a/index.ts', 'modules/b/y.ts', 'scripts/x.mjs'],
    mode: 'enforce', ghFn: NO_CLOSING,
  });
  const boundary = toTaskBoundary(material);
  const out = splitBeyondTask({
    findings: [
      finding({
        key: '777777777777', severity: 'P1', path: 'modules/b/y.ts',
        instances: [{ path: 'scripts/x.mjs', line: 1 }],
      }),
      finding({
        key: '888888888888', severity: 'P1', path: 'modules/b/y.ts',
        instances: [{ path: 'modules/a/index.ts', line: 1 }],
      }),
    ],
    boundary,
  });
  assert.deepEqual(out.beyond.map((f) => f.key), ['777777777777'], '全部位置均在范围外或明确不包含内时移出阻断');
  assert.deepEqual(out.findings.map((f) => f.key), ['888888888888'], '只要有一个实例落在本 PR 范围内就保留阻断');
});
