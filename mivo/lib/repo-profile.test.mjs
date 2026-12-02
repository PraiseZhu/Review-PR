import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SKILL_ROOT } from './common.mjs';
import { LEGACY_REPO, loadRepoProfile } from './repo-profile.mjs';
import { buildSpecManifest, loadReviewSpec, specDigestOf } from './prompt.mjs';
import { loadHandoffMode, loadRepoHandoff, readHandoffReview, toHandoffPending } from './handoff.mjs';
import { readProductRules } from './product-rules.mjs';
import { loadDisplayLabelConfig, profileFormatSections, syncDisplayLabels, ensureDisplayLabelsExist } from '../../review-pr/scripts/lib.mjs';

const BASE = '400afd683702213d2fd1f9a872b7799a88b5fbab';
const BASE_MATRIX_DIGEST = 'f84f330a900964b4f61b094b551ee989665b264799850945b1e920cf4de7f791';
const NEW = 'xindong/cindy-mivo-plugin';
const HEAD = 'a'.repeat(40);
const SECTIONS = ['改动与效果', '验证', '风险与回滚'];
const RESERVED = ['status:awaiting-author', 'status:ci-running', 'status:ci-failed', 'status:conflict', 'status:threads-open', 'status:needs-human', 'review:merge-ready'];
const git = (args) => execFileSync('git', args, { cwd: SKILL_ROOT, encoding: 'utf8' });

function manifestOptions() {
  return { repo: LEGACY_REPO, config: readFileSync(loadRepoProfile(LEGACY_REPO).rulesFile, 'utf8'),
    files: ['src/app/a.tsx', 'shared/persist-contract.ts', 'cindyplugin/src/persist/a.ts', 'server/routes/recipes.ts'],
    readFile: (path) => `fixture:${path}`, ciCovered: ['npm run test:unit'] };
}

test('老仓 81 组合：同一份规则输入，base/head 的全部任务书和 specDigest 一致', async (t) => {
  let baseline;
  let baseSpec;
  const options = manifestOptions();
  const basePresent = spawnSync('git', ['cat-file', '-e', `${BASE}^{commit}`], { cwd: SKILL_ROOT }).status === 0;
  if (basePresent) {
    const tmp = mkdtempSync(join(tmpdir(), 'mivo-profile-baseline-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const paths = ['mivo/lib', 'mivo/config/severity.md', 'review-pr/SKILL.md', 'review-pr/config/pr-rules.json', 'review-pr/references/rule-map.md', 'review-pr/scripts/reviewer-identity.mjs', 'review-pr-auto/references/pr-worker.md'];
    const names = git(['ls-tree', '-r', '--name-only', BASE, '--', ...paths]).trim().split('\n');
    for (const file of names.filter((file) => !file.endsWith('.test.mjs') && !file.includes('/fixtures/'))) {
      mkdirSync(join(tmp, file, '..'), { recursive: true });
      writeFileSync(join(tmp, file), git(['show', `${BASE}:${file}`]));
    }
    baseline = await import(pathToFileURL(join(tmp, 'mivo/lib/prompt.mjs')));
    baseSpec = baseline.loadReviewSpec(tmp);
    assert.equal(options.config, readFileSync(join(tmp, 'review-pr/config/pr-rules.json'), 'utf8'));
  }
  const spec = loadReviewSpec(SKILL_ROOT, loadRepoProfile(LEGACY_REPO));
  const digests = [];
  const modes = ['off', 'observe', 'enforce'];
  for (const tier of ['light', 'standard', 'heavy']) for (const handoffMode of modes) {
    for (const productRulesMode of modes) for (const taskIssueMode of modes) {
      const args = { ...options, tier, handoffMode, productRulesMode, taskIssueMode };
      const after = buildSpecManifest({ ...args, spec });
      const digest = specDigestOf(after);
      if (baseline) {
        const before = baseline.buildSpecManifest({ ...args, spec: baseSpec });
        const combination = [tier, handoffMode, productRulesMode, taskIssueMode].join('/');
        assert.deepEqual(after.template, before.template, combination);
        assert.equal(digest, baseline.specDigestOf(before), combination);
      }
      digests.push(digest);
    }
  }
  assert.equal(digests.length, 81);
  assert.equal(createHash('sha256').update(digests.join('\n')).digest('hex'), BASE_MATRIX_DIGEST);
});

test('新仓格式、交接与产品规则、CI 引用来自同一仓档案', () => {
  const profile = loadRepoProfile('Xindong/Cindy-Mivo-Plugin', { rulesFile: '/legacy-rules', featuresFile: '/legacy-features' });
  const rules = JSON.parse(readFileSync(profile.rulesFile, 'utf8'));
  assert.deepEqual(rules.featureSections, SECTIONS);
  assert.deepEqual(rules.bugfixSections, SECTIONS);
  assert.deepEqual(profileFormatSections('## 改动与效果\n不涉及\n## 验证\n已测\n## 风险与回滚\n可回滚', rules.featureSections),
    { 改动与效果: true, 验证: true, 风险与回滚: true });
  assert.deepEqual(profileFormatSections('~~~\n## 改动与效果\n例子\n~~~\n## 验证\n## 风险与回滚\n<!-- 占位 -->', rules.featureSections),
    { 改动与效果: false, 验证: false, 风险与回滚: false });
  const calls = [];
  const gitFn = (args) => { calls.push(args); return { ok: true, stdout: '' }; };
  const review = readHandoffReview({ prNumber: 7, head: HEAD, gitFn, paths: profile.paths });
  readProductRules({ head: HEAD, gitFn, directory: profile.paths.productRulesDir });
  assert.equal(review.source.path, 'modules/canvas/docs/pr/7/review.md');
  assert.ok(calls.some((args) => args.includes('modules/canvas/docs/product-rules/')));
  const spec = loadReviewSpec(SKILL_ROOT, profile);
  const { template } = buildSpecManifest({ ...manifestOptions(), repo: NEW, spec, tier: 'standard', handoffMode: 'enforce', productRulesMode: 'observe' });
  assert.ok(template.full.includes('modules/canvas/docs/pr/<pr>/review.md'));
  assert.ok(template.full.includes('<workdir>/modules/canvas/docs/product-rules/'));
  assert.match(template.full, /CI 已覆盖.*\.github\/workflows\/checks\.yml/);
  assert.doesNotMatch(template.full, /\.github\/workflows\/ci\.yml/);
});

test('新仓已拥有的标签不建、不改、不贴、不摘，其他标签照常写', (t) => {
  const profile = loadRepoProfile(NEW);
  assert.deepEqual(profile.externalLabels, RESERVED);
  const rules = { ...JSON.parse(readFileSync(profile.rulesFile, 'utf8')), externalLabels: profile.externalLabels };
  const config = loadDisplayLabelConfig(rules);
  const ghFn = (args) => {
    for (const name of RESERVED) assert.ok(!decodeURIComponent(args.join(' ')).includes(name), `不能写 ${name}`);
    return { ok: true, stdout: '[]' };
  };
  const [owner, repo] = NEW.split('/');
  const tmp = mkdtempSync(join(tmpdir(), 'mivo-profile-label-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const ensured = ensureDisplayLabelsExist({ owner, repo, registry: config.registry, ghFn, force: true,
    cacheFile: join(tmp, 'cache.json') });
  assert.ok(ensured.created.includes('touches:core'));
  const base = { owner, repo, pr: 7, managed: config.managed, ghFn };
  assert.deepEqual(syncDisplayLabels({ ...base, desired: ['status:ci-failed', 'touches:core'], current: ['status:ci-running', 'status:blocked-by-pr'] }),
    { changed: true, added: ['touches:core'], removed: ['status:blocked-by-pr'], kept: [], errors: [] });
});

test('新仓交接只有 canvas/joint 阻断；注释、引用、示例和多重声明不能降级', () => {
  const profile = loadRepoProfile(NEW);
  const featureMode = loadHandoffMode(profile.featuresFile).mode;
  const responses = [{ workflow_runs: [{ id: 1, path: '.github/workflows/pr-handoff.yml', event: 'pull_request_target',
    head_sha: HEAD, status: 'completed', check_suite_id: 42 }] }, { check_runs: [{ id: 5, name: 'pr-handoff-gate', head_sha: HEAD,
    app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure', check_suite: { id: 42 } }] },
  [{ annotation_level: 'notice', message: '[MODE] enforce' }, { annotation_level: 'failure', message: '[HANDOFF_MISSING] 缺 qa.md' }]];
  for (const [body, expected] of [['变更范围：canvas', true], ['变更范围：joint', true], ['变更范围：mivo', false], ['变更范围: docs', false],
    ['<!-- 变更范围：docs -->', true], ['> 变更范围：mivo', true], ['~~~\n变更范围：docs\n~~~', true], ['变更范围：docs\n变更范围：canvas', true]]) {
    const pending = [...responses];
    const handoff = loadRepoHandoff({ profile, featureMode, body, head: HEAD, ghFn: () => ({ ok: true, stdout: JSON.stringify(pending.shift()) }) });
    assert.deepEqual(toHandoffPending(handoff), expected ? ['[HANDOFF_MISSING] 缺 qa.md'] : [], body);
    assert.equal(pending.length, 0);
  }
  const unverified = loadRepoHandoff({ profile, featureMode, body: '变更范围：canvas', head: HEAD, ghFn: () => ({ ok: false, stderr: '404' }) });
  assert.match(toHandoffPending(unverified)[0], /HANDOFF_UNVERIFIED/);
});

test('未知仓在 Mini 和服务器入口非零退出，且没有启动审查或写状态', (t) => {
  const targetRepo = 'unknown/not-configured';
  const tmp = mkdtempSync(join(tmpdir(), 'mivo-profile-unknown-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const configFile = join(tmp, 'config.json');
  const logDir = join(tmp, 'logs');
  const stateDir = join(tmp, 'state');
  const work = join(tmp, 'work');
  writeFileSync(configFile, JSON.stringify({ mode: 'dry-run', repoRoot: tmp, stateDir, logDir, targetRepo, workflowRepo: LEGACY_REPO, workflowRef: 'main' }));
  const cases = [['mivo/prereview/round.mjs', ['--config', configFile]], ['mivo/server/review.mjs', ['prepare']]];
  for (const [script, args] of cases) {
    const result = spawnSync(process.execPath, [join(SKILL_ROOT, script), ...args], { encoding: 'utf8', env: { ...process.env,
      MIVO_REVIEW_WORK: work, INPUT_TARGET_REPO: targetRepo, GH_TOKEN: '', CHECKS_TOKEN: '', REVIEW_PR_STATE_DIR: join(tmp, 'shared-state') } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /无法加载目标仓 unknown\/not-configured 的审查档案/);
  }
  assert.ok(![logDir, stateDir, work].some(existsSync));
});
