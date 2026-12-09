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

test('单审回归(P1 #1):PR 正文只有反引号符号名或裸 */** 时不生成路径约束,改动文件上的 introduced P1 仍阻断', () => {
  const symbolOnlyBody = [
    '### 范围',
    '- 本 PR 包含：修复 `framesForceAdaptive` 未锁定 `adaptive`（`handoff.mode` 改为 `observe`）',
    '- 明确不包含：`*`、`**`、`**/*`、`./**`、`xindong/cindy-mivo-plugin#92`、`https://github.com/a/b`',
  ].join('\n');
  const parsed = parsePrBodyScope(symbolOnlyBody);
  assert.equal(parsed.hasScope, true, '自然语言范围仍算已填,不被缺范围提问误拦');
  assert.deepEqual(parsed.scopePatterns, [], '纯符号名/配置名不得生成 scopePatterns');
  assert.deepEqual(parsed.notDoPatterns, [], '裸 */**/链接/issue 引用不得生成 notDoPatterns');

  const material = readTaskIssue({
    repo: NEW_REPO, pr: 97, prBody: symbolOnlyBody, baseRefName: 'main',
    files: ['modules/canvas/src/layout.ts'], mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  assert.equal(material.via, 'pr-body');
  assert.deepEqual(material.issue.scopePatterns, []);
  assert.deepEqual(material.issue.notDoPatterns, []);
  const out = splitBeyondTask({
    findings: [finding({ key: '991111111111', severity: 'P1', origin: 'introduced', path: 'modules/canvas/src/layout.ts' })],
    boundary: toTaskBoundary(material),
  });
  assert.equal(out.findings.length, 1, '无路径约束时本 PR 改动文件上的 introduced P1 必须照常阻断');
  assert.equal(out.beyond.length, 0);

  // 纵深防御:即使直接传入带非路径符号或裸通配的 boundary,report 侧也过滤不放行
  const rawOut = splitBeyondTask({
    findings: [finding({ key: '991111111112', severity: 'P1', path: 'modules/canvas/src/layout.ts' })],
    boundary: {
      active: true, via: 'pr-body', planText: { notDo: [], otherWork: [], accepted: [] },
      scopePatterns: ['framesForceAdaptive', 'adaptive'], notDoPatterns: ['*', '**'], alwaysInScope: [], stagePr: false,
    },
  });
  assert.equal(rawOut.findings.length, 1);
  assert.equal(rawOut.beyond.length, 0);

  // 混合写法:保留路径/glob,忽略同行里的纯符号名
  const mixed = parsePrBodyScope('- 本 PR 包含：修复 `framesForceAdaptive`（改动 `modules/a/**`）\n');
  assert.deepEqual(mixed.scopePatterns, ['modules/a/**']);
});

test('单审回归(P2 #2):明确不包含写测试 glob 不触发 __tests__ 辅助放宽,范围内 __tests__/helper.ts 的 P1 仍阻断', () => {
  const prBody = [
    '### 范围',
    '- 本 PR 包含：`modules/a/**`',
    '- 明确不包含：`persistProvisionalRestore*.test.ts`',
  ].join('\n');
  const parsed = parsePrBodyScope(prBody);
  assert.deepEqual(parsed.scopePatterns, ['modules/a/**']);
  assert.deepEqual(parsed.notDoPatterns, ['persistProvisionalRestore*.test.ts']);
  assert.ok(!parsed.notDoPatterns.some((p) => p.includes('__tests__')), 'notDo 不得放大出 **/__tests__/**/*');

  const material = readTaskIssue({
    repo: NEW_REPO, pr: 98, prBody, baseRefName: 'main',
    files: ['modules/a/__tests__/helper.ts'], mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  const out = splitBeyondTask({
    findings: [finding({ key: '992222222222', severity: 'P1', path: 'modules/a/__tests__/helper.ts' })],
    boundary: toTaskBoundary(material),
  });
  assert.equal(out.findings.length, 1, '范围内 modules/a/__tests__/helper.ts 上的 P1 必须仍阻断');
  assert.equal(out.beyond.length, 0);

  // 正向「包含」里的测试 glob 仍保留测试辅助放宽
  const incTest = parsePrBodyScope('- 本 PR 包含：`modules/a/**/*.test.ts`\n');
  assert.ok(incTest.scopePatterns.includes('modules/a/**/__tests__/**/*'));
});

test('单审回归(P2 #3):老仓真实配置(autoIssue.mode=enforce)未链 issue 时不走 PR 正文兜底,保持 unlinked 且照常阻断', () => {
  const oldProfile = loadRepoProfile('xindong/mivo-canvas-plugin');
  const oldFeatures = loadTaskIssueMode(oldProfile.featuresFile);
  assert.equal(oldFeatures.mode, 'enforce');
  assert.equal(oldFeatures.autoIssue.mode, 'enforce');

  const prBody = '### 范围\n- 本 PR 包含：`modules/a/**`\n- 明确不包含：`modules/b/**`\n';
  const material = readTaskIssue({
    repo: 'xindong/mivo-canvas-plugin', pr: 42, prBody, baseRefName: 'main', headRefName: 'chore/changelog-2026-12-09',
    files: ['modules/c/x.ts'], mode: oldFeatures.mode, autoIssueMode: oldFeatures.autoIssue.mode, ghFn: NO_CLOSING,
  });
  assert.equal(material.status, 'unlinked');
  assert.equal(material.via, null);
  assert.equal(material.issue, null);
  assert.equal(isTaskBoundaryActive(material), false);
  const out = splitBeyondTask({
    findings: [finding({ key: '993333333333', severity: 'P1', path: 'modules/c/x.ts' })],
    boundary: toTaskBoundary(material),
  });
  assert.equal(out.findings.length, 1, '老仓未链 issue 时保持与 main 一致,照常阻断');
  assert.equal(out.beyond.length, 0);

  // 确认 server/review.mjs 把 autoIssueMode 透传给 collectTaskIssue
  const reviewSrc = readFileSync(new URL('../server/review.mjs', import.meta.url), 'utf8');
  assert.match(reviewSrc, /collectTaskIssue\([\s\S]*autoIssueMode:\s*taskIssueMode\.autoIssue\.mode/);
});

test('单审回归(P2 #4):无列表符标签接零缩进列表与 #### 本 PR 包含小节均可识别(hasScope=true)', () => {
  // 写法 ①: 无列表符标签接零缩进列表(裸标签 & 加粗标签)
  const bareLabel = parsePrBodyScope([
    '本 PR 包含：',
    '- `modules/a/**`',
    '明确不包含：',
    '- `modules/b/**`',
  ].join('\n'));
  assert.equal(bareLabel.hasScope, true);
  assert.deepEqual(bareLabel.scopePatterns, ['modules/a/**']);
  assert.deepEqual(bareLabel.notDoPatterns, ['modules/b/**']);

  const boldLabel = parsePrBodyScope([
    '**本 PR 包含**：',
    '- `modules/a/**`',
    '',
    '**明确不包含：**',
    '- `modules/b/**`',
  ].join('\n'));
  assert.equal(boldLabel.hasScope, true);
  assert.deepEqual(boldLabel.scopePatterns, ['modules/a/**']);
  assert.deepEqual(boldLabel.notDoPatterns, ['modules/b/**']);

  // 写法 ②: #### 本 PR 包含小节(独立小节 & 范围下的 #### 包含)
  const headingInclude = parsePrBodyScope([
    '### 范围',
    '#### 本 PR 包含',
    '- `modules/a/**`',
    '#### 明确不包含',
    '- `modules/b/**`',
  ].join('\n'));
  assert.equal(headingInclude.hasScope, true);
  assert.deepEqual(headingInclude.scopePatterns, ['modules/a/**']);
  assert.deepEqual(headingInclude.notDoPatterns, ['modules/b/**']);

  const standaloneHeading = parsePrBodyScope('## 改动说明\n\n#### 本 PR 包含\n- 修复渲染闪烁\n');
  assert.equal(standaloneHeading.hasScope, true);
  assert.deepEqual(standaloneHeading.scopePatterns, []);

  // 负例:空小节与无列表符空标签接模板元数据项仍判 hasScope=false
  assert.equal(hasPrBodyScope('#### 本 PR 包含\n<!-- 待补充 -->\n#### 明确不包含\n无\n'), false);
  assert.equal(hasPrBodyScope('本 PR 包含：\n- 用户可见变化：无\n- 是否影响已有调用：无\n'), false);
});

test('复审回归(P1 #1):带 / 非路径词(@mivo/design-system、integration/3d-beta、width/height/title)匹配 0 个改动文件时不生效;无尾 / 目录(modules/shared)按目录处理', () => {
  // 1) @mivo/design-system / integration/3d-beta / width/height/title 均匹配不上改动文件 → scopePatterns 清空,introduced P1 照常阻断
  for (const [label, prBody, file] of [
    ['@mivo/design-system', '- 本 PR 包含：接入 `@mivo/design-system` 按钮样式\n', 'modules/canvas/src/Btn.tsx'],
    ['integration/3d-beta', '- 本 PR 包含：同步 `integration/3d-beta` 分支改动\n', 'modules/canvas/src/scene.ts'],
    ['width/height/title', '- 本 PR 包含：修复 `width/height/title` 字段回写\n', 'modules/canvas/src/node.ts'],
  ]) {
    const material = readTaskIssue({
      repo: NEW_REPO, pr: 104, prBody, baseRefName: 'main', files: [file],
      mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
    });
    assert.equal(material.via, 'pr-body', label);
    assert.deepEqual(material.issue.scopePatterns, [], `${label}: 匹配 0 个改动文件时放弃路径约束`);
    assert.equal(material.derived.scopeOutside, null, `${label}: 不把改动文件标成越界`);
    const out = splitBeyondTask({
      findings: [finding({ key: '994444444441', severity: 'P1', origin: 'introduced', path: file })],
      boundary: toTaskBoundary(material),
    });
    assert.equal(out.findings.length, 1, `${label}: introduced P1 必须照常阻断`);
    assert.equal(out.beyond.length, 0, label);
  }

  // 2) 无尾 `/` 的目录写法 `modules/shared`:命中改动文件目录前缀时规范化为 `modules/shared/`
  const dirBody = '### 范围\n- 本 PR 包含：`modules/shared`\n';
  const dirMaterial = readTaskIssue({
    repo: NEW_REPO, pr: 57, prBody: dirBody, baseRefName: 'main',
    files: ['modules/shared/x.ts', 'modules/canvas/y.ts'],
    mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  assert.deepEqual(dirMaterial.issue.scopePatterns, ['modules/shared/']);
  assert.deepEqual(dirMaterial.derived.scopeOutside, ['modules/canvas/y.ts']);
  const dirOut = splitBeyondTask({
    findings: [
      finding({ key: '994444444442', severity: 'P1', origin: 'introduced', path: 'modules/shared/x.ts' }),
      finding({ key: '994444444443', severity: 'P1', origin: 'introduced', path: 'modules/canvas/y.ts' }),
    ],
    boundary: toTaskBoundary(dirMaterial),
  });
  assert.deepEqual(dirOut.findings.map((f) => f.path), ['modules/shared/x.ts'], 'modules/shared/x.ts 算范围内、照常阻断');
  assert.deepEqual(dirOut.beyond.map((f) => f.path), ['modules/canvas/y.ts'], 'modules/canvas/y.ts 算范围外');

  // 无尾 `/` 的目录若一个改动文件都没命中,也 fail-closed 不生效
  const unmatchedDir = readTaskIssue({
    repo: NEW_REPO, pr: 58, prBody: dirBody, baseRefName: 'main',
    files: ['modules/canvas/y.ts'], mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  assert.deepEqual(unmatchedDir.issue.scopePatterns, []);
  const unmatchedOut = splitBeyondTask({
    findings: [finding({ key: '994444444444', severity: 'P1', origin: 'introduced', path: 'modules/canvas/y.ts' })],
    boundary: toTaskBoundary(unmatchedDir),
  });
  assert.equal(unmatchedOut.findings.length, 1);
  assert.equal(unmatchedOut.beyond.length, 0);
});

test('复审回归(P2 #2):仓根文件(package.json、mise.toml 等)保留在范围里不免阻断,属性名(handoff.mode、on.pull_request.paths)仍排除;覆盖新仓真实 PR #23 正文', () => {
  const rootBody = [
    '### 范围',
    '- 本 PR 包含：`package.json`、`modules/a/**`（同时调整 `handoff.mode` 与 `on.pull_request.paths`）',
  ].join('\n');
  const material = readTaskIssue({
    repo: NEW_REPO, pr: 105, prBody: rootBody, baseRefName: 'main',
    files: ['package.json', 'modules/a/index.ts', 'modules/c/x.ts'],
    mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  assert.deepEqual(material.issue.scopePatterns, ['package.json', 'modules/a/**']);
  assert.deepEqual(material.derived.scopeOutside, ['modules/c/x.ts']);
  const out = splitBeyondTask({
    findings: [
      finding({ key: '995555555551', severity: 'P1', origin: 'introduced', path: 'package.json' }),
      finding({ key: '995555555552', severity: 'P1', origin: 'introduced', path: 'modules/a/index.ts' }),
      finding({ key: '995555555553', severity: 'P1', origin: 'introduced', path: 'modules/c/x.ts' }),
    ],
    boundary: toTaskBoundary(material),
  });
  assert.deepEqual(out.findings.map((f) => f.path), ['package.json', 'modules/a/index.ts'], 'package.json 上的 P1 必须仍阻断');
  assert.deepEqual(out.beyond.map((f) => f.path), ['modules/c/x.ts']);

  // 未传 files 时也能排除 handoff.mode / on.pull_request.paths 属性名
  const noFiles = parsePrBodyScope('- 本 PR 包含：调整 `handoff.mode`、`on.pull_request.paths`\n');
  assert.deepEqual(noFiles.scopePatterns, []);

  // 新仓真实 PR #23 正文:范围同时含子目录路径与仓根 `mise.toml`,mise.toml 上的 P1 照常阻断
  const pr23Body = [
    '### 范围',
    '',
    '- 本 PR 包含：',
    '  - `.github/pull_request_template.md`：全文换成 #22 里的合成模板（逐字）。',
    '  - 四个工作流 `.github/workflows/{review-pr,pr-handoff,review-model-check,review-watchdog}.yml`：从老仓搬来，只改仓内路径。',
    '  - `.github/mivo-review/`：`pr-rules.json`（按对照表改路径）、`pr-handoff-gate.cjs`、`handoff-check.mjs`、`handoff-new.mjs`、`review-watchdog.mjs`，以及 `tests/`。',
    '  - `modules/canvas/docs/pr/README.md`、`modules/canvas/docs/pr/_template/review.md`、`modules/canvas/docs/loops/review-pr-setup.md`。',
    '  - `mise.toml`：加一个 `test:review` 任务。',
    '  - `scripts/ci/collaboration-policy.mjs`：修复空模板校验回退。',
    '- 明确不包含：',
    '  - 不改本仓已有的 `pr-policy.yml`、`checks.yml`、`scripts/ci/pr-*.mjs`。',
    '  - 不搬 `scripts/ops/**`。',
    '  - 不改 `modules/canvas/src/**`、`modules/panel/**`、`modules/shared/**`、`plugin/**` 的代码。',
  ].join('\n');
  const pr23Files = [
    '.github/pull_request_template.md',
    '.github/workflows/review-pr.yml',
    '.github/mivo-review/pr-rules.json',
    'modules/canvas/docs/pr/README.md',
    'mise.toml',
    'scripts/ci/collaboration-policy.mjs',
  ];
  const pr23Material = readTaskIssue({
    repo: NEW_REPO, pr: 23, prBody: pr23Body, baseRefName: 'main', files: pr23Files,
    mode: 'enforce', autoIssueMode: 'off', ghFn: NO_CLOSING,
  });
  assert.ok(pr23Material.issue.scopePatterns.includes('mise.toml'), 'PR #23 的 mise.toml 必须保留在 scopePatterns 中');
  assert.deepEqual(pr23Material.derived.scopeOutside, []);
  const pr23Out = splitBeyondTask({
    findings: [
      finding({ key: '995555555554', severity: 'P1', origin: 'introduced', path: 'mise.toml' }),
      finding({ key: '995555555555', severity: 'P1', origin: 'introduced', path: 'modules/canvas/src/other.ts' }),
    ],
    boundary: toTaskBoundary(pr23Material),
  });
  assert.deepEqual(pr23Out.findings.map((f) => f.path), ['mise.toml'], 'PR #23 里 mise.toml 上的 P1 仍阻断');
  assert.deepEqual(pr23Out.beyond.map((f) => f.path), ['modules/canvas/src/other.ts']);
});
