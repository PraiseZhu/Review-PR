import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGACY_REPO, loadRepoProfile } from './repo-profile.mjs';
import { decideGate } from './gates.mjs';
import { fetchMaintainerAuthority, evaluateMaintainerApprovalPolicy, validateMaintainerAuthoritySnapshot, shouldTriggerProductSignoff,
  evaluateMaintainerReview, evaluateSignoffBlocking, latestIssueRelease, selectDiscussionIssueReleases } from '../../review-pr/scripts/lib.mjs';

const repo = 'cindy-mivo-plugin';
const slug = 'xindong/' + repo;
const rules = JSON.parse(readFileSync(loadRepoProfile(slug).rulesFile, 'utf8'));
const legacy = JSON.parse(readFileSync(loadRepoProfile(LEGACY_REPO).rulesFile, 'utf8'));
const ok = (value) => ({ ok: true, stdout: JSON.stringify(value) });
const row = (login, admin, type = 'User') => ({ login, permissions: { admin }, type });
const pages = [[row('NewAdmin7', true), row('PraiseZhu', false), row('Automation[bot]', true, 'Bot')], [row('SecondAdmin', true)]];

function authority(response = ok(pages)) {
  return fetchMaintainerAuthority({ owner: 'xindong', repo, maintainerSource: rules.maintainerSource, maintainerAllowlist: rules.maintainerAllowlist,
    ghFn: (args) => {
      if (args[1] === 'graphql') return ok({ data: { repository: { defaultBranchRef: { name: 'main' } } } });
      if (args.includes('repos/' + slug + '/commits/main')) return ok({ sha: 'a'.repeat(40) });
      assert.deepEqual(args, ['api', '--method', 'GET', '--paginate', '--slurp', 'repos/' + slug + '/collaborators',
        '-f', 'affiliation=all', '-f', 'permission=admin', '-f', 'per_page=100']);
      return response;
    } });
}

test('SC10:仅动态读取到的真人 admin 是维护者，权限失败不授予豁免', () => {
  const snapshot = authority();
  assert.deepEqual(snapshot.members, ['newadmin7', 'secondadmin']);
  assert.equal(rules.maintainerAllowlist, undefined);
  assert.equal(rules.botAuthorAliases, undefined);
  assert.equal(rules.signoffGate.exemptAuthors, undefined);
  assert.equal(legacy.maintainerSource, 'allowlist');
  assert.ok(legacy.maintainerAllowlist.includes('PraiseZhu'));
  const policy = (authorLogin, auth) => evaluateMaintainerApprovalPolicy({ authorLogin, authority: auth });
  assert.equal(policy('NewAdmin7', snapshot).authorIsMaintainer, true);
  assert.equal(policy('PraiseZhu', snapshot).authorIsMaintainer, false);
  assert.equal(policy('Automation[bot]', snapshot).authorIsMaintainer, false);
  for (const response of [{ ok: false, stderr: 'HTTP 403' }, ok([[row('NewAdmin7', true)], [{ login: 'unverified' }]])]) {
    const failed = authority(response);
    assert.deepEqual(failed.members, []);
    assert.equal(policy('NewAdmin7', failed).authorIsMaintainer, false);
    assert.match(failed.permissionReadError, /admin 权限失败，按非维护者处理/);
    assert.notEqual(failed.digest, authority(ok([[]])).digest);
    assert.equal(validateMaintainerAuthoritySnapshot({ ...failed, runToken: 'fixture-lock' }, { owner: 'xindong', repo, lockToken: 'fixture-lock' }).permissionReadError,
      failed.permissionReadError);
  }
});

test('SC11:非 admin 的 UI 改动等确认；GitHub 或可信且已映射的 Slack 留言才放行', () => {
  const snapshot = authority();
  const product = rules.signoffGate.product;
  assert.equal(legacy.signoffGate.product.enabled, false);
  assert.ok(product.uiExcludePaths.includes('plugin/runtime/canvas/persist/'));
  const comment = (login, type, body) => ({ author: { login, type }, body, createdAt: '2026-12-02T10:00:00Z' });
  const slack = (login) => '来自 Slack #reviews · ' + (login ? '@' + login : '未映射') + '\n\n同意放行\n\n<!-- slack-inbound C1:1.01 -->';
  const evaluate = (paths, authorLogin = 'contributor', comments = [], auth = snapshot) => {
    const policy = evaluateMaintainerApprovalPolicy({ authorLogin, authority: auth });
    const uiPathFiles = paths.filter((path) => product.uiPaths.some((prefix) => path.startsWith(prefix)) && !product.uiExcludePaths.some((prefix) => path.startsWith(prefix)));
    const triggers = [];
    if (shouldTriggerProductSignoff({ type: 'feat', touchesUi: uiPathFiles.length > 0, uiPathFiles, authorIsMaintainer: policy.authorIsMaintainer }, rules)) {
      const release = selectDiscussionIssueReleases({ issue: { title: '维护者确认 · PR #7', body: '关联 PR:#7\n\n<!-- review-pr:signoff-mode=normal -->', comments },
        pr: 7, maintainers: auth.members, authorLogin, syncBots: rules.slackSyncBots, slackEnabled: rules.signoffGate.slackRelease.enabled,
        commentEnabled: rules.signoffGate.issueCommentRelease.enabled, prCreatedAt: '2026-12-02T09:00:00Z', repoAdminSource: true });
      const state = evaluateMaintainerReview({ maintainers: auth.members, authorLogin, markerRelease: latestIssueRelease(release.slackRelease, release.issueCommentRelease) });
      triggers.push({ kind: 'product', detail: 'UI', ...state, blocking: evaluateSignoffBlocking({ enabled: true, ...state, authorIsMaintainer: policy.authorIsMaintainer }) });
    }
    return decideGate({ ok: true, approvalPolicy: policy, auto: { action: 'review' }, signoff: { triggers } });
  };
  const ui = ['modules/canvas/src/workspace/editor/Toolbar.tsx'];
  assert.equal(evaluate(ui).outcome, 'maintainer-signoff');
  assert.equal(evaluate(ui, 'NewAdmin7').stage, 'review');
  assert.equal(evaluate(ui, 'NewAdmin7').actions.length, 0);
  assert.equal(evaluate(ui, 'NewAdmin7', [], authority({ ok: false, stderr: 'HTTP 403' })).outcome, 'maintainer-signoff');
  assert.equal(evaluate(['README.md']).stage, 'review');
  assert.equal(evaluate(['modules/canvas/src/workspace/i18n/locales/zh.json', 'modules/canvas/public/changelog.json']).stage, 'review');
  for (const release of [comment('NewAdmin7', 'User', '同意放行'), comment('github-actions', 'Bot', slack('SecondAdmin'))]) {
    assert.equal(evaluate(ui, 'contributor', [release]).stage, 'review');
  }
  for (const rejected of [comment('github-actions', 'User', slack('SecondAdmin')), comment('github-actions', 'Bot', slack('PraiseZhu')),
    comment('github-actions', 'Bot', slack('')), comment('NewAdmin7', 'Bot', '同意放行'), comment('PraiseZhu', 'User', '同意放行')]) {
    assert.equal(evaluate(ui, 'contributor', [rejected]).outcome, 'maintainer-signoff');
  }
});

test('SC11:非 admin 仅改画布页面或 HTML 入口也要确认', () => {
  const product = rules.signoffGate.product;
  for (const path of ['modules/canvas/src/pages/panel/CanvasHeader.tsx', 'modules/canvas/src/pages/library.html']) {
    const uiPathFiles = [path].filter((file) => product.uiPaths.some((prefix) => file.startsWith(prefix)));
    assert.equal(shouldTriggerProductSignoff({ type: 'fix', touchesUi: uiPathFiles.length > 0, uiPathFiles, authorIsMaintainer: false }, rules), true, path);
  }
});

test('SC11:测试或类型声明单独改动不触发产品门，真实 UI 改动触发', () => {
  const tests = ['modules/canvas/src/workspace/editor/__tests__/Toolbar.test.tsx', 'modules/canvas/src/workspace/editor/toolbar.test.ts'];
  const declaration = 'modules/canvas/src/workspace/vite-env.D.TS';
  const uiPath = 'modules/canvas/src/workspace/editor/Toolbar.tsx';
  for (const type of ['fix', 'docs']) {
    for (const path of [...tests, declaration]) {
      const input = { type, uiPathFiles: [path], authorIsMaintainer: false };
      assert.equal(shouldTriggerProductSignoff({ ...input, touchesUi: false }, rules), false, path);
      assert.equal(shouldTriggerProductSignoff(input, rules), false, path);
    }
    const input = { type, uiPathFiles: [...tests, declaration, uiPath], authorIsMaintainer: false };
    assert.equal(shouldTriggerProductSignoff({ ...input, touchesUi: true }, rules), true);
    assert.equal(shouldTriggerProductSignoff(input, rules), true);
  }
  assert.equal(shouldTriggerProductSignoff({ type: 'feat', touchesUi: true, authorIsMaintainer: false }, legacy), false);
});
