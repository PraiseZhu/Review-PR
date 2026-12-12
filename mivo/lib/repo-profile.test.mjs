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
import { countDiffLines, loadDisplayLabelConfig, profileFormatSections, syncDisplayLabels, ensureDisplayLabelsExist } from '../../review-pr/scripts/lib.mjs';

const BASE = '400afd683702213d2fd1f9a872b7799a88b5fbab';
const BASE_MATRIX_DIGEST = '4c3322a5743eb222f1ea2a9148ab51247091a1f9970953eda9c872995f3e35d9';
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

const normalizeChangedRules = (value) => String(value)
  .replace(/\*\*严重度\*\*[\s\S]*?(?=\n## 写明的产品意图不算缺陷)/, '**严重度**:<severity-source>')
  .replace('  - `evidence`:1–8 项 `{path, line}`,写 PR head 上真实存在的仓内相对路径和行号;证据不全服务器照常阻断,并进入待核实状态,不能当成 P3 或 pass。', '  - `evidence`:1–8 项 `{path, line}`,写 PR head 上真实存在的仓内相对路径和行号;证据不全服务器照常阻断,但会记入警告。')
  .replace('  - `evidence`:1–8 项 `{path, line}`,写 PR head 上真实存在的仓内相对路径和行号;证据不全服务器照常阻断并记录 warning。独立核对员无法补齐证据时才返回 `insufficient-evidence`,进入待核实且不能当成 P3 或 pass。', '  - `evidence`:1–8 项 `{path, line}`,写 PR head 上真实存在的仓内相对路径和行号;证据不全服务器照常阻断,但会记入警告。')
  .replace('  - `made-reachable` 是本 PR 的阻断问题,核对员不得把它改判为 `pre-existing` 或 `out-of-scope`。\n', '')
  .replace('  - `deferredTo` 只能是上面「转 issue 跟进的问题」里核验通过的 issue 号,且只用于 P1/P2;其他情况一律 null。不要用作者 resolve、工具多数票、finding 数量、缺测试或 verifier 没有反驳来证明 finding 为真。\n  - 核对员返回的规范化状态只有 `confirmed`、`rejected`、`pre-existing`、`out-of-scope`、`insufficient-evidence`;后两类必须有证据和依据,`insufficient-evidence` 继续阻断并在报告中写待核实,绝不能当成 P3 或 pass。', '  - `deferredTo` 只能是上面「转 issue 跟进的问题」里核验通过的 issue 号,且只用于 P1/P2;其他情况一律 null。')
  .replace(/\n可判定案例\(正例 \/ 反例\):[\s\S]*?(?=\nP2 必修的三类)/, '');
const normalizeTemplate = (value) => Array.isArray(value) ? value.map(normalizeTemplate)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeTemplate(item)]))
    : typeof value === 'string' ? normalizeChangedRules(value) : value;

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
        assert.deepEqual(normalizeTemplate(after.template), normalizeTemplate(before.template), combination);
        assert.notEqual(digest, baseline.specDigestOf(before), combination);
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
  // 新仓 CI（collaboration-policy.mjs 的 declaredScope）认围栏、引用和缩进里的正文；空围栏仍算没填。
  assert.deepEqual(profileFormatSections('## 改动与效果\n    缩进说明\n## 验证\n```bash\nmise run verify:canvas\n```\n## 风险与回滚\n> revert 本 PR 即可', rules.featureSections),
    { 改动与效果: true, 验证: true, 风险与回滚: true });
  assert.deepEqual(profileFormatSections('## 改动与效果\n已改\n## 验证\n```\n```\n## 风险与回滚\n不涉及', rules.featureSections),
    { 改动与效果: true, 验证: false, 风险与回滚: true });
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

test('新仓交接配置为 observe 不阻断；enforce 模式下只有 canvas/joint 阻断且注释、引用、示例和多重声明不能降级', () => {
  const profile = loadRepoProfile(NEW);
  assert.equal(loadHandoffMode(profile.featuresFile).mode, 'observe', '#275 新仓交接改为只提醒');
  const responses = [{ workflow_runs: [{ id: 1, path: '.github/workflows/pr-handoff.yml', event: 'pull_request_target',
    head_sha: HEAD, status: 'completed', check_suite_id: 42 }] }, { check_runs: [{ id: 5, name: 'pr-handoff-gate', head_sha: HEAD,
    app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure', check_suite: { id: 42 } }] },
  [{ annotation_level: 'notice', message: '[MODE] enforce' }, { annotation_level: 'failure', message: '[HANDOFF_MISSING] 缺 qa.md' }]];
  const observeResponses = [...responses];
  const observeHandoff = loadRepoHandoff({ profile, featureMode: loadHandoffMode(profile.featuresFile).mode, body: '变更范围：canvas', head: HEAD,
    ghFn: () => ({ ok: true, stdout: JSON.stringify(observeResponses.shift()) }) });
  assert.deepEqual(toHandoffPending(observeHandoff), [], 'observe 模式下 canvas 也不阻断');
  const featureMode = 'enforce';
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

test('改动行数只排除目标仓档案里本 PR 的交接文件', () => {
  const profile = loadRepoProfile(NEW);
  const files = [{ path: 'modules/canvas/src/workspace/editor/a.ts', additions: 10, deletions: 5 },
    { path: 'modules/canvas/docs/pr/7/review.md', additions: 500 }];
  assert.equal(countDiffLines(files, 7, profile.paths.handoffDir), 15);
  assert.equal(countDiffLines([...files, { path: 'modules/canvas/docs/pr/70/qa.md', additions: 22 }], 7, profile.paths.handoffDir), 37);
  assert.equal(countDiffLines(files, 7), 515);
  assert.equal(countDiffLines([{ path: 'docs/pr/7/qa.md', additions: 500 }, files[0]], 7, loadRepoProfile(LEGACY_REPO).paths.handoffDir), 15);
});

test('只读换仓 --plan 读取档案，不建 review 状态目录', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'mivo-profile-plan-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const manifest = join(tmp, 'manifest.json');
  const state = join(tmp, 'state');
  writeFileSync(manifest, JSON.stringify({ version: 1, oldRepo: LEGACY_REPO, newRepo: NEW, kind: 'fresh' }));
  const out = spawnSync(process.execPath, [join(SKILL_ROOT, 'mivo/deploy/cutover.mjs'), '--manifest', manifest, '--plan'], {
    encoding: 'utf8', env: { ...process.env, REVIEW_PR_STATE_DIR: state },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /cindy-mivo-plugin/);
  assert.equal(existsSync(state), false);
});

test('未知仓在 Mini 和服务器入口非零退出；服务器不建共享状态目录', (t) => {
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
      MIVO_REVIEW_WORK: work, INPUT_TARGET_REPO: targetRepo, GH_TOKEN: '', CHECKS_TOKEN: '', REVIEW_PR_STATE_DIR: join(tmp, script.split('/')[1]) } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /无法加载目标仓 unknown\/not-configured 的审查档案/);
  }
  assert.ok(![logDir, stateDir, work, join(tmp, 'server')].some(existsSync));
});
