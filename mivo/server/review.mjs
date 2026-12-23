#!/usr/bin/env node
// review.mjs — 服务器后置审查(GitHub Actions 的 review-pr.yml 调用)。分四个阶段,每个阶段一个 step,
// 各 step 只拿自己需要的凭据:
//   prepare  有 GitHub 令牌:检出 PR、拿审查锁与维护者权限、进场复核(context.mjs)、算审查范围、写 check(审查中)
//   deps     无任何凭据:按 lockfile 预装依赖(不跑 install 脚本);heavy 档跑 security-scan
//   codex    只有模型网关凭据:Codex CLI 审查,产出报告与问题清单
//   publish  有 GitHub 令牌:用 Cindy 脚本发 Request Changes / guarded Approve,写 check 结论,输出结果
// 输入全部来自环境变量 INPUT_*(workflow_dispatch 的 inputs),工作目录 MIVO_REVIEW_WORK。
import { existsSync, readFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_ROOT, SCRIPTS, SHA_RE, REPO_RE, MODES, run, runScript, readJson, writeJson, writeText, requireMatch, nowIso } from '../lib/common.mjs';
import { decideGate, PENDING_GATE_TEXT, toAuthorSelfApproval, toMergeReadyGateBlockers, toCodeScanWatch } from '../lib/gates.mjs';
import { splitDiffByFile, filePatchHashes, filePatchHashesV2, computeReviewScope, previousFromResult, loadSpecChangePolicy, loadClosingPolicy, toDeltaLinesByFile, nextSinceFull, reuseFindings, withHandoffScope, unchangedReviewedFiles, discussionDigestOf, rebuttalRowsOf } from '../lib/scope.mjs';
import { ANSWER_SCHEMA, validateAnswer, finalizeReport, reusedReport, adjudicatedReuseReport, scrubSecrets, pendingFinalFullReport, computeHandoffStats, loadLateFindingsMode, splitBeyondTask, splitLateFindings } from '../lib/report.mjs';
import { collectMarkerHistory, toPreviousRound, roundIndexOf, applyConvergence, renderConvergenceSection, splitAdjudicated } from '../lib/convergence.mjs';
import { loadReviewSpec, buildReviewPrompt, buildSpecManifest, specDigestOf, ruleFilesFor, readRuleSources, SEVERITY_VERSION } from '../lib/prompt.mjs';
import { loadFocusConfig } from '../lib/focus.mjs';
import { loadProductRulesMode, readProductRules, resolveLanding, toProductRulesState } from '../lib/product-rules.mjs';
import { loadTaskIssueMode, collectTaskIssue, TASK_ISSUE_FILE, toTaskBoundary } from '../lib/task-issue.mjs';
import { loadHandoffMode, loadRepoHandoff, toHandoffPending, readHandoffReview, toHandoffSnapshot, checkPreviousHandoffCoverage, parseLsTree, handoffDirFor } from '../lib/handoff.mjs';
import { LEGACY_PROFILE, loadRepoProfile, ownsLabel } from '../lib/repo-profile.mjs';
import { parseDeferrals, verifyDeferrals, toIssueRead, toDeferredSummary, keyedDeferrals } from '../lib/deferrals.mjs';
import { collectRulings, collectRebuttals, collectAdjudications, confirmAdjudications } from '../lib/rulings.mjs';
import { buildThreadResolutionPlan } from '../lib/thread-resolution.mjs';
import { TIER_DEFAULTS, DEFAULT_JOB_TIMEOUT_MIN, MIN_FALLBACK_MS, SETTLE_MS, FALLBACK_RESERVE_MS, tierConfig, roleModel, roleWarnings, nextAttempt, isDegraded, codexBudgetMs, pickJobStart } from '../lib/models.mjs';
import { checkTarget, toMirrorDispatchArgs } from '../lib/checks.mjs';
import { toDefaultBranchRequest, parseDefaultBranch } from '../lib/default-branch.mjs'; // [MIVO-PATCH reviewer-app]
import { readHealth, toHealthReason } from '../lib/health.mjs';
import { loadFeatures, runVerification, buildVerifyPrompt, applyVerification, restoreVerifierBuckets, agentInstructionFiles, toUnavailableModels, VERIFY_SCHEMA } from '../lib/verify.mjs';
import { checkEvidence, toLocationFiles } from '../lib/finding.mjs';
import { runCodex, readCodexVersion, removeRunArtifacts } from './codex.mjs';
import { toKeyRing, toKeySwitch, switchToBackup, noteKeyResult, activeCredentials, keyTexts, toCredentialSummary, toRateLimitRetry } from './keys.mjs';
import { recordSelfWrite, readSelfWrites } from '../../review-pr/scripts/self-write-receipts.mjs';
import { summarizeRouteLog } from '../../review-pr/scripts/gh-read-route.mjs';
import { checkNameFor, loadGateBases } from '../../review-pr/scripts/gate-bases.mjs'; // [MIVO-PATCH gate-bases]

const WORK = process.env.MIVO_REVIEW_WORK || '';
const STATE_FILE = join(WORK, 'state.json');
const OUT = join(WORK, 'out');
// [MIVO-PATCH app-read-route] 读请求分流日志:只有命令前两个词、原因、结果,随结果包一起上传,部署后据此核对分流是否生效。
const ROUTE_LOG = join(OUT, 'gh-routes.jsonl');
const REPO_DIR = join(WORK, 'repo');
const INPUT_DIR = join(WORK, 'input');
// [MIVO-PATCH gate-bases] 检查名按目标分支取:门禁分支(gateBases)写 review-pr (integration),其余写 review-pr。
let profile;
let gateBasesCache = null;
const gateBases = () => (gateBasesCache ??= loadGateBases(profile.rulesFile));
const MERGE_READY_LABEL = 'review:merge-ready';
// 同一次运行里增量判干净后再接收口全量,要求的最低剩余模型预算:主审 45 分钟(56 次 full workflow 的 p90,含 workflow 开销,按保守窗口用)
// + 备用预留 20 分钟 + 两段收尾余量。低于这个数不启动收口,结果标「收口待补」,Mini 下一次对同一 head 直接派全量。
const FINAL_FULL_MAIN_MS = 45 * 60_000;
export const FINAL_FULL_MIN_MS = FINAL_FULL_MAIN_MS + FALLBACK_RESERVE_MS + 2 * SETTLE_MS;

function inputs() {
  const env = process.env;
  const mode = String(env.INPUT_MODE ?? '').trim();
  if (!MODES.includes(mode)) throw new Error(`输入 mode 不合法:${mode}`);
  const action = String(env.INPUT_ACTION || 'review').trim();
  if (!['review', 'protected-approve'].includes(action)) throw new Error(`输入 action 不合法:${action}`);
  const tier = String(env.INPUT_TIER || 'standard').trim();
  if (!TIER_DEFAULTS[tier]) throw new Error(`输入 tier 不合法:${tier}`);
  return {
    targetRepo: requireMatch('target_repo', env.INPUT_TARGET_REPO, REPO_RE),
    workflowRepo: requireMatch('workflow_repo', env.GITHUB_REPOSITORY, REPO_RE),
    pr: Number(requireMatch('pr', env.INPUT_PR, /^[1-9]\d{0,6}$/)),
    head: requireMatch('head_sha', env.INPUT_HEAD_SHA, SHA_RE),
    base: requireMatch('base_sha', env.INPUT_BASE_SHA, SHA_RE),
    tier,
    prevRunId: env.INPUT_PREV_RUN_ID ? requireMatch('prev_run_id', env.INPUT_PREV_RUN_ID, /^\d{1,15}$/) : '',
    roundId: requireMatch('round_id', env.INPUT_ROUND_ID, /^[A-Za-z0-9-]{8,80}$/),
    attempt: Number(env.INPUT_ATTEMPT || 1),
    mode,
    action,
    skillSha: requireMatch('skill_sha', env.MIVO_REVIEW_SKILL_SHA, SHA_RE),
    runId: env.GITHUB_RUN_ID || '',
    runUrl: env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '',
  };
}

// Cindy 脚本只认 cwd 的 git remote 与这些变量;令牌只经 GH_TOKEN 给 gh,不写进任何文件。
function scriptEnv(extra = {}) {
  const env = { ...process.env, REVIEW_PR_REPO_ROOT: REPO_DIR, REVIEW_PR_STATE_DIR: join(WORK, 'review-state'),
    REVIEW_PR_SELF_WRITE_DIR: join(WORK, 'self-writes'), REVIEW_PR_GH_ROUTE_LOG: ROUTE_LOG, ...extra };
  env.REVIEW_PR_TARGET_REPO = profile.repo;
  env.REVIEW_PR_RULES_FILE = profile.rulesFile;
  return env;
}

const gitAuth = ['-c', 'credential.helper=', '-c', 'credential.helper=!f() { echo username=x-access-token; echo "password=${GH_TOKEN}"; }; f'];
const git = (args, options = {}) => run('git', [...gitAuth, ...args], { cwd: REPO_DIR, ...options });
const gh = (args, options = {}) => run('gh', args, { cwd: REPO_DIR, ...options });

function loadState() { return readJson(STATE_FILE); }
function saveState(state) { writeJson(STATE_FILE, state); }

// ── prepare ────────────────────────────────────────────────────────────────
async function prepare() {
  const input = inputs();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(INPUT_DIR, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  const state = { version: 1, input, startedAt: nowIso(), phase: 'prepare', warnings: [], errors: [] };
  saveState(state);
  // 与老审查机 gate 的第一次检查相同:营业窗口 + healthy.marker,不过就不开审(不碰 PR、不写 check)。
  if (!checkHealth(state, 'prepare')) return state;
  // codex 阶段按作业的真实开始时间算模型预算(codex 步骤没有 GitHub 令牌,这里先读好)。
  state.jobStart = readJobStart(input);
  saveState(state);
  try {
    // 1. 检出 PR head(detached),只取需要的对象。
    // [MIVO-PATCH reviewer-app] 默认分支走 GraphQL defaultBranchRef(App 令牌可读);不读 repos/<o>/<r> 根 REST。
    const branchRequest = toDefaultBranchRequest(input.targetRepo);
    const defaultBranch = parseDefaultBranch(gh(branchRequest.args, { cwd: WORK, input: branchRequest.input }).stdout, input.targetRepo);
    run('git', ['init', '-q', REPO_DIR]);
    git(['remote', 'add', 'origin', `https://github.com/${input.targetRepo}.git`]);
    git(['fetch', '-q', '--filter=blob:none', '--no-tags', 'origin',
      `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`, `+refs/pull/${input.pr}/head:refs/remotes/pr/head`], { timeoutMs: 600_000 });
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`]);
    const fetchedHead = git(['rev-parse', 'refs/remotes/pr/head']).stdout.trim();
    if (fetchedHead !== input.head) return finishEarly(state, 'state-changed', `PR head 已变化(${input.head.slice(0, 12)} → ${fetchedHead.slice(0, 12)}),下一轮重新采集`);
    git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', input.head], { timeoutMs: 600_000 });
    // 审查步骤没有网络,partial clone 缺的 base 侧 blob 届时取不到:这里先把 base...head 涉及的对象取齐,
    // 审查时 `git diff <base>...HEAD` 才能离线运行。失败只记警告,审查仍以完整 diff 为准。
    const warmed = git(['fetch', '-q', '--filter=blob:none', '--no-tags', 'origin', input.base], { allowFail: true, timeoutMs: 600_000 }).ok &&
      git(['diff', '--numstat', `${input.base}...${input.head}`], { allowFail: true, timeoutMs: 600_000 }).ok;
    if (!warmed) state.warnings.push(`base ${input.base.slice(0, 12)} 的对象没取齐,审查时本地 git diff 可能不可用`);

    // 2. 审查锁与维护者权限(锁只在本 job 的临时目录,与 Mini 的锁互不相干)。
    const prep = runScript('prepare.mjs', ['--skip-skill-pull'], { cwd: REPO_DIR, env: scriptEnv() });
    if (!prep.ok || !prep.lock?.acquired || !prep.maintainerAuthority?.verified) {
      return finishEarly(state, 'error', `prepare 未取得锁或维护者权限:${prep.error || JSON.stringify(prep.lock ?? {})}`, true);
    }
    state.lockToken = prep.lock.token;
    state.authorityDigest = prep.maintainerAuthority.digest;
    saveState(state);

    // 3. 进场复核:重跑 context(几秒,不调模型),确认版本没变、前置门全部通过。
    const contextFile = join(INPUT_DIR, 'context.json');
    const diffFile = join(INPUT_DIR, 'pr.diff');
    const ctx = runScript('context.mjs', [String(input.pr), '--lock-token', state.lockToken, '--diff-output', diffFile],
      { cwd: REPO_DIR, env: scriptEnv(), timeoutMs: 300_000 });
    if (!ctx.ok) return finishEarly(state, 'error', `context 读取失败:${ctx.error}`, true);
    if (ctx.signoff?.authority?.permissionReadError) state.warnings.push(ctx.signoff.authority.permissionReadError);
    writeJson(contextFile, ctx);
    state.context = { file: contextFile, diffFile, evidence: ctx.evidence, author: ctx.meta.author, viewer: ctx.approvalPolicy?.viewer,
      viewerIsAuthor: ctx.approvalPolicy?.viewerIsAuthor === true, url: ctx.meta.url, baseRefName: ctx.meta.baseRefName,
      title: ctx.meta.title, protectedFiles: Boolean(ctx.protectedPath?.files?.length) || [ctx.auto?.action, ctx.auto?.fallback?.action].includes('skip-protected-path') };
    if (ctx.meta.state !== 'OPEN' || ctx.meta.isDraft) return finishEarly(state, 'state-changed', 'PR 已关闭或转为 draft');
    if (ctx.meta.headRefOid !== input.head || ctx.meta.baseRefOid !== input.base) {
      return finishEarly(state, 'state-changed', `PR 的 head/base 已变化(base ${input.base.slice(0, 12)} → ${String(ctx.meta.baseRefOid).slice(0, 12)}),下一轮重新采集`);
    }

    if (input.action === 'protected-approve') return prepareProtectedApprove(state, ctx);

    // 作者交接(lib/handoff.mjs):prepare 有 GitHub 令牌,在这里读;codex 阶段只用 state.handoff。开关 off 时不读。
    const handoffMode = loadHandoffMode(profile.featuresFile);
    if (handoffMode.warning) state.warnings.push(handoffMode.warning);
    ctx.mivoHandoff = loadRepoHandoff({ profile, featureMode: handoffMode.mode, body: ctx.meta?.body,
      head: input.head, ghFn: (args) => gh(args, { allowFail: true }) });
    if (ctx.mivoHandoff.facts?.readError) state.warnings.push(`交接事实读不到:${ctx.mivoHandoff.facts.readError}`);
    // review.md 结构化解析:从 PR head 的 git 对象读,不执行 PR 里的任何脚本;读不到/格式不对只记 warning。
    if (handoffMode.mode !== 'off') {
      // diffFiles:本 PR 改动的文件,作者写短文件名时先在这里找唯一匹配(lib/handoff.mjs parseReviewHandoff)。
      ctx.mivoHandoff.review = readHandoffReview({ prNumber: input.pr, head: input.head, paths: profile.paths, gitFn: (args) => git(args, { allowFail: true, timeoutMs: 120_000 }),
        diffFiles: Object.keys(splitDiffByFile(readFileSync(diffFile, 'utf8'))) });
      for (const w of ctx.mivoHandoff.review.warnings.slice(0, 20)) state.warnings.push(`交接 review.md:${w.message}`);
    }
    state.handoff = ctx.mivoHandoff;
    // 规则改版时是否强制全量(维护者开关,默认 false):读不到或不合法按 false 处理并写进结果包 warnings。
    const specChange = loadSpecChangePolicy(() => readFileSync(profile.featuresFile, 'utf8'));
    if (specChange.warning) state.warnings.push(specChange.warning);
    state.specChange = { forceFull: specChange.forceFull };
    // 收口策略(lib/scope.mjs loadClosingPolicy,#262):chain=小改动只审改动处、定期全量;缺省、读不到或不合法按 final-full(放行前一律收口全量)并告警。
    const closing = loadClosingPolicy(() => readFileSync(profile.featuresFile, 'utf8'));
    if (closing.warning) state.warnings.push(closing.warning);
    state.closing = { mode: closing.mode };
    // 审查重点(lib/prompt.mjs toFocusLines):CI 已覆盖的全量命令清单;读不到或不合法按空清单处理并告警。
    const focus = loadFocusConfig(profile.featuresFile);
    if (focus.warning) state.warnings.push(focus.warning);
    state.focus = { ciCovered: focus.ciCovered };
    // 产品规则开关(lib/product-rules.mjs):读不到或不合法按 off 处理并告警;规则本身在下面拿到 diff 文件后再读。
    const productRulesMode = loadProductRulesMode(profile.featuresFile, readFileSync, ctx.meta?.author);
    if (productRulesMode.warning) state.warnings.push(productRulesMode.warning);
    // 后来发现分桶开关(lib/report.mjs splitLateFindings):读不到或不合法按 off 处理并告警;未改动文件清单在下面算完范围后再定。
    const lateMode = loadLateFindingsMode(profile.featuresFile);
    if (lateMode.warning) state.warnings.push(lateMode.warning);
    // 任务 issue 开关(lib/task-issue.mjs):读不到或不合法按 off 处理并告警;issue 本身在下面拿到 diff 文件后再读。
    const taskIssueMode = loadTaskIssueMode(profile.featuresFile);
    if (taskIssueMode.warning) state.warnings.push(taskIssueMode.warning);
    const gate = decideGate(ctx);
    if (gate.stage !== 'review') {
      return finishEarly(state, gate.outcome ?? 'state-changed', `进场复核未通过:${gate.reason}`, gate.outcome === 'error');
    }
    // 只缺界面证据或只剩机器人 thread:照审,但没有 P0/P1/P2 也不放行(publishAdvisory)。
    state.pendingGates = gate.pendingGates ?? [];
    const tier = ctx.review?.tier ?? input.tier;
    if (tier !== input.tier) state.warnings.push(`档位与前置给出的不同(${input.tier} → ${tier}),按进场复核结果审查`);
    state.tier = tier;

    // 3b. 转 issue 跟进的审查问题:解析 PR 说明里登记的 issue 并逐个核验;读失败只记未采用,不让整轮失败。
    state.deferrals = collectDeferrals(input, ctx, state);
    writeJson(join(INPUT_DIR, 'deferrals.json'), state.deferrals);
    // 3c. 维护者裁定不改(见 lib/rulings.mjs):只认维护者在审查机 thread 里的裁定回复。
    state.rulings = collectRulings({ threads: ctx.history?.reviewThreads ?? [], reviewer: ctx.approvalPolicy?.viewer, reviewerIdentity: ctx.reviewerIdentity, maintainers: ctx.signoff?.maintainers ?? [] });
    for (const r of state.rulings.rejected) state.warnings.push(`裁定不改没有采用(${r.path ?? r.threadId}):${r.reason}`);
    // 3d. 作者申辩:作者一方在审查机 thread 里说明不成立的依据,任务书要求逐条核对(见 lib/rulings.mjs)。
    state.rebuttals = collectRebuttals({ threads: ctx.history?.reviewThreads ?? [], reviewer: ctx.approvalPolicy?.viewer, reviewerIdentity: ctx.reviewerIdentity, author: ctx.meta?.author });
    // 3e. 盯梢裁决(见 lib/rulings.mjs):先核对记录本身,再用 git 核对裁决之后相关文件有没有改过;核验通过的 P1/P2 不再阻断。
    const adjudications = collectAdjudications({ threads: ctx.history?.reviewThreads ?? [], reviewer: ctx.approvalPolicy?.viewer, reviewerIdentity: ctx.reviewerIdentity, standardVersion: SEVERITY_VERSION });
    const confirmed = confirmAdjudications({ verified: adjudications.verified, head: input.head,
      codeState: (rulingHead, path) => adjudicationCodeState(rulingHead, path, input.head) });
    state.adjudications = { verified: confirmed.verified, rejected: [...adjudications.rejected, ...confirmed.rejected] };
    for (const r of state.adjudications.rejected) state.warnings.push(`盯梢裁决没有采信(${r.path ?? r.threadId}):${r.reason}`);

    // 4. 审查范围(增量复审,方案第 8 节)。上一轮结果来自上一次 run 的 artifact。
    const diffText = readFileSync(diffFile, 'utf8');
    const diffFiles = splitDiffByFile(diffText);
    const previous = input.prevRunId ? downloadPrevious(input, state) : null;
    // 4a. 产品规则:从 PR head 的 git 对象读 docs/product-rules/,落地 issue 的状态只在这里(有令牌)查;codex 阶段只用 state.productRules。
    if (productRulesMode.mode !== 'off') {
      const read = readProductRules({ head: input.head, directory: profile.paths.productRulesDir, gitFn: (args) => git(args, { allowFail: true, timeoutMs: 120_000 }) });
      const landing = read.status === 'parsed' ? resolveLanding({ rules: read.rules, ghFn: (args) => gh(args, { allowFail: true, timeoutMs: 60_000 }) }) : null;
      state.productRules = toProductRulesState({ mode: productRulesMode.mode, read, landing, files: Object.keys(diffFiles), directory: profile.paths.productRulesDir });
      for (const w of state.productRules.warnings.slice(0, 20)) state.warnings.push(`产品规则:${w.message}`);
      writeJson(join(INPUT_DIR, 'product-rules.json'), state.productRules);
    }
    // 4b. 任务 issue(#133):只读、只记,不进任务书和结论;GitHub 读取只在这里(有令牌),codex 阶段只有 task-issue.json。
    if (taskIssueMode.mode !== 'off') {
      const { material, summary } = collectTaskIssue({ repo: input.targetRepo, pr: input.pr, prBody: ctx.meta?.body, prTitle: ctx.meta?.title ?? '', prComments: ctx.history?.comments ?? [], prCreatedAt: ctx.meta?.createdAt,
        baseRefName: ctx.meta?.baseRefName, headRefName: ctx.meta?.headRefName, files: Object.keys(diffFiles), maintainers: ctx.signoff?.maintainers ?? [],
        automation: taskIssueMode.automation, alwaysInScope: taskIssueMode.alwaysInScope, stageHeadPrefixes: taskIssueMode.stageHeadPrefixes, autoAuthor: taskIssueMode.autoIssue.author, autoIssueMode: taskIssueMode.autoIssue.mode, mode: taskIssueMode.mode, ghFn: gh });
      for (const w of [...material.warnings, ...material.gaps].slice(0, 10)) state.warnings.push(`任务 issue:${w}`);
      const file = join(INPUT_DIR, TASK_ISSUE_FILE);
      writeJson(file, material);
      state.taskIssue = { mode: taskIssueMode.mode, file, summary };
    }
    // 任务书版本:规则文件按 base 读(PR 改规则文件本身是被审对象,不能用它放宽审查),base 取不到回退 head 并告警(lib/prompt.mjs)。
    const spec = loadReviewSpec(SKILL_ROOT, profile);
    const rules = readRuleSources({ paths: ruleFilesFor({ spec, files: Object.keys(diffFiles) }), base: input.base, head: input.head,
      git: (args) => git(args, { allowFail: true, timeoutMs: 120_000 }) });
    if (rules.warning) state.warnings.push(rules.warning);
    state.rulesSource = rules.source;
    state.rulesBaseDir = null;
    if (rules.source === 'base') {
      const dir = join(INPUT_DIR, 'rules-base');
      for (const [path, text] of Object.entries(rules.files)) if (typeof text === 'string') writeText(join(dir, path), text);
      state.rulesBaseDir = dir;
    }
    const specDigest = specDigestOf(buildSpecManifest({ spec, repo: input.targetRepo, tier, files: Object.keys(diffFiles), handoffMode: state.handoff?.featureMode ?? 'off',
      ciCovered: state.focus?.ciCovered ?? [], productRulesMode: state.productRules?.featureMode ?? 'off', taskIssueMode: state.taskIssue?.mode ?? 'off',
      readFile: (path) => rules.files[path] ?? null,
      config: readFileSync(profile.rulesFile, 'utf8') }));
    const current = {
      head: input.head, baseRefName: ctx.meta.baseRefName, diffHash: ctx.evidence?.diffHash,
      filePatchHashes: filePatchHashes(diffFiles), filePatchHashesV2: filePatchHashesV2(diffFiles),
      fileChangedLines: Object.fromEntries(Object.entries(diffFiles).map(([p, f]) => [p, f.changedLines])),
      totalDiffLines: ctx.totalDiffLines, tier, triggerKinds: (ctx.signoff?.triggers ?? []).map((t) => t.kind).sort(),
      skillSha: input.skillSha, specDigest, now: Date.now(), pendingGates: [...state.pendingGates],
    };
    // 交接:本轮解析结果;上一轮的 coverage 证据在当前 head 上是否还站得住(决定能不能沿用,见 lib/scope.mjs buildHandoffPlan)。
    if (state.handoff?.review?.status === 'parsed') {
      current.handoffReview = state.handoff.review;
      current.handoffEvidenceCheck = previous
        ? checkPreviousHandoffCoverage({ coverage: previous.handoffCoverage, meta: previous.handoffCoverageMeta, headReader: handoffHeadReaderFor(input.head) }) : {};
    }
    // 规则改版沿用转 issue 的问题前,要本轮仍核验通过(collectDeferrals 已在上面跑过,这里不再请求网络)。
    current.verifiedDeferralIssues = (state.deferrals?.verified ?? []).map((d) => d.issue);
    // 同一版本的阻断问题都已被采信裁决或按 key 转 issue 覆盖时不再跑模型(lib/scope.mjs settledByAdjudication)。
    current.settledKeys = [...(state.adjudications?.verified ?? []).map((a) => a.key), ...keyedDeferrals(state.deferrals?.verified ?? []).map((d) => d.key)];
    // 讨论输入摘要(#231):同一版本代码没变时,只有它变了(新的申辩、裁定、盯梢裁决、转 issue)才值得再跑模型。
    // 申辩取 thread 原文指纹,不用任务书里截到 600 字、最多 20 条的 state.rebuttals(长回复末尾补证据也要算新输入)。
    current.discussionDigest = discussionDigestOf({
      rebuttals: rebuttalRowsOf({ threads: ctx.history?.reviewThreads ?? [], reviewer: ctx.approvalPolicy?.viewer, reviewerIdentity: ctx.reviewerIdentity, author: ctx.meta?.author }),
      rulings: state.rulings?.verified ?? [], adjudications: state.adjudications?.verified ?? [], deferrals: state.deferrals?.verified ?? [] });
    let headIsDescendant = null;
    if (previous?.head && previous.head !== input.head) {
      run('git', [...gitAuth, 'fetch', '-q', '--filter=blob:none', '--no-tags', 'origin', previous.head], { cwd: REPO_DIR, allowFail: true });
      headIsDescendant = run('git', ['merge-base', '--is-ancestor', previous.head, input.head], { cwd: REPO_DIR, allowFail: true }).status === 0;
      if (headIsDescendant) {
        git(['diff', '--numstat', previous.head, input.head], { allowFail: true, timeoutMs: 600_000 }); // 同上:增量复审离线要用
        // 两个版本之间每个文件真实增删的行数:链式收口按它判断本轮改动大小(lib/scope.mjs)。只留本 PR 补丁涉及的文件
        // (合并主干带进来的其它文件不算本 PR 的改动);读不到就不带,范围计算退回按文件补丁行数算。
        const delta = git(['diff', '--numstat', '--no-renames', '-z', previous.head, input.head], { allowFail: true, timeoutMs: 600_000 });
        if (delta.ok) current.deltaLinesByFile = toDeltaLinesByFile(delta.stdout, [...Object.keys(current.filePatchHashes), ...Object.keys(previous.filePatchHashes ?? {})]);
      }
    }
    const scope = computeReviewScope({ previous, current, headIsDescendant, forceFullOnSpecChange: specChange.forceFull, lateFindingsMode: lateMode.mode,
      taskBoundaryActive: taskBoundaryOf(state)?.active === true, closing });
    state.scope = scope;
    // 后来发现:上一轮可信结果里审过、本轮补丁指纹没变的文件;没有可信的上一轮时为 null,新 P2 一律照常阻断。
    state.lateFindings = { mode: lateMode.mode, unchangedFiles: lateMode.mode === 'enforce' ? unchangedReviewedFiles({ previous, current }) : null };
    // 本 PR 第一次送审(没有上一轮结果)时交接已过期:enforce 下同样挂 handoff,代码照审、不放行。
    state.handoff.firstReview = !previous;
    if (!previous && !state.pendingGates.includes('handoff') && toHandoffPending(state.handoff, { firstReview: true }).length) state.pendingGates.push('handoff');
    state.current = current;
    state.previous = previous ? { head: previous.head, runId: input.prevRunId, lastFullReviewAt: previous.lastFullReviewAt } : null;
    writeJson(join(INPUT_DIR, 'scope.json'), scope);

    // 5. check:审查中(live 审本仓时直接写;sandbox 审沙箱仓时派发沙箱的检查镜像,见 lib/checks.mjs)。
    const pendingCheck = { status: 'in_progress', title: '审查中', summary: `${scope.mode === 'reuse' ? '沿用上一轮结论' : `档位 ${tier},${scope.reason}`}` };
    if (checkTarget(input) === 'direct') {
      // [MIVO-PATCH gate-bases] 刚读到的 context 里的目标分支决定检查名(早于任何检查写入);context 没带目标分支时不猜默认名,交给 checkNameForInput 读 PR。
      if (ctx.meta.baseRefName) input.checkName = checkNameFor(ctx.meta.baseRefName, gateBases());
      state.checkRunId = createCheckRun(input, pendingCheck);
      if (input.checkNameUnavailable) state.warnings.push(`目标分支未知,没有写 review-pr 检查(${input.checkNameUnavailable})`);
    }
    if (checkTarget(input) === 'sandbox-mirror') {
      const mirrored = dispatchSandboxCheck(input, pendingCheck);
      if (!mirrored.ok) state.warnings.push(`沙箱检查镜像派发失败:${mirrored.error}`);
    }
    state.phase = 'prepared';
    saveState(state);
  } catch (error) {
    finishEarly(state, 'error', `prepare 异常:${error.message}`, true);
  }
}

// 作业开始时间:优先读本 job 的 started_at;读不到就用这次 run 的 created_at,它一定不晚于 job 开始,是可靠下界。
// 两个都读不到时 codex 阶段不启动付费模型、记 error,交给 Mini 按现有规则重试。不用「现在 − 已知步骤耗时」去估:
// 下载解压 skill 等步骤的耗时不全知道,估出来的起点会偏晚,挤掉发布余量。
function readJobStart(input) {
  if (!input.runId) return { at: null, from: null, error: '没有 GITHUB_RUN_ID' };
  const api = (path) => run('gh', ['api', path], { cwd: WORK, allowFail: true, timeoutMs: 60_000 });
  const parse = (r) => { if (!r.ok) return null; try { return JSON.parse(r.stdout); } catch { return null; } };
  const jobs = api(`repos/${input.workflowRepo}/actions/runs/${input.runId}/jobs?filter=latest&per_page=100`);
  const fromJob = pickJobStart({ jobsJson: parse(jobs), runnerName: process.env.RUNNER_NAME });
  if (fromJob) return fromJob;
  const view = api(`repos/${input.workflowRepo}/actions/runs/${input.runId}`);
  return pickJobStart({ runJson: parse(view) }) ??
    { at: null, from: null, error: `读不到作业开始时间:${(view.stderr || jobs.stderr || '').trim().slice(0, 200) || '返回内容没有时间字段'}` };
}

// 裁决 head 到当前 head 之间,相关文件有没有改过。裁决 head 不是当前 head 的祖先(rebase/强推)按改过算;git 读失败按核对不了。
function adjudicationCodeState(rulingHead, path, head) {
  if (!path) return 'unknown';
  git(['fetch', '-q', '--filter=blob:none', '--no-tags', 'origin', rulingHead], { allowFail: true, timeoutMs: 120_000 });
  const ancestor = git(['merge-base', '--is-ancestor', rulingHead, head], { allowFail: true, timeoutMs: 60_000 });
  if (ancestor.status === 1) return 'changed';
  if (ancestor.status !== 0) return 'unknown';
  const diff = git(['diff', '--quiet', rulingHead, head, '--', path], { allowFail: true, timeoutMs: 120_000 });
  return diff.status === 0 ? 'unchanged' : diff.status === 1 ? 'changed' : 'unknown';
}

function prepareProtectedApprove(state, ctx) {
  // 受保护路径的 PR 不自动审查。放行信号由本 job 自己重跑的 context(protectedPath)独立复核,不信 Mini 的判断:
  // 维护者(非作者)未撤销的 GitHub Approve(不绑 head),或确认 issue 上的 Slack / GitHub「同意放行」,
  // 或作者本人是维护者(context 算出 via=author-maintainer;名单与 Mini 读的是同一个钉住 SHA 的 pr-rules.json)。
  if (!state.context.protectedFiles) return finishEarly(state, 'state-changed', '当前 head 已不涉及受保护路径,按普通 PR 重新送审');
  const release = ctx.protectedPath?.released;
  if (ctx.protectedPath?.waitingForAuthor || !release?.by) {
    // retry:Mini 与服务器的判断出现分歧(Approve 被撤销、评论被删、名单变化)时,让下一轮重新判。
    return finishEarly(state, 'protected', '受保护路径:服务器复核没认到作者之外的维护者放行(Approve、Slack 或确认 issue「同意放行」)', true);
  }
  state.protectedApproval = { by: release.by, via: release.via, at: release.at ?? null, fingerprint: release.fingerprint ?? `${release.via}:${release.by}:${release.at ?? ''}` };
  state.phase = 'prepared';
  saveState(state);
}

// 转 issue 跟进的登记(见 lib/deferrals.mjs):只放核验通过的条目进任务书;没采用的连同原因写进报告。
function collectDeferrals(input, ctx, state) {
  try {
    const parsed = parseDeferrals(ctx.meta?.body, { repo: input.targetRepo, pr: input.pr });
    const checked = verifyDeferrals({
      entries: parsed.entries, repo: input.targetRepo, pr: input.pr, prUrl: ctx.meta?.url,
      author: ctx.meta?.author, maintainers: ctx.signoff?.maintainers ?? [],
      readIssue: (number) => toIssueRead(gh(['api', `repos/${input.targetRepo}/issues/${number}`], { allowFail: true, timeoutMs: 60_000 })),
    });
    return { found: parsed.found, verified: checked.verified, rejected: [...parsed.rejected, ...checked.rejected] };
  } catch (error) {
    state.warnings.push(`转 issue 登记没有核验成(${error.message}),本轮不采用任何登记`);
    return { found: false, verified: [], rejected: [], error: error.message };
  }
}

function downloadPrevious(input, state) {
  const dir = join(WORK, 'prev');
  rmSync(dir, { recursive: true, force: true });
  const r = run('gh', ['run', 'download', input.prevRunId, '-R', input.workflowRepo, '-n', `review-pr-${input.pr}`, '-D', dir],
    { cwd: WORK, allowFail: true, timeoutMs: 120_000 });
  if (!r.ok || !existsSync(join(dir, 'result.json'))) {
    state.warnings.push(`上一轮结果(run ${input.prevRunId})下载失败,按全量审查`);
    return null;
  }
  const result = readJson(join(dir, 'result.json'), null);
  if (!result || result.pr !== input.pr || result.mivo?.targetRepo !== input.targetRepo) {
    state.warnings.push('上一轮结果与本 PR 不匹配,按全量审查');
    return null;
  }
  // 上一轮的问题 key 与轮次(state 要落盘成 JSON,Set 存成数组)。旧结果没有这些字段时是空值。
  const previousRound = toPreviousRound(result);
  state.previousRound = { ...previousRound, keys: [...previousRound.keys] };
  const previous = previousFromResult(result, existsSync(join(dir, 'report.md')) ? readFileSync(join(dir, 'report.md'), 'utf8') : '');
  // 收口待补的包:它自己没有完整的收敛记录,补跑全量要用待补时保存的真实前轮(轮次、旧问题 key),不能把半份增量当前轮。
  const saved = previous.pendingFinalFull ? previous.finalFullContext?.previousRound : null;
  if (saved && typeof saved === 'object' && Array.isArray(saved.keys) && Array.isArray(saved.findings) && (saved.roundIndex === null || Number.isInteger(saved.roundIndex))) {
    state.previousRound = { roundIndex: saved.roundIndex, findings: saved.findings, keys: saved.keys.filter((k) => typeof k === 'string') };
  }
  return previous;
}

// [MIVO-PATCH gate-bases] 检查名解析:已有名字直接用;否则从 WORK 目录(repo 目录可能还没建)读一次 PR 的 base.ref。
// 取不到就返回 null 并记 checkNameUnavailable——宁可缺检查也不写错名字。
function checkNameForInput(input) {
  if (input.checkName) return input.checkName;
  if (input.checkNameUnavailable) return null;
  const r = gh(['api', '--method', 'GET', `repos/${input.targetRepo}/pulls/${input.pr}`], { cwd: WORK, allowFail: true, timeoutMs: 30_000 });
  let base = null;
  if (r.ok) { try { base = JSON.parse(r.stdout)?.base?.ref; } catch { base = null; } }
  if (typeof base !== 'string' || !base) { input.checkNameUnavailable = 'base-unknown'; return null; }
  input.checkName = checkNameFor(base, gateBases());
  return input.checkName;
}

function createCheckRun(input, { status, title, summary }) {
  const token = process.env.CHECKS_TOKEN;
  if (!token) return null;
  const name = checkNameForInput(input);
  if (!name) return null;
  // GitHub 会把 Actions 写的检查的 details_url 改成检查页面,只有 external_id 原样保留;
  // 盯梢与交付脚本按 external_id 找到写检查的这次 review-pr.yml run。
  const body = { name, head_sha: input.head, status, external_id: input.runUrl || undefined, details_url: input.runUrl || undefined,
    output: { title, summary } };
  const r = run('gh', ['api', '--method', 'POST', `repos/${input.targetRepo}/check-runs`, '--input', '-'],
    { cwd: WORK, env: { ...process.env, GH_TOKEN: token }, input: JSON.stringify(body), allowFail: true });
  return r.ok ? JSON.parse(r.stdout).id : null;
}

function completeCheckRun(input, checkRunId, { conclusion, title, summary }) {
  if (checkTarget(input) === 'sandbox-mirror') return dispatchSandboxCheck(input, { conclusion, title, summary });
  const token = process.env.CHECKS_TOKEN;
  if (!token || checkTarget(input) !== 'direct') return { skipped: true };
  const name = checkNameForInput(input);
  if (!name) return { skipped: true, reason: input.checkNameUnavailable };
  const body = conclusion
    ? { name, head_sha: input.head, status: 'completed', conclusion, completed_at: nowIso(), external_id: input.runUrl || undefined, details_url: input.runUrl || undefined, output: { title, summary } }
    : { name, head_sha: input.head, status: 'in_progress', external_id: input.runUrl || undefined, details_url: input.runUrl || undefined, output: { title, summary } };
  const path = checkRunId ? `repos/${input.targetRepo}/check-runs/${checkRunId}` : `repos/${input.targetRepo}/check-runs`;
  const r = run('gh', ['api', '--method', checkRunId ? 'PATCH' : 'POST', path, '--input', '-'],
    { cwd: WORK, env: { ...process.env, GH_TOKEN: token }, input: JSON.stringify(body), allowFail: true });
  return r.ok ? { ok: true, id: JSON.parse(r.stdout).id } : { ok: false, error: r.stderr.trim().slice(0, 300) };
}

// 派发沙箱仓的检查镜像要审查账号身份(跨仓):设了 REVIEW_PR_IDENTITY_TOKEN 就用它当 GH_TOKEN;
// 没设(或为空)原样用 process.env,与改动前相同。与 review-pr/scripts/lib.mjs 的 identityTokenOptions 同一约定。
function toIdentityEnv(env) {
  const identity = String(env.REVIEW_PR_IDENTITY_TOKEN ?? '').trim();
  return identity ? { ...env, GH_TOKEN: identity } : env;
}

// 沙箱仓的 review-pr 检查:用 GH_TOKEN(审查账号,或 REVIEW_PR_IDENTITY_TOKEN)派发沙箱仓的检查镜像 workflow。
function dispatchSandboxCheck(input, check) {
  const r = run('gh', toMirrorDispatchArgs(input, check), { cwd: WORK, allowFail: true, env: toIdentityEnv(process.env) });
  return r.ok ? { ok: true, mirrored: true } : { ok: false, mirrored: true, error: r.stderr.trim().slice(0, 300) };
}

function finishEarly(state, outcome, reason, retry = false, extra = {}) {
  state.phase = 'done-early';
  state.early = { outcome, reason, retry, ...extra };
  saveState(state);
  return state;
}

// 营业窗口与 healthy.marker(lib/health.mjs,语义同老审查机 review_tool_health.py)。
// 不通过:prepare 阶段直接收尾;codex 阶段记下原因、不调模型,由 publish 把本轮标成「推迟」。
function checkHealth(state, phase) {
  const health = readHealth();
  state.health = { ...(state.health ?? {}), [phase]: health };
  if (health.markerStale && phase === 'prepare') {
    state.warnings.push(`healthy.marker 已 ${health.markerAgeHours} 小时没更新(阈值 26 小时,每日更新器可能没在跑)`);
  }
  if (health.ok) { saveState(state); return true; }
  const reason = toHealthReason(health);
  if (phase === 'prepare') finishEarly(state, 'error', reason, true, { health });
  else { state.healthHold = { reason, health }; saveState(state); }
  return false;
}

// ── deps(无凭据)─────────────────────────────────────────────────────────
function deps() {
  const state = loadState();
  if (state.phase !== 'prepared' || state.protectedApproval || state.scope?.mode === 'reuse') return;
  const started = Date.now();
  if (existsSync(join(REPO_DIR, 'package-lock.json')) && state.tier !== 'light') {
    const r = run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error'],
      { cwd: REPO_DIR, allowFail: true, timeoutMs: 15 * 60_000, env: stripSecrets(process.env) });
    state.deps = { installed: r.ok, durationMs: Date.now() - started, error: r.ok ? null : (r.stderr || r.error || '').trim().split('\n').slice(-2).join(' | ').slice(0, 300) };
  } else {
    state.deps = { installed: false, skipped: state.tier === 'light' ? 'light 档不装依赖' : '没有 package-lock.json' };
  }
  if (state.tier === 'heavy') {
    state.semgrep = ensureSemgrep();
    const ctx = readJson(state.context.file);
    const deps = [...new Set((ctx.signoff?.triggers ?? []).flatMap((t) => t.newDependencyNames ?? []))];
    const scan = runScript('security-scan.mjs', ['--base', state.input.base, ...deps.flatMap((d) => ['--dep', d])],
      { cwd: REPO_DIR, env: { ...stripSecrets(process.env), PATH: semgrepPath(), REVIEW_PR_REPO_ROOT: REPO_DIR,
        REVIEW_PR_STATE_DIR: join(WORK, 'scan-state'), REVIEW_PR_TARGET_REPO: profile.repo, REVIEW_PR_RULES_FILE: profile.rulesFile }, timeoutMs: 10 * 60_000 });
    writeJson(join(INPUT_DIR, 'security-scan.json'), scan);
    state.securityScan = { file: join(INPUT_DIR, 'security-scan.json'), ok: scan.ok !== false };
  }
  saveState(state);
}

// heavy 档的 semgrep:装进 runner 用户自己的 ~/.local(不需要 root),装过就复用;装不上如实记下,
// security-scan 会输出 available:false,审查报告必须写「未执行」。
const SEMGREP_VERSION = '1.175.0';
const semgrepPath = () => `${process.env.HOME}/.local/bin:${process.env.PATH}`;
function ensureSemgrep() {
  const probe = run('semgrep', ['--version'], { allowFail: true, env: { ...stripSecrets(process.env), PATH: semgrepPath() }, timeoutMs: 60_000 });
  if (probe.ok && probe.stdout.trim() === SEMGREP_VERSION) return { available: true, version: SEMGREP_VERSION, installed: false };
  const install = run('python3', ['-m', 'pip', 'install', '--user', '--quiet', '--disable-pip-version-check', `semgrep==${SEMGREP_VERSION}`],
    { allowFail: true, env: stripSecrets(process.env), timeoutMs: 10 * 60_000 });
  const again = run('semgrep', ['--version'], { allowFail: true, env: { ...stripSecrets(process.env), PATH: semgrepPath() }, timeoutMs: 60_000 });
  return { available: again.ok, version: again.ok ? again.stdout.trim() : null, installed: install.ok,
    error: again.ok ? null : (install.stderr || again.stderr || '').trim().split('\n').slice(-2).join(' | ').slice(0, 300) };
}

function stripSecrets(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|LITELLM/i.test(key)) delete clean[key];
  }
  return clean;
}

// ── codex(只有模型网关凭据)─────────────────────────────────────────────
const codexBin = () => process.env.CODEX_BIN || '/AIGC_Group/github-actions-runner/mivo-review-tools/bin/codex';
async function codex() {
  const state = loadState();
  if (state.phase !== 'prepared' || state.protectedApproval || state.scope?.mode === 'reuse') return;
  // 与老审查机「上席前再查一次窗口和 marker」相同:等依赖的这段时间可能已经进了 06:00。
  if (!checkHealth(state, 'codex')) return;
  const input = state.input;
  const ctx = readJson(state.context.file);
  // 模型预算(lib/models.mjs):作业截止 = 开始 + 作业上限;预算 = min(145 分钟, 截止 − 现在 − 发布预留),主备共用。
  const jobTimeoutMin = Number(process.env.MIVO_REVIEW_JOB_TIMEOUT_MIN) || DEFAULT_JOB_TIMEOUT_MIN;
  const jobStartMs = Date.parse(state.jobStart?.at ?? '');
  const budget = { jobStartAt: state.jobStart?.at ?? null, jobStartFrom: state.jobStart?.from ?? null, jobTimeoutMin };
  if (!Number.isFinite(jobStartMs)) {
    state.codex = { attempts: [], skipped: 'job-start-unknown', budget: { ...budget, error: state.jobStart?.error || '没有作业开始时间' } };
    saveState(state);
    return;
  }
  budget.budgetMs = codexBudgetMs({ jobStartMs, jobTimeoutMin, nowMs: Date.now() });
  const budgetAt = Date.now();
  const tierCfg = tierConfig(state.tier, process.env, { budgetMs: budget.budgetMs });
  budget.primaryTimeoutMs = tierCfg.timeoutMs;
  // 备用模型与核对员按角色变量(lib/models.mjs);主 key / 备用 key 按 keys.mjs 的规则。告警进结果包。
  const fallbackCfg = roleModel('fallback', process.env);
  // healthy.marker 的降级字段(lib/health.mjs):备用/核对员用的模型网关不可用时,不去试、不去等。
  const degraded = state.health?.codex?.degraded ?? null;
  const ring = toKeyRing(process.env);
  state.warnings.push(...roleWarnings(process.env), ...ring.warnings);
  const promptFor = (scope, scopeFile) => buildReviewPrompt({
    spec: loadReviewSpec(SKILL_ROOT, profile), repo: input.targetRepo, ctx, scope, workdir: REPO_DIR, tier: state.tier,
    inputs: { contextFile: state.context.file, diffFile: state.context.diffFile, scopeFile,
      securityScanFile: state.securityScan?.file, rulesBaseDir: state.rulesBaseDir ?? null, taskIssueFile: state.taskIssue?.file ?? null },
    deferrals: state.deferrals?.verified ?? [],
    rulings: state.rulings?.verified ?? [],
    rebuttals: state.rebuttals ?? [],
    handoff: state.handoff ?? null,
    focus: state.focus ?? null,
    productRules: state.productRules ?? null,
    // 任务 issue(#242):prepare 写好的材料;读不到文件按没有材料处理(任务书不带这一节)。
    taskIssue: state.taskIssue?.file ? readJson(state.taskIssue.file, null) : null,
  }) + (state.deps?.installed ? '\n\n依赖已按 lockfile 预装(未执行 install 脚本),可以运行定向测试。' : `\n\n依赖没有预装(${state.deps?.skipped || state.deps?.error || '未知原因'}),不要尝试安装;需要运行才能确认的点在 Verification 写「未执行 + 原因」。`);
  const prompt = promptFor(state.scope, join(INPUT_DIR, 'scope.json'));
  writeText(join(INPUT_DIR, 'prompt.md'), prompt);
  // 只有真要调用模型的审查才取 CLI 版本;取不到是 null,不影响审查。
  state.codexVersion = readCodexVersion(codexBin());
  const attempts = [];
  const startedAt = Date.now();
  // 主审答卷只留在内存里,等核对员全部跑完再写盘(下面的 finally);每次主审调用取完计量数据就删掉它在磁盘上的全部痕迹
  // (输出日志、stderr、最后一条消息、CODEX_HOME 等)。核对员运行期间磁盘上不存在主审的答卷和日志:沙箱只限写不限读,靠这个缓解。
  let answer = null;
  // 没清掉的主审(含失败尝试)痕迹:有残留时核对员可能读到主审的日志,这一轮不核对(见下面的 artifacts-cleanup-failed)。
  const cleanupLeft = [];
  // 一次模型调用:主 key 报 key 本身的错误(keys.mjs)时换备用 key,同模型同档位原地重跑一次,剩余时间不够 minRetryMs 就不重跑。
  // 被换掉的那次先清掉运行产物再重跑。返回最后一次的结果与运行标签、它用的是哪把 key、换 key 记录和没清掉的产物。
  const callModel = async ({ label, model, effort, timeoutMs, prompt: text, schema, minRetryMs, remainingMs, phase = 'review' }) => {
    const once = (runLabel, ms) => runCodex({ codexBin: codexBin(), workdir: REPO_DIR, prompt: text, schema, model, effort, timeoutMs: ms,
      credentials: activeCredentials(ring, process.env), redactKeys: keyTexts(ring), tmpRoot: join(WORK, 'codex'), label: runLabel });
    // 限流(#143):同一把 key 等 Retry-After(没有就 60 秒)后重试,最多 3 次、总等待 5 分钟,等的时间计入预算。
    // 主 key 和换上的备用 key 都这样;rateLimit 跨两把 key 累计,等待总额和次数共用。
    const rateLimit = [];
    const waited = () => rateLimit.reduce((sum, r) => sum + r.waitMs, 0);
    const onceWithRateLimit = async (runLabel, ms) => {
      let result = await once(runLabel, ms);
      for (let retry = toRateLimitRetry({ result, retries: rateLimit.length, waitedMs: waited(), remainingMs: remainingMs(), minRetryMs }); retry;
        retry = toRateLimitRetry({ result, retries: rateLimit.length, waitedMs: waited(), remainingMs: remainingMs(), minRetryMs })) {
        rateLimit.push({ waitMs: retry.waitMs, error: result.error, durationMs: result.durationMs });
        await new Promise((resolve) => setTimeout(resolve, retry.waitMs));
        await clearRunArtifacts(state, runLabel);
        result = await once(runLabel, Math.min(ms, remainingMs()));
      }
      return result;
    };
    const withRetries = (result) => (rateLimit.length ? { ...result, rateLimitRetries: [...rateLimit] } : result);
    const credential = ring.active;
    const first = withRetries(await onceWithRateLimit(label, timeoutMs));
    const change = toKeySwitch(ring, first);
    if (!change) { noteKeyResult(ring, credential, first, phase); return { result: first, label, credential, keySwitch: null, left: [] }; }
    switchToBackup(ring, change, { model, label });
    const retryMs = Math.min(timeoutMs, remainingMs());
    const keySwitch = { ...change, durationMs: first.durationMs, error: first.error, retried: retryMs >= minRetryMs };
    if (!keySwitch.retried) return { result: first, label, credential, keySwitch, left: [] };
    const left = await clearRunArtifacts(state, label);
    const retryLabel = `${label}-backup`;
    // 换 key 之前和之后的限流等待都带上,核对员预算按它们算时长(#143 复审 P2)。
    const second = withRetries(await onceWithRateLimit(retryLabel, retryMs));
    noteKeyResult(ring, 'backup', second, phase);
    return { result: second, label: retryLabel, credential: 'backup', keySwitch, left };
  };
  // 一段主审:主模型一次;非额度类失败再换备用模型一次(额度类报错不换,交给 Mini 暂停新系统)。换备用 key 重跑不算一次尝试。
  // 同一次运行最多两段(初段 + 增量干净后的收口全量):每段有自己的尝试记录(nextAttempt 只看本段),但共用同一条总预算时钟
  // (elapsedFrom 是总预算的起点,第二段不会重新得到 145 分钟)和同一套 key。
  const runPass = async ({ pass, text, labelPrefix = '', primary, elapsedFrom }) => {
    const passAttempts = [];
    let passAnswer = null;
    const elapsed = () => Date.now() - elapsedFrom;
    const upcoming = () => nextAttempt({ primary: primary(), attempts: passAttempts, elapsedMs: elapsed(), budgetMs: budget.budgetMs, fallback: fallbackCfg, degraded });
    for (let next = upcoming(); next; next = upcoming()) {
      const { result, label, credential, keySwitch, left } = await callModel({ label: `${labelPrefix}${passAttempts.length + 1}`, model: next.model, effort: next.effort,
        timeoutMs: next.timeoutMs, prompt: text, schema: ANSWER_SCHEMA, minRetryMs: MIN_FALLBACK_MS,
        remainingMs: () => budget.budgetMs - elapsed() - SETTLE_MS });
      // 每次调用按事件留下时长记录(codex.mjs):只是记录,不能单独当作变慢原因的证据;stderrTail 只在失败时有。
      // 换了 key 但时间不够没重跑:备用 key 还没试过,不按额度类处理(不让 Mini 暂停),主 key 的报错照实记在 keySwitch。
      // 额度类只认 runCodex 按最终错误判出的 key 问题(认证、预算、权限;限流不算,#143)。
      const record = { pass, model: next.model, effort: next.effort, timeoutMs: next.timeoutMs, ok: result.ok, error: result.error,
        quota: keySwitch && !keySwitch.retried ? false : result.quota, keyFailure: result.keyFailure ?? null, credential, durationMs: result.durationMs, exitCode: result.exitCode,
        timedOut: result.timedOut, idleKilled: result.idleKilled,
        firstEventSec: result.firstEventSec ?? null, lastEventSec: result.lastEventSec ?? null, eventCount: result.eventCount ?? 0,
        maxGapSec: result.maxGapSec ?? null, usage: result.usage ?? null, ...(result.stderrTail ? { stderrTail: result.stderrTail } : {}),
        ...(keySwitch ? { keySwitch } : {}), ...(result.rateLimitRetries ? { rateLimitRetries: result.rateLimitRetries } : {}) };
      passAttempts.push(record);
      attempts.push(record);
      passAnswer = result.ok ? result.answer : null;
      cleanupLeft.push(...left, ...await clearRunArtifacts(state, label));
    }
    return { attempts: passAttempts, answer: passAnswer, last: passAttempts.at(-1) };
  };
  const passStartedAt = Date.now();
  const first = await runPass({ pass: 'initial', text: prompt, primary: () => tierCfg, elapsedFrom: startedAt });
  answer = first.answer;
  // 只有「不是降级的话本来会换备用」时才记为被降级跳过(额度类、预算不够、备用与主审同模型本来就不换)。
  let fallbackSkipped = null;
  if (degraded && first.attempts.length === 1 && !first.attempts[0].ok
    && nextAttempt({ primary: tierCfg, attempts: first.attempts, elapsedMs: Date.now() - startedAt, budgetMs: budget.budgetMs, fallback: fallbackCfg }) && isDegraded(degraded, fallbackCfg.model)) {
    fallbackSkipped = { model: fallbackCfg.model, reason: degraded.reason };
    state.warnings.push(`备用模型 ${fallbackCfg.model} 被 healthy.marker 标为不可用${degraded.reason ? `(${degraded.reason})` : ''},主审失败后已跳过备用尝试`);
  }
  const passRecord = (pass, run, startedMs) => ({ pass, mode: pass === 'initial' ? state.scope.mode : 'full', startedAt: new Date(startedMs).toISOString(), completedAt: nowIso(),
    durationMs: Date.now() - startedMs, ok: Boolean(run.last?.ok && run.answer), attempts: run.attempts.length, budgetMs: budget.budgetMs });
  state.codex = { attempts, model: attempts.at(-1)?.model, effort: attempts.at(-1)?.effort, budget, credential: toCredentialSummary(ring),
    passes: [passRecord('initial', first, passStartedAt)],
    ...(fallbackSkipped ? { fallbackSkipped } : {}),
    ...(attempts.length ? {} : { skipped: 'budget-exhausted' }) };
  saveState(state);
  let last = first.last;
  if (!(last?.ok && answer)) return;
  // 放行前收口全量:增量轮判干净时,不能直接放行——同一次运行里接着对完整 diff 再审一遍,全量也干净才放行。
  // 例外(防拉锯):上一轮是收口且有问题,本轮改动全落在那些问题所在文件里,增量干净即放行(scope.finalFullExemption)。
  // 收口失败/预算不足都不回退用增量的干净答卷:不写 answer.json,publish 把本轮标成未完成,Mini 在同一 head 上直接派全量。
  if (state.scope.mode === 'incremental') {
    const initial = classifyAnswer(state, ctx, answer, state.scope);
    if (initial.ok && initial.findings.length === 0) {
      const mark = { head: input.head, runId: input.runId };
      const exemption = state.scope.finalFullExemption;
      // 链式收口(#262,lib/scope.mjs):范围计算已确认「上次全量之后的轮数与累计改动都在限额内」,增量干净即放行,不再接收口全量。
      const chain = state.scope.closing?.skipFinalFull === true ? state.scope.closing : null;
      if (exemption) {
        state.finalFull = { ...mark, outcome: 'skipped-fix-round', basedOn: { head: exemption.sourceHead, runId: exemption.sourceRunId },
          files: exemption.changedFiles, issueFiles: exemption.issueFiles };
      } else if (chain) {
        state.finalFull = { ...mark, outcome: 'skipped-small-delta', basedOn: chain.basedOn, rounds: chain.rounds, changedLines: chain.changedLines };
      } else {
        const remainingMs = budget.budgetMs - (Date.now() - budgetAt);
        state.finalFullContext = { kind: 'same-run', findingFiles: [], previousRound: state.previousRound ?? null };
        state.codex.finalFullBudget = { requiredMs: FINAL_FULL_MIN_MS, remainingMs, estimateSource: 'full-workflow-p90-2026-10-20' };
        if (remainingMs < FINAL_FULL_MIN_MS) {
          state.finalFull = { ...mark, outcome: 'pending-budget' };
          saveState(state);
          return;
        }
        state.finalFull = { ...mark, outcome: 'error' }; // 收口开始了;publish 拿到合法答卷并分类后才改成真实结论
        const scopeFile = join(INPUT_DIR, 'final-full-scope.json');
        const baseFinalScope = { mode: 'full', purpose: 'final-full', finalFullKind: 'same-run', reason: '放行前收口全量(增量审查判干净后,同一次运行接着审完整 diff)',
          files: Object.keys(splitDiffByFile(readFileSync(state.context.diffFile, 'utf8'))).sort(), previousFindings: state.scope.previousFindings ?? [], basedOn: null };
        const finalScope = withHandoffScope({ scope: baseFinalScope, previous: null, current: state.current ?? {} });
        writeJson(scopeFile, finalScope);
        const finalPrompt = promptFor(finalScope, scopeFile);
        writeText(join(INPUT_DIR, 'final-full-prompt.md'), finalPrompt);
        // 第二段主模型的上限按总预算的余额收紧(不是重新给一份 145 分钟)。只在本段开始时算一次:
        // 主模型失败后 nextAttempt 还要用这份配置算备用的上限,备用的余额由 nextAttempt 按共享时钟(elapsedFrom)实时算;
        // 若每次都重算,备用预留(FALLBACK_RESERVE_MS + 收尾)会被再扣一遍,备用拿到过小甚至 0 的 timeout。
        const secondPrimaryCfg = { ...tierCfg, timeoutMs: Math.max(0, Math.min(tierCfg.timeoutMs, budget.budgetMs - (Date.now() - budgetAt) - FALLBACK_RESERVE_MS - 2 * SETTLE_MS)) };
        const secondPrimary = () => secondPrimaryCfg;
        const secondStartedAt = Date.now();
        const second = await runPass({ pass: 'final-full', text: finalPrompt, labelPrefix: 'final-full-', primary: secondPrimary, elapsedFrom: budgetAt });
        state.codex.passes.push(passRecord('final-full', second, secondStartedAt));
        state.codex.attempts = attempts;
        state.codex.model = attempts.at(-1)?.model;
        state.codex.effort = attempts.at(-1)?.effort;
        if (!(second.last?.ok && second.answer)) { state.codex.credential = toCredentialSummary(ring); saveState(state); return; }
        answer = second.answer;
        last = second.last;
        state.effectiveScope = finalScope;
        saveState(state);
      }
    }
  }
  try {
    // 逐条核对员(lib/verify.mjs):off 不动;shadow 只记录;enforce 由 publish 把被推翻/降级的 P1/P2 移出阻断。整段在这里吞掉异常——
    // 入口的 catch 会把异常变成 finishEarly(error),那样核对员出错就让整轮审查作废了;出错的条目照常阻断。核对调用不写进 state.codex.attempts。
    const features = loadFeatures(profile.featuresFile);
    state.warnings.push(...features.warnings);
    // 核对员模型:角色变量 MIVO_REVIEW_ROLE_VERIFIER 合法时覆盖开关文件里的 model/effort,其余开关照旧。
    const verifierRole = roleModel('verifier', process.env);
    const cfg = verifierRole ? { ...features.verify, model: verifierRole.model, effort: verifierRole.effort } : features.verify;
    let instructionFiles = [];
    if (cfg.mode === 'off') state.verification = { mode: 'off', items: [], skipped: [] };
    else if (!cfg.tiers.includes(state.tier)) state.verification = { mode: cfg.mode, items: [], skipped: [{ key: null, reason: 'tier' }] };
    else if ((instructionFiles = agentInstructionFiles(readFileSync(state.context.diffFile, 'utf8'))).length) {
      // PR 改了给 agent 看的说明文件:核对员会在 head 上读到它们并可能照做,这一轮不核对,P1/P2 照原样阻断
      state.verification = { mode: cfg.mode, items: [], skipped: [{ key: null, reason: 'agent-instructions-changed', lines: instructionFiles }] };
    } else if (cleanupLeft.length) {
      // 主审的运行产物没清干净:沙箱只限写不限读,核对员可能读到主审的答卷或日志,失去独立性。主审结果照常采用,这一轮不核对,P1/P2 照原样阻断。
      state.verification = { mode: cfg.mode, items: [], skipped: [{ key: null, reason: 'artifacts-cleanup-failed', lines: cleanupLeft }] };
    } else {
      const classified = classifyAnswer(state, ctx, answer);
      const headReader = headReaderFor(state.input.head);
      state.verification = classified.ok && classified.findings.length
        ? await runVerification({ findings: classified.findings, config: cfg, answeredBy: last.model, primary: tierCfg,
          unavailable: toUnavailableModels({ degraded, attempts }),
          remainingMs: () => budget.budgetMs - (Date.now() - budgetAt),
          checkEvidence: (evidence) => checkEvidence({ evidence }, { headReader }),
          runOne: async (finding, index, model) => {
            const perCallMs = cfg.perCallTimeoutMin * 60_000;
            const run1 = await callModel({ label: `verify-${index + 1}`, model: model.model, effort: model.effort, timeoutMs: perCallMs,
              prompt: buildVerifyPrompt({ finding, meta: { number: ctx.pr, title: ctx.meta?.title }, workdir: REPO_DIR, rulesBaseDir: state.rulesBaseDir ?? null }),
              schema: VERIFY_SCHEMA, minRetryMs: perCallMs, phase: 'verify', remainingMs: () => budget.budgetMs - (Date.now() - budgetAt) - SETTLE_MS });
            await clearRunArtifacts(state, run1.label);
            // 换 key 重跑时被换掉的那次、限流等待和限流失败的那几次也花了时间:一起算进核对员预算,不然预算会少算(#143)。
            const spent = (run1.keySwitch?.retried ? (run1.keySwitch.durationMs ?? 0) : 0)
              + (run1.result.rateLimitRetries ?? []).reduce((sum, r) => sum + (r.waitMs ?? 0) + (r.durationMs ?? 0), 0);
            return spent ? { ...run1.result, durationMs: (run1.result.durationMs ?? 0) + spent } : run1.result;
          } })
        : { mode: cfg.mode, items: [], skipped: [] };
      const unverified = (state.verification.skipped ?? []).filter((s) => s.reason === 'model-unavailable').length;
      if (unverified) state.warnings.push(`核对员未运行:${state.verification.unavailable},${unverified} 条 P1/P2 没核,照常阻断`);
    }
  } catch (error) {
    state.verification = { mode: state.verification?.mode ?? 'enforce', error: String(error?.message ?? error).slice(0, 300), items: [], skipped: [] };
  } finally {
    // 核对员全部跑完(或放弃)才把主审答卷写盘,publish 阶段读这一份。核对员也可能换了 key,摘要按最后的状态重写一次。
    writeJson(join(WORK, 'answer.json'), answer);
    state.codex.credential = toCredentialSummary(ring);
    saveState(state);
  }
}

// ── 运行产物清理 ─────────────────────────────────────────────────────────────
// 清理失败只记告警,不能让已经审完的结果作废(入口的 catch 会把异常变成 finishEarly(error),整轮主审作废)。返回没清掉的文件名。
async function clearRunArtifacts(state, label) {
  const failed = await removeRunArtifacts(join(WORK, 'codex'), label);
  if (failed.length) state.warnings.push(`清理 codex 运行产物失败(${label}):${failed.map((f) => `${f.name}(${f.code})`).join('、')},审查结果照常采用`);
  return failed.map((f) => f.name);
}

// ── 答卷分类(publish 与 codex 阶段共用)──────────────────────────────────────
// 证据按 head 的 git 对象核对,不看工作树:审查模型对 REPO_DIR 有写权限,能造出文件让证据「存在」。永不抛错。
function headReaderFor(head) {
  const cache = new Map();
  const git0 = (args) => run('git', args, { cwd: REPO_DIR, allowFail: true, timeoutMs: 30_000 });
  return (path) => {
    if (cache.has(path)) return cache.get(path);
    // regularFile(#244):git 条目是普通文件(mode 100644 / 100755)。目录、符号链接、子模块 exists 为 true、regularFile 为 false。
    let read = { exists: false, regularFile: false, lineCount: 0 };
    if (path && !String(path).startsWith('/') && !String(path).includes('\\') && !String(path).split('/').includes('..')) {
      const tree = git0(['ls-tree', head, '--', path]);
      const entry = tree.ok ? tree.stdout.split('\n').map((l) => /^(\d{6}) (\w+) [0-9a-f]+\t(.*)$/.exec(l)).find((m) => m && m[3] === String(path)) : null;
      if (tree.ok && tree.stdout.trim()) {
        const regularFile = Boolean(entry) && entry[2] === 'blob' && ['100644', '100755'].includes(entry[1]);
        const type = git0(['cat-file', '-t', `${head}:${path}`]);
        if (type.ok && type.stdout.trim() === 'blob') {
          const blob = git0(['cat-file', '-p', `${head}:${path}`]);
          const text = blob.ok ? blob.stdout : '';
          read = { exists: true, regularFile, lineCount: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0 };
        } else read = { exists: true, regularFile: false, lineCount: 0 };
      }
    }
    cache.set(path, read);
    return read;
  };
}

// 交接证据按 head 的 git 对象核对:tree 只读一次,文件按 blob 读行数;工作区文件(审查模型能写)不作数。永不抛错。
const handoffReaders = new Map();
function handoffHeadReaderFor(head) {
  if (handoffReaders.has(head)) return handoffReaders.get(head);
  const git0 = (args) => run('git', args, { cwd: REPO_DIR, allowFail: true, timeoutMs: 60_000 });
  let tree = null;
  const cache = new Map();
  const reader = (path) => {
    if (cache.has(path)) return cache.get(path);
    if (!tree) { const listed = git0(['--no-replace-objects', 'ls-tree', '-r', '-z', head]); tree = listed.ok ? parseLsTree(listed.stdout) : new Map(); }
    const entry = tree.get(path);
    let read = { exists: false, regularFile: false, lineCount: 0, oid: null, mode: null };
    if (entry) {
      const regularFile = entry.type === 'blob' && ['100644', '100755'].includes(entry.mode);
      let lineCount = 0;
      if (regularFile) {
        const blob = git0(['--no-replace-objects', 'cat-file', '-p', entry.oid]);
        const text = blob.ok ? blob.stdout : '';
        lineCount = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
      }
      read = { exists: true, regularFile, lineCount, oid: entry.oid, mode: entry.mode };
    }
    cache.set(path, read);
    return read;
  };
  handoffReaders.set(head, reader);
  return reader;
}

function classifyAnswer(state, ctx, answer, scope = state.effectiveScope ?? state.scope) {
  const diffFiles = splitDiffByFile(readFileSync(state.context.diffFile, 'utf8'));
  const handoffParsed = state.handoff?.review?.status === 'parsed'
    ? { review: state.handoff.review, plan: scope.handoffPlan ?? [], headReader: handoffHeadReaderFor(state.input.head), source: { head: state.input.head, runId: state.input.runId } } : {};
  const handoff = state.handoff?.featureMode && state.handoff.featureMode !== 'off'
    ? { ...handoffParsed, featureMode: state.handoff.featureMode, dir: handoffDirFor(state.input.pr, profile.paths) }
    : (handoffParsed.review ? handoffParsed : null);
  const checked = validateAnswer(answer, { diffFiles, deferrals: state.deferrals?.verified ?? [], headReader: headReaderFor(state.input.head), handoff });
  if (!checked.ok) return checked;
  const history = collectMarkerHistory({ threads: ctx.history?.reviewThreads ?? [], reviewer: ctx.approvalPolicy?.viewer ?? state.context.viewer, reviewerIdentity: ctx.reviewerIdentity, currentHead: state.input.head });
  const roundIndex = roundIndexOf({ previousRound: state.previousRound ?? null, hasPrevious: Boolean(state.previous), history });
  const conv = applyConvergence({ findings: checked.findings.slice(0, 100), preexisting: checked.preexisting.slice(0, 100),
    deferred: checked.deferred.slice(0, 100), scope, roundIndex, previousRound: state.previousRound ?? null,
    history, rulings: state.rulings?.verified ?? [], adjudications: state.adjudications?.verified ?? [], keyDeferrals: keyedDeferrals(state.deferrals?.verified ?? []), head: state.input.head });
  // 任务范围外(#244):计划方任务 issue 划定范围之外、服务器核对通过的 P1/P2 移出阻断;与下面的后来发现一样,codex 阶段与 publish 共用这一份分类。
  const beyond = splitBeyondTask({ findings: conv.findings, boundary: taskBoundaryOf(state), previousBlocking: state.previousRound?.findings ?? [],
    reportedKeys: [...conv.deferred, ...conv.ruledKept, ...conv.adjudicatedKept].map((f) => f.key),
    // 上一轮问题记录满 100 条(发布时截到 100 条)时可能不全,按读不到处理。
    previousUnknown: (!state.previousRound && ((history.findingThreads ?? 0) > 0 || Boolean(state.previous))) || (state.previousRound?.findings?.length ?? 0) >= 100,
    fileExists: (path) => headReaderFor(state.input.head)(path)?.regularFile === true });
  // 后来发现(#221):第 2 轮起落在没改动文件上的新 P2 移出阻断。codex 阶段(是否进收口、交给核对员的条目)与 publish 共用这一份分类。
  const late = splitLateFindings({ findings: beyond.findings, unchangedFiles: state.lateFindings?.unchangedFiles ?? null, mode: state.lateFindings?.mode ?? 'off' });
  return { ...checked, ...conv, findings: late.findings, lateFindings: late.late, beyondTask: beyond.beyond, notes: [...checked.notes, ...beyond.notes],
    truncated: { findings: checked.findings.length > 100, deferred: checked.deferred.length > 100, preexisting: checked.preexisting.length > 100 } };
}

// 核对结果进结果包:只留结论、耗时、模型和证据/理由(模型文本过一遍脱敏),供遥测脚本统计。
function toStoredVerification(verification) {
  if (!verification) return null;
  const clipScrub = (text, max) => scrubSecrets(String(text ?? '').slice(0, max)).text;
  return { ...verification, ...(verification.error ? { error: clipScrub(verification.error, 300) } : {}),
    ...(verification.unavailable ? { unavailable: clipScrub(verification.unavailable, 300) } : {}),
    items: (verification.items ?? []).map((item) => ({ ...item, ...(item.note ? { note: clipScrub(item.note, 600) } : {}), ...(item.error ? { error: clipScrub(item.error, 300) } : {}) })) };
}

// 任务范围是否起作用、给核对引用用的计划方原文(#244/#275)。材料文件只在本次运行里有;读不到按不起作用处理。
function taskBoundaryOf(state) {
  const material = state.taskIssue?.file ? readJson(state.taskIssue.file, null) : null;
  return toTaskBoundary(material);
}

// 结果包里的问题只留判级、定位、正文和收敛需要的字段。
function toStoredFinding(finding) {
  // locationFiles:问题位置、证据、同类位置所在的文件(#244 修复轮按文件从严用)。算不全时不写,下一轮从严。
  const locationFiles = toLocationFiles(finding);
  finding = locationFiles ? { ...finding, locationFiles } : finding;
  const keep = ['locationFiles', 'path', 'line', 'side', 'subject_type', 'body', 'deferredTo', 'key', 'uid', 'severity', 'title', 'origin', 'bugClass', 'seenRounds', 'late', 'evidenceComplete', 'supersedes', 'handoffRiskIds', 'handoffMappingComplete', 'beyondTask', 'beyondTaskQuote'];
  const stored = Object.fromEntries(keep.filter((k) => finding[k] !== undefined).map((k) => [k, finding[k]]));
  return stored.title ? { ...stored, title: scrubSecrets(stored.title).text } : stored;
}

// ── publish ────────────────────────────────────────────────────────────────
async function publish() {
  if (!existsSync(STATE_FILE)) return writeBareError('prepare 没有留下状态(多半是输入校验失败),本轮没有审查');
  const state = loadState();
  const input = state.input;
  const result = baseResult(state);
  try {
    // [MIVO-PATCH gate-bases] 任务书绑定的目标分支(state.context)优先于 prepare 缓存的检查名;没有 context 时由 checkNameForInput 补读。
    if (checkTarget(input) === 'direct' && state.context?.baseRefName) input.checkName = checkNameFor(state.context.baseRefName, gateBases());
    if (state.phase === 'done-early') {
      Object.assign(result, { outcome: state.early.outcome, reason: state.early.reason, retry: state.early.retry === true });
      if (state.early.health) {
        // 维护窗口 / 工具链不健康:不算一次失败的审查,也不写 check。
        result.mivo.health = state.early.health;
        return writeResult(result);
      }
      if (profile.mergeReadyLabel && input.mode === 'live' && state.lockToken) removeMergeReady(state, result);
      if (state.early.outcome === 'error') result.errors.push(state.early.reason);
      if (state.early.outcome === 'error' && input.attempt >= 2) {
        result.mivo.checkRun = completeCheckRun(input, state.checkRunId, { conclusion: 'failure', title: '审查两次未完成,需要人工处理', summary: state.early.reason });
      }
      return writeResult(result);
    }
    if (state.protectedApproval) {
      const { by, via, at, fingerprint } = state.protectedApproval;
      const viaText = { 'github-approve': 'GitHub Approve', 'slack-release': 'Slack「同意放行」', 'issue-comment': '确认 issue 评论「同意放行」' }[via] ?? via;
      // [MIVO-PATCH protected-author-release] 作者是维护者:context 算出 via=author-maintainer,不是人工放行,标题单独写。
      const byAuthor = via === 'author-maintainer';
      const title = byAuthor ? '受保护路径:作者为维护者,自动放行' : `受保护路径:由 ${by} 人工审核放行(${viaText})`;
      result.outcome = 'protected';
      result.reason = title;
      result.authorNotice = { kind: 'protected-path', status: 'deduplicated', head: input.head, reason: 'manual-approved', fingerprint: `manual:${fingerprint}` };
      // 只写 review-pr check。确认 issue 由 Mini 在看到 check 已成功后关(服务器令牌的 issue 写权限未核实)。
      if (input.mode !== 'dry-run') {
        result.mivo.checkRun = completeCheckRun(input, null, { conclusion: 'success', title,
          summary: byAuthor
            ? `作者 ${by} 是维护者,受保护路径改动按规则自动放行,不绑定提交。自动审查不审这类改动。放行凭据:${fingerprint}`
            : `维护者 ${by} 通过 ${viaText} 放行${at ? `(${at})` : ''},批一次一直有效,不绑定提交。放行凭据:${fingerprint}` });
      }
      return writeResult(result);
    }

    const ctx = readJson(state.context.file);
    const diffFiles = splitDiffByFile(readFileSync(state.context.diffFile, 'utf8'));
    let report;
    let findings;
    let deferred = [];
    let preexisting = [];
    let lateFindings = [];
    let beyondTask = [];
    let ruledKept = [];
    let adjudicatedKept = [];
    let convergence = null;
    let verifierRefuted = [];
    let verifierDowngraded = [];
    let verifierPreexisting = [];
    let verifierOutOfScope = [];
    let verifierInsufficientEvidence = [];
    let verifierOverruled = [];
    let hadBlockers = false;
    let reusedReview = null;
    // 回复旧 thread 修复说明用:本轮报出/分类过的 key 全集,与「分类没有被截断」。reuse 不重算,不参与。
    let resolutionKeys = null;
    if (state.scope.mode === 'reuse') {
      const previous = readJson(join(WORK, 'prev', 'result.json'));
      // 同一 head 上一轮已发过 review:沿用时不再发,findings 原样保留(PR 上仍是原来的行级 thread,行号不能丢)。
      // 要发新 review(跨 head,或上一轮没发过)时,旧行号在新版本上不一定有效,发布器不会重定位,head 或 diff 变了就转文件级评论(key/轮次不动)。
      ({ findings, reusedReview } = reuseFindings(previous, { head: input.head, diffHash: state.context.evidence?.diffHash }));
      deferred = previous.mivo?.deferred ?? [];
      // 沿用上一轮结论:不重算 key 与轮次。
      preexisting = previous.mivo?.preexisting ?? [];
      lateFindings = previous.mivo?.lateFindings ?? [];
      beyondTask = previous.mivo?.beyondTask ?? [];
      ruledKept = previous.mivo?.ruledKept ?? [];
      convergence = previous.mivo?.convergence ?? null;
      verifierOverruled = previous.mivo?.verifierOverruled ?? [];
      ({ preExisting: verifierPreexisting, outOfScope: verifierOutOfScope, insufficientEvidence: verifierInsufficientEvidence } = restoreVerifierBuckets(previous.mivo));
      // 沿用的阻断问题被采信的盯梢裁决(#124)或按 key 转的 issue(#127)覆盖时重判,报告的 Findings/Overall 跟着改写;
      // 没有覆盖就原样沿用。
      let movedDeferred;
      ({ findings, adjudicatedKept, deferred: movedDeferred } = splitAdjudicated(findings, state.adjudications?.verified ?? [],
        keyedDeferrals(state.deferrals?.verified ?? [])));
      deferred = [...deferred, ...movedDeferred];
      const previousReport = readFileSync(join(WORK, 'prev', 'report.md'), 'utf8');
      report = adjudicatedKept.length || movedDeferred.length
        ? adjudicatedReuseReport({ previousReport, scope: state.scope, findings, adjudicatedKept, deferred,
          deferralsRejected: state.deferrals?.rejected ?? [] })
        : reusedReport({ previousReport, scope: state.scope });
      result.mivo.lastFullReviewAt = previous.mivo?.lastFullReviewAt;
      // 沿用不重跑收口:来源的收口记录原样带过去(head/runId 还是原来那次的),不改写成本轮。链状态(sinceFull)同样原样带过去:沿用不算一轮。
      for (const key of ['finalFull', 'finalFullContext', 'sinceFull']) if (previous.mivo?.[key] !== undefined) result.mivo[key] = previous.mivo[key];
      // 交接记录同样原样带过去:沿用的 coverage/统计保留来源 head/runId,统计标 reused,不当本轮独立发现。
      for (const key of ['handoffReview', 'handoffCoverage', 'handoffCoverageMeta']) if (previous.mivo?.[key] !== undefined) result.mivo[key] = previous.mivo[key];
      if (previous.mivo?.handoffStats) result.mivo.handoffStats = { ...previous.mivo.handoffStats, reused: true };
    } else {
      if (state.healthHold) return holdReview(state, result, state.healthHold);
      if (state.finalFull?.outcome === 'pending-budget') return publishFinalFullPending(state, result, {});
      const answerFile = join(WORK, 'answer.json');
      if (!existsSync(answerFile)) {
        const last = state.codex?.attempts?.at(-1);
        const why = (last?.error ? `${last.error}${state.codex?.fallbackSkipped ? `;备用模型 ${state.codex.fallbackSkipped.model} 被 healthy.marker 标为不可用${state.codex.fallbackSkipped.reason ? `(${state.codex.fallbackSkipped.reason})` : ''},已跳过` : ''}` : '') || (state.codex?.skipped
          ? `没有启动模型(${state.codex.budget?.error || (state.codex.skipped === 'budget-exhausted' ? '作业剩余时间不够一次模型调用' : state.codex.skipped)})`
          : '没有答卷');
        return failReview(state, result, `模型审查没有完成:${why}`, { quota: last?.quota === true });
      }
      const checked = classifyAnswer(state, ctx, readJson(answerFile));
      if (!checked.ok) return failReview(state, result, `模型答卷不合格:${checked.error}`);
      result.warnings.push(...checked.notes);
      if (checked.truncated.findings) result.warnings.push(`问题超过 100 条,只发布前 100 条`);
      // 核对员(enforce):推翻/降级的 P1/P2 移出阻断,公开写进报告;P0 和其余条目照常阻断。
      hadBlockers = checked.findings.length > 0;
      const verified = applyVerification({ findings: checked.findings, verification: state.verification });
      findings = verified.findings;
      verifierRefuted = verified.refuted;
      verifierDowngraded = verified.downgraded;
      verifierPreexisting = verified.preExisting;
      verifierOutOfScope = verified.outOfScope.filter((f) => !verified.downgraded.some((d) => d.uid === f.uid));
      verifierInsufficientEvidence = verified.insufficientEvidence;
      verifierOverruled = [...verified.refuted.map((f) => ({ ...f, verdict: 'refuted', status: 'rejected' })), ...verified.downgraded.map((f) => ({ ...f, verdict: 'downgraded', status: 'out-of-scope' })),
        ...verifierPreexisting.map((f) => ({ ...f, verdict: 'pre-existing', status: 'pre-existing' })), ...verifierOutOfScope.map((f) => ({ ...f, verdict: 'out-of-scope', status: 'out-of-scope' }))]
        .map((f) => ({ ...f, title: scrubSecrets(f.title).text, note: scrubSecrets(f.note).text }));
      const rank = { P0: 0, P1: 1, P2: 2 };
      const severityByKey = new Map();
      for (const f of findings) {
        const prev = severityByKey.get(f.key);
        if (!prev || (rank[f.severity] ?? 9) < (rank[prev] ?? 9)) severityByKey.set(f.key, f.severity);
      }
      const stuck = checked.stuck.filter((item) => findings.some((f) => f.key === item.key))
        .map((item) => ({ ...item, severity: severityByKey.get(item.key) ?? item.severity }));
      // 放行前收口全量的记录(SC1/SC4/SC6):head/runId 一律取被审的 input,不用当前 PR head。
      const finalFull = finalFullRecord(state, findings);
      // 增量判干净的放行必须有本 head 的完整收口记录(或修复轮免收口 / 链式收口「改动小未再全量」的记录):缺了不 Approve,不管 answer.json 是怎么来的。
      // 卡点全部被核对员推翻/降级的也一样放行(PraiseZhu/Review-PR#248),同样要有收口记录。
      if (findings.length === 0 && state.scope.mode === 'incremental' && !['clean', 'skipped-fix-round', 'skipped-small-delta'].includes(finalFull.record?.outcome)) {
        return publishFinalFullPending(state, result, { missing: true });
      }
      Object.assign(result.mivo, finalFull.record ? { finalFull: finalFull.record } : {}, finalFull.context ? { finalFullContext: finalFull.context } : {});
      deferred = checked.deferred;
      if (checked.truncated.deferred) result.warnings.push(`转 issue 跟进的问题超过 100 条,只记前 100 条`);
      preexisting = checked.preexisting;
      lateFindings = checked.lateFindings ?? [];
      beyondTask = checked.beyondTask ?? [];
      ruledKept = checked.ruledKept.map((item) => ({ ...item, title: scrubSecrets(item.title).text }));
      adjudicatedKept = (checked.adjudicatedKept ?? []).map((item) => ({ ...item, title: scrubSecrets(item.title).text }));
      resolutionKeys = resolutionExcludedKeys({ checked, findings, deferred, preexisting, lateFindings: [...lateFindings, ...beyondTask], ruledKept, adjudicatedKept, verifierOverruled, rulings: state.rulings?.verified });
      convergence = { ...checked.convergence, repeatCount: findings.filter((f) => f.seenRounds >= 2).length, lateCount: findings.filter((f) => f.late).length,
        rethink: stuck.length > 0, stuckKeys: stuck.map((item) => item.key) };
      // 因核对员模型不可用没核的 P1/P2(仍在阻断里):报告里单列一节提示,不改结论和阻断判定。
      const unverifiedUids = new Set((state.verification?.skipped ?? []).filter((s) => s.reason === 'model-unavailable' && s.uid).map((s) => s.uid));
      const unverifiedCount = findings.filter((f) => ['P1', 'P2'].includes(f.severity) && unverifiedUids.has(f.uid)).length;
      // 交接:统计只数最终阻断集(核对员/裁定之后);note 进结果包前脱敏。
      const handoffReview = state.handoff?.review ?? null;
      const handoffCoverage = (checked.handoffCoverage ?? []).map((c) => ({ ...c, note: scrubSecrets(c.note ?? '').text }));
      const handoffStats = state.handoff && state.handoff.featureMode !== 'off'
        ? computeHandoffStats({ review: handoffReview, coverage: handoffCoverage, meta: checked.handoffCoverageMeta ?? {}, findings, head: input.head, runId: input.runId }) : null;
      if (handoffReview) Object.assign(result.mivo, { handoffReview: toHandoffSnapshot(handoffReview), handoffCoverage, handoffCoverageMeta: checked.handoffCoverageMeta ?? {}, ...(handoffStats ? { handoffStats } : {}) });
      report = finalizeReport({ report: checked.report, findings, deferred, deferralsRejected: state.deferrals?.rejected ?? [],
        preexisting, late: lateFindings, beyondTask, ruledKept, adjudicatedKept, verifierRefuted, verifierDowngraded, verifierPreexisting, verifierOutOfScope, verifierInsufficientEvidence,
        verifierUnavailable: unverifiedCount ? { count: unverifiedCount, reason: scrubSecrets(state.verification?.unavailable ?? '').text } : null, convergenceLines: renderConvergenceSection(convergence, stuck),
        pr: input.pr, url: state.context.url, head: input.head,
        base: input.base, diffHash: state.context.evidence?.diffHash, tier: state.tier,
        skillSha: input.skillSha, specDigest: state.current?.specDigest, finalFull: result.mivo.finalFull ?? null, finalFullKind: result.mivo.finalFullContext?.kind ?? null,
        scope: state.effectiveScope ?? state.scope,
        handoff: handoffReview?.status === 'parsed' ? { review: handoffReview, coverage: handoffCoverage, meta: checked.handoffCoverageMeta ?? {}, stats: handoffStats } : null });
      result.mivo.lastFullReviewAt = (state.effectiveScope ?? state.scope).mode === 'full' ? nowIso() : state.previous?.lastFullReviewAt;
      // 链状态(#262):做完一次全量就以本轮为起点归零;链式收口下只审改动的轮次累加轮数与改动行数;其余情况不写(下一轮按没有记录处理)。
      const sinceFull = nextSinceFull({ scope: state.scope, effectiveScope: state.effectiveScope ?? null, head: input.head, runId: input.runId, totalDiffLines: state.current?.totalDiffLines });
      if (sinceFull) result.mivo.sinceFull = sinceFull;
    }
    const scrubbed = scrubSecrets(report);
    let secretHits = scrubbed.hits;
    report = scrubbed.text;
    findings = findings.map((finding) => { const s = scrubSecrets(finding.body); secretHits += s.hits; return { ...finding, body: s.text }; });
    deferred = deferred.map((finding) => { const s = scrubSecrets(finding.body); secretHits += s.hits; return { ...finding, body: s.text }; });
    // 结果包只存紧凑形状:Mini 的 round.mjs 会把 server.mivo 整份带进轮次文件,正文以外的长文本不放进去。
    preexisting = preexisting.map((finding) => toStoredFinding(finding));
    lateFindings = lateFindings.map((finding) => { const s = scrubSecrets(finding.body); secretHits += s.hits; return toStoredFinding({ ...finding, body: s.text }); });
    beyondTask = beyondTask.map((finding) => { const s = scrubSecrets(finding.body); secretHits += s.hits; return toStoredFinding({ ...finding, body: s.text, beyondTaskQuote: scrubSecrets(finding.beyondTaskQuote ?? '').text }); });
    if (secretHits) result.warnings.push(`报告里有 ${secretHits} 处疑似凭证格式,已脱敏后再发布`);
    const authorityWarning = ctx.signoff?.authority?.permissionReadError;
    if (authorityWarning) report += '\n\n> ' + scrubSecrets(authorityWarning).text.replace(/[\r\n]+/g, ' ') + '\n';
    const reportFile = join(OUT, 'report.md');
    writeText(reportFile, report);
    // 原本有 P1/P2 卡点、被核对员全部推翻/降级:没有剩下阻断问题,和「没有 P0/P1/P2」一样放行(用户 2026-11-12 定,PraiseZhu/Review-PR#248;
    // 取代 2026-10-17「不 Approve、只发评论请人工看一眼」)。verifierOverruledAll 只作记录,报告里照常列出被推翻/降级的问题。
    const allOverruled = hadBlockers && findings.length === 0 && verifierOverruled.length > 0;
    Object.assign(result, { enteredReview: true, reviewed: true, reviewClean: findings.length === 0, reportFile: 'report.md' });
    // 结果包只带 issue 号和未采用原因,不带 PR 说明原文。
    Object.assign(result.mivo, { reportComplete: true, findings: findings.map(toStoredFinding), deferred: deferred.map(toStoredFinding), preexisting, lateFindings, beyondTask, ruledKept, adjudicatedKept, convergence,
      rulesSource: state.rulesSource ?? null, verification: toStoredVerification(state.verification), verifierOverruled, verifierOverruledAll: allOverruled,
      verifierPreexisting, verifierOutOfScope, verifierInsufficientEvidence, deferrals: {
      verified: (state.deferrals?.verified ?? []).map((d) => d.issue),
      rejected: (state.deferrals?.rejected ?? []).map((r) => ({ issue: r.issue, ref: r.ref, reason: r.reason })),
    } });

    let receipt;
    if (findings.length > 0) receipt = await publishFindings(state, result, reportFile, findings, { reusedReview });
    else if (state.pendingGates?.length) receipt = await publishAdvisory(state, result, reportFile);
    else receipt = await publishClean(state, result, reportFile);
    // 本轮结论已经发到 PR 上,才在已修好的旧 thread 里回复说明(盯梢来关);任何失败只记 warning,不改本轮结论。
    resolveFixedFindingThreads(state, result, ctx, { receipt, resolutionKeys });
    if (profile.mergeReadyLabel && input.mode === 'live' && !result.mivo.mergeReadyHead) removeMergeReady(state, result);
    return writeResult(result);
  } catch (error) {
    result.errors.push(`publish 异常:${error.message}`);
    Object.assign(result, { outcome: 'error', reason: `publish 异常:${error.message}`, retry: true });
    if (profile.mergeReadyLabel && input.mode === 'live') removeMergeReady(state, result);
    return writeResult(result);
  } finally {
    if (state.lockToken) runScript('release-lock.mjs', ['--token', state.lockToken], { cwd: existsSync(REPO_DIR) ? REPO_DIR : WORK, env: scriptEnv() });
  }
}

// ── 放行前收口全量的记录与待补 ─────────────────────────────────────────────────
// 结果包 mivo.finalFull = { head, runId, outcome }:被审 head(input.head,不是当前 PR head)、GitHub run id、收口结论。
// finalFullContext = { kind, findingFiles }:kind 区分同一次运行收口(same-run)、Mini 补跑(budget-retry)、直接全量(direct-full);
// findingFiles 是收口仍阻断的问题位置(含 instances),下一轮的修复轮免收口据此判断。
const safeRel = (p) => typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..');
function finalFullRecord(state, findings) {
  const input = state.input;
  const entry = state.scope;
  const none = { record: null, context: null };
  // 没有再全量的两种记录(修复轮免收口、链式收口改动小)原样进结果包,不伪造成干净全量;本轮最终有阻断问题就不留记录。
  if (['skipped-fix-round', 'skipped-small-delta'].includes(state.finalFull?.outcome)) return findings.length ? none : { record: state.finalFull, context: null };
  let kind;
  if (entry.mode === 'incremental') {
    if (!state.finalFull) return none; // 增量里已有阻断问题,没进收口
    kind = 'same-run';
  } else kind = entry.purpose === 'final-full' ? 'budget-retry' : 'direct-full';
  // manual-review 只出现在 #248 之前的旧记录里(卡点全部被推翻/降级时不放行);现在这种情况记 clean。
  const outcome = findings.length > 0 ? 'findings' : 'clean';
  const findingFiles = [...new Set(findings.flatMap((f) => [f.path, ...(f.instances ?? []).map((i) => i?.path)]).filter(safeRel))].sort();
  return { record: { head: input.head, runId: input.runId, outcome }, context: { kind, findingFiles, previousRound: null } };
}

// 收口没做完(剩余预算不足,或结果包缺本 head 的收口记录):不放行,不是代码问题。顶层沿用 error+retry(共享 review-round 只认现有 outcome),
// 子状态 mivo.finalFull.outcome=pending-budget 让 Mini 在同一 head 上直接派全量。只写 report.md 与进行中的 check,不发 review、不发评论。
async function publishFinalFullPending(state, result, { missing = false } = {}) {
  const input = state.input;
  const budgetInfo = state.codex?.finalFullBudget ?? null;
  const reason = missing ? '收口待补:缺少本 head 的收口全量记录,不放行,Mini 将按现有退避自动补跑全量'
    : '收口待补:剩余模型预算不足,不放行,Mini 将按现有退避自动补跑全量';
  const reportFile = join(OUT, 'report.md');
  writeText(reportFile, pendingFinalFullReport({ pr: input.pr, url: state.context.url, head: input.head, base: input.base, diffHash: state.context.evidence?.diffHash,
    tier: state.tier, scope: state.scope, remainingMs: budgetInfo?.remainingMs, requiredMs: budgetInfo?.requiredMs ?? FINAL_FULL_MIN_MS, skillSha: input.skillSha, specDigest: state.current?.specDigest }));
  Object.assign(result, { enteredReview: true, reviewed: false, reviewClean: false, outcome: 'error', reason, retry: true, reportFile: 'report.md' });
  Object.assign(result.mivo, { reportComplete: false, finalFull: { head: input.head, runId: input.runId, outcome: 'pending-budget' },
    finalFullContext: state.finalFullContext ?? { kind: 'same-run', findingFiles: [], previousRound: state.previousRound ?? null },
    ...(budgetInfo ? { finalFullBudget: budgetInfo } : {}) });
  result.warnings.push(reason);
  if (input.mode === 'dry-run') return writeResult(result);
  result.mivo.checkRun = completeCheckRun(input, state.checkRunId, { conclusion: null, title: '收口待补,尚未放行', summary: `${reason}。${state.scope.reason}` });
  // 摘 merge-ready 标签前先看 PR 当前 head:head 已变就不碰新 head 的标签,结果记 state-changed(check 始终写在被审的 head 上)。
  const meta = gh(['api', `repos/${input.targetRepo}/pulls/${input.pr}`], { allowFail: true });
  let currentHead = null;
  try { currentHead = meta.ok ? JSON.parse(meta.stdout).head?.sha ?? null : null; } catch { currentHead = null; }
  if (currentHead && currentHead !== input.head) Object.assign(result, { outcome: 'state-changed', reason: `${reason};PR head 已变化,下一轮重新采集` });
  else removeMergeReady(state, result);
  return writeResult(result);
}

function baseResult(state) {
  const input = state.input;
  const current = state.current ?? {};
  return {
    runId: input.roundId, mode: 'review-only', pr: input.pr, head: input.head, base: input.base,
    enteredReview: false, reviewed: false, reviewClean: false, merged: false,
    outcome: 'error', reason: '', threadUrls: [], errors: [...(state.errors ?? [])], warnings: [...(state.warnings ?? [])], retry: false,
    reviewEvidence: state.context?.evidence ? { head: state.context.evidence.head, base: state.context.evidence.base,
      baseRefName: state.context.evidence.baseRefName, diffHash: state.context.evidence.diffHash } : undefined,
    mivo: {
      targetRepo: input.targetRepo, serverMode: input.mode, runId: input.runId, runUrl: input.runUrl, attempt: input.attempt,
      tier: state.tier, scope: state.scope, skillSha: input.skillSha, specDigest: current.specDigest, discussionDigest: current.discussionDigest ?? null,
      filePatchHashes: current.filePatchHashes, filePatchHashesV2: current.filePatchHashesV2, totalDiffLines: current.totalDiffLines, triggerKinds: current.triggerKinds,
      runnerName: process.env.RUNNER_NAME || null, codexVersion: state.codexVersion ?? null,
      ...(state.handoff?.review ? { handoffReview: toHandoffSnapshot(state.handoff.review) } : {}),
      ...(state.taskIssue ? { taskIssue: state.taskIssue.summary } : {}),
      codex: state.codex, deps: state.deps, reportComplete: false, findings: [], deferred: [], preexisting: [], lateFindings: [], beyondTask: [], ruledKept: [], adjudicatedKept: [], convergence: null, verifierOverruled: [], completedAt: null,
    },
  };
}

async function publishFindings(state, result, reportFile, findings, { reusedReview = null } = {}) {
  const input = state.input;
  result.outcome = 'findings';
  result.reason = `发现 ${findings.length} 条 P0/P1/P2`;
  const deferredSummary = toDeferredSummary(result.mivo.deferred);
  const deferHint = findings.some((finding) => /^\s*\[P[12]\]/.test(finding.body)) ? '本 PR 修不了的 P1/P2 可以转 issue 跟进,做法见报告。' : '';
  const conclusionCheck = { conclusion: 'failure', title: `发现 ${findings.length} 条 P0/P1/P2`,
    summary: `档位 ${state.tier}。问题已在 PR 上开 review thread,修复并 resolve 后自动重审。${deferHint}${deferredSummary ? `另有 ${deferredSummary.text},不阻断。` : ''}` };
  if (input.mode === 'dry-run') {
    result.reason += '(dry-run:没有写入 GitHub)';
    return;
  }
  if (reusedReview) {
    result.threadUrls = reusedReview.threadUrls;
    result.mivo.review = reusedReview.review;
    removeMergeReady(state, result);
    result.mivo.checkRun = completeCheckRun(input, state.checkRunId, conclusionCheck);
    return;
  }
  const commentsFile = join(WORK, 'comments.json');
  writeJson(commentsFile, findings);
  const args = [String(input.pr), '--lock-token', state.lockToken, '--expected-head', input.head,
    '--expected-authority-digest', state.authorityDigest, '--body-file', reportFile, '--comments-file', commentsFile];
  if (state.context.viewerIsAuthor) args.push('--comment-only');
  const posted = runScript('request-changes-reviewed-pr.mjs', args, { cwd: REPO_DIR, env: scriptEnv(), timeoutMs: 180_000 });
  if (posted.submitted) {
    result.threadUrls = posted.threadUrls ?? [];
    result.mivo.review = { id: posted.reviewId, url: posted.reviewUrl, action: posted.action };
    removeMergeReady(state, result);
    result.mivo.checkRun = completeCheckRun(input, state.checkRunId, conclusionCheck);
    // alreadySubmitted=true 是命中同 head 旧 review(本轮没有新写),缺字段按保守处理:都不算本轮新发布,不触发修复说明回复。
    return posted.ok === true && posted.reviewId && posted.alreadySubmitted === false ? { published: true, kind: 'review', id: posted.reviewId } : null;
  }
  const reason = posted.reason || posted.error || 'Request Changes 未提交';
  if (/head 已变化|state=/.test(reason)) Object.assign(result, { outcome: 'state-changed', reason: `发布前 PR 已变化:${reason}`, retry: true });
  else Object.assign(result, { outcome: 'error', reason: `问题已审出但发布失败:${reason}`, retry: true, errors: [...result.errors, reason] });
}

async function publishClean(state, result, reportFile) {
  const input = state.input;
  // 只有转 issue 跟进的 P1/P2 时也走这里:不阻断,check 标题和摘要写明条数与 issue 号。
  const deferredSummary = toDeferredSummary(result.mivo.deferred);
  const clean = deferredSummary ? `没有阻断的 P0/P1/P2;${deferredSummary.text},不阻断本 PR` : '没有 P0/P1/P2';
  if (input.mode === 'dry-run') {
    Object.assign(result, { outcome: 'approval', reason: `审查通过,${clean}(dry-run:没有写入 GitHub)`,
      approval: { status: 'blocked', code: 'dry-run', reason: 'dry-run 只审查,不写入 GitHub' } });
    return;
  }
  if (profile.mergeReadyLabel) {
    const live = runScript('context.mjs', [String(input.pr), '--lock-token', state.lockToken, '--cached-context', state.context.file],
      { cwd: REPO_DIR, env: scriptEnv(), timeoutMs: 300_000 });
    if (!live.ok || live.meta?.state !== 'OPEN' || live.meta?.isDraft || live.meta?.headRefOid !== input.head ||
        live.meta?.baseRefOid !== input.base || live.meta?.baseRefName !== state.context.baseRefName || !live.signoff) {
      return failReview(state, result, '发布前无法复核当前 PR 和维护者确认状态:' + (live.error ?? 'PR 已变化'));
    }
    if (live.signoff?.blocking || live.signoff?.triggers?.some((trigger) => trigger.waitingForAuthor)) {
      return await publishAdvisory(state, result, reportFile, { blockers: ['维护者确认未通过'], signoffBlocked: true });
    }
  }
  const finishFile = join(OUT, 'finish.json');
  const finish = runScript('finish-reviewed-pr.mjs', [String(input.pr), '--mode', 'review-only', '--review-clean',
    '--lock-token', state.lockToken, '--expected-head', input.head, '--expected-authority-digest', state.authorityDigest,
    '--expected-base', input.base, '--expected-base-ref', state.context.baseRefName, '--method', 'squash',
    '--body-file', reportFile, '--run-id', input.roundId, '--result-file', finishFile], { cwd: REPO_DIR, env: scriptEnv(), timeoutMs: 600_000 });
  const receipt = existsSync(finishFile) ? readJson(finishFile, null) : null;
  result.approval = receipt?.approval ?? finish.approval ?? { status: 'pending', code: 'approval-result-unverified', reason: finish.error || 'finish 没有回执' };
  if (receipt?.retry || finish.retry) result.retry = true;
  const check = { conclusion: 'success', title: deferredSummary ? `审查通过(${state.tier}),${deferredSummary.count} 条 P1/P2 已转 issue` : `审查通过(${state.tier})`,
    summary: `${clean}。${state.scope.reason}` };
  if (receipt?.stage === 'reviewed-only' && result.approval.status === 'verified') {
    Object.assign(result, { outcome: 'review-only', reason: `审查通过,已 Approve${deferredSummary ? `(${deferredSummary.text})` : ''};review-only 不执行合并,由维护者手动合并` });
    // 挂标签前按 finish 带回的实时 preMerge 复核 CI / 讨论 / 冲突:finish 对 review-only 无条件返回 reviewed-only,canMerge 只是附带信息。
    attachMergeReady(state, result, toMergeReadyGateBlockers(receipt.preMerge));
    recordCodeScan(result, receipt.preMerge);
    result.mivo.checkRun = completeCheckRun(input, state.checkRunId, check);
    // 只有这一轮新提交、已核验的 Approve 才算本轮结论已发布;已有的 Approve / 恢复旧写入不算。
    const fresh = receipt.approvalResult;
    return fresh?.ok === true && fresh.approved === true && fresh.alreadyApproved === false && fresh.reconciled === false
      ? { published: true, kind: 'approval', id: result.approval.reviewId ?? fresh.approval?.reviewId ?? 'approve' } : null;
  }
  if (receipt?.stage === 'reviewed-only' && result.approval.status === 'exempt') {
    recordCodeScan(result, receipt.preMerge);
    const gates = toMergeReadyGateBlockers(receipt.preMerge);
    if (gates.blockers.length) {
      return await publishAdvisory(state, result, reportFile, { blockers: gates.blockers.map((blocker) => blocker.reason), retry: gates.retry });
    }
    const comment = postReportComment(state, reportFile);
    Object.assign(result, {
      outcome: 'review-only',
      reason: `维护者作者免独立 Approve，review-only 不合并${deferredSummary ? `(${deferredSummary.text})` : ''}`,
    });
    result.mivo.reportComment = comment;
    if (!comment.ok) {
      result.errors.push(`报告评论发布失败:${comment.error}`);
      result.retry = true;
      return;
    }
    attachMergeReady(state, result, gates);
    result.mivo.checkRun = completeCheckRun(input, state.checkRunId, check);
    return commentReceipt(comment);
  }
  if (result.approval.status === 'blocked' && result.approval.code === 'independent-approval-required' && state.context.viewerIsAuthor) {
    // 旧回执/非维护者作者自审兼容:不能自批,改用 COMMENT 发报告。维护者作者现行路径是 exempt,不再走这里。
    // approval.code 只是第一个拦截项;「除了不能自批其它全部通过」才能挂标签、写 success。
    // 还有未 resolve 的讨论等别的拦截时,与「送审但不放行」一致(2026-10-17 #1081)。
    const self = toAuthorSelfApproval((receipt ?? finish)?.approvalResult);
    if (!self.authorOnly) {
      return await publishAdvisory(state, result, reportFile, { blockers: self.others.map((other) => other.reason), retry: self.retry });
    }
    // approve 脚本当场读的只有身份、权限、head/base、讨论和 review,不含 CI、冲突:prepare 之后才变坏的这里补跑 pre-merge-check 复核。
    // 必须先于发报告评论——评论带干净报告标记,盯梢会当成放行。
    const preMerge = runPreMerge(state);
    recordCodeScan(result, preMerge);
    const gates = toMergeReadyGateBlockers(preMerge);
    if (gates.blockers.length) {
      return await publishAdvisory(state, result, reportFile, { blockers: gates.blockers.map((blocker) => blocker.reason), retry: gates.retry });
    }
    const comment = postReportComment(state, reportFile);
    Object.assign(result, { outcome: 'approval', reason: `审查通过,${clean};作者是审查账号本人,以评论发布报告,需另一位维护者 Approve` });
    result.mivo.reportComment = comment;
    if (comment.ok) {
      addMergeReady(state, result);
      result.mivo.checkRun = completeCheckRun(input, state.checkRunId, check);
      return commentReceipt(comment);
    }
    result.errors.push(`报告评论发布失败:${comment.error}`);
    result.retry = true;
    return null;
  }
  if (result.approval.status === 'pending') {
    Object.assign(result, { outcome: 'approval-pending', reason: `审查通过,Approve 尚待确认:${result.approval.reason}`, retry: true });
    return;
  }
  if (result.approval.status === 'blocked') {
    const headMoved = /head-changed|base-changed|state-changed/.test(result.approval.code ?? '');
    Object.assign(result, headMoved
      ? { outcome: 'state-changed', reason: `发布前 PR 已变化:${result.approval.reason}`, retry: true }
      : { outcome: 'approval', reason: `审查通过,但 Approve 被拦:${result.approval.reason}` });
    if (!headMoved && !profile.mergeReadyLabel) result.mivo.checkRun = completeCheckRun(input, state.checkRunId, check);
    return;
  }
  Object.assign(result, { outcome: 'error', reason: `guarded finish 未完成:${receipt?.reason || finish.error || '未知'}`, retry: true });
}

// 代码没有 P0/P1/P2,但还有前置门没过(缺界面证据、机器人 thread 没 resolve):以评论发报告,不 Approve、
// 不挂 review:merge-ready,check 留在进行中。补齐后下一轮重审(同 head 走复用)才放行。
// reviewClean 记 false:Mini 不把这个 head 当成审查通过,也不会为补 Approve 反复派发。
// blockers:判门之外、发布时才发现的拦截项原文(作者是审查账号时 approve 回执里的其它失败项),与 pendingGates 并列写进待办;
// retry:其中有读取不确定的项,下一轮重读。
async function publishAdvisory(state, result, reportFile, { blockers = [], retry = false, signoffBlocked = false } = {}) {
  const input = state.input;
  const pendingGates = state.pendingGates ?? [];
  const pending = [...pendingGates.map((gate) => gate === 'handoff'
    ? PENDING_GATE_TEXT.handoff.replace(LEGACY_PROFILE.paths.handoffDir, profile.paths.handoffDir)
    : PENDING_GATE_TEXT[gate] ?? gate), ...blockers];
  // threads-unresolved 表示「前置门没过、没进审查」,轮次汇总会拒绝它带 enteredReview;只剩机器人 thread 记 merge-blocked。
  const outcome = pendingGates.includes('ui-evidence') || pendingGates.includes('handoff') ? 'format' : 'merge-blocked';
  const why = pending.join(';');
  Object.assign(result, { outcome, reviewClean: false, reason: `代码审查没有 P0/P1/P2,但还不能放行:${why}` });
  result.approval = { status: 'blocked', code: 'gates-pending', reason: why };
  result.mivo.advisory = { pendingGates, ...(blockers.length ? { blockers } : {}) };
  if (retry) result.retry = true;
  if (input.mode === 'dry-run') { result.reason += '(dry-run:没有写入 GitHub)'; return; }
  const banner = [
    `> **代码审查没有发现 P0/P1/P2,但这个 PR 还不能放行**:${why}。`,
    signoffBlocked ? '> 请仓库 admin 在 GitHub 确认 issue 或对应 Slack 讨论回复「同意放行」，再由审查机复核。' : blockers.length
      ? '> 补齐后审查机会自动重审(代码没变时直接沿用这次的结论);作者是审查账号本人,不能自批,放行仍需另一位维护者 Approve。'
      : '> 补齐后审查机会自动重审;代码没变时直接沿用这次的结论并 Approve。',
    '',
  ].join('\n');
  const comment = postReportComment(state, reportFile, { marker: `<!-- mivo-review:advisory head=${input.head} -->`, prefix: banner });
  result.mivo.reportComment = comment;
  if (!comment.ok) {
    result.errors.push(`报告评论发布失败:${comment.error}`);
    result.retry = true;
    return;
  }
  removeMergeReady(state, result);
  result.mivo.checkRun = completeCheckRun(input, state.checkRunId, { conclusion: null,
    title: `代码审查没有 P0/P1/P2(${state.tier}),等补齐后放行`, summary: `${why}。${state.scope.reason}` });
  return commentReceipt(comment);
}

// 本轮新发的报告评论才算「结论已发布」;按 head 标记去重的评论没有绑定本轮正文,不算。
function commentReceipt(comment) {
  return comment?.ok === true && comment.deduplicated !== true && comment.id ? { published: true, kind: 'comment', id: comment.id } : null;
}

// ── 已修旧 thread 回复说明(#115;#185 起只回复、不关闭,关闭交给 Mini 盯梢)────────────────────
// 本轮报出 / 分类 / 裁定过的 key 全集;分类被截断、缺 key 时返回 complete=false,调用方不得据此回复「已修复」。
function resolutionExcludedKeys({ checked, findings, deferred, preexisting, lateFindings = [], ruledKept, adjudicatedKept = [], verifierOverruled, rulings }) {
  const items = [...(checked.findings ?? []), ...findings, ...deferred, ...preexisting, ...lateFindings, ...ruledKept, ...adjudicatedKept, ...verifierOverruled, ...(rulings ?? [])];
  const keys = new Set();
  let complete = !Object.values(checked.truncated ?? {}).some(Boolean);
  for (const item of items) {
    if (/^[0-9a-f]{12}$/.test(String(item?.key ?? ''))) keys.add(item.key);
    else if (item && !(rulings ?? []).includes(item)) complete = false; // 裁定条目可以没有 key(老 thread),其余条目缺 key 就不能确认集合完整
  }
  return { keys: [...keys], complete };
}

const RESOLVE_RUNNER = fileURLToPath(new URL('../lib/resolve-fixed-threads.mjs', import.meta.url));

// 只在旧 thread 里留一条带 thread-fixed 标记的回复,不 resolve:thread 没关之前放行判断照旧,本函数不改它。
// 失败只记 warning:不写 errors、不改 outcome / retry / reviewClean / approval / check。
function resolveFixedFindingThreads(state, result, ctx, { receipt, resolutionKeys }) {
  const input = state.input;
  try {
    if (input.mode !== 'live' || !receipt?.published || !resolutionKeys || state.scope.mode === 'reuse') return;
    if (result.errors.length > 0 || !['findings', 'review-only', 'approval', 'merge-blocked', 'format'].includes(result.outcome)) return;
    const reviewer = ctx.approvalPolicy?.viewer ?? state.context.viewer;
    const round = { mode: input.mode, reviewed: result.reviewed === true, reportComplete: result.mivo.reportComplete === true,
      outcome: result.outcome, scopeMode: state.scope.mode, finalFullOutcome: result.mivo.finalFull?.outcome ?? state.finalFull?.outcome ?? null,
      sourceComplete: resolutionKeys.complete, published: true };
    const excludedKeys = resolutionKeys.keys;
    // 先用 prepare 快照预筛:没有旧 thread 候选就不起子进程、不访问网络。
    const pre = buildThreadResolutionPlan({ round, head: input.head, reviewer, reviewerIdentity: ctx.reviewerIdentity, runUrl: input.runUrl, reviewedThreads: ctx.history?.reviewThreads ?? [],
      liveThreads: ctx.history?.reviewThreads ?? [], threadsVerified: true, excludedKeys, maintainers: [] });
    if (!pre.threads.length) return;
    const request = { binding: { targetRepo: input.targetRepo, pr: input.pr, head: input.head, base: input.base, baseRefName: state.context.baseRefName,
      reviewer, reviewerIdentity: ctx.reviewerIdentity, lockToken: state.lockToken, authorityDigest: state.authorityDigest, runUrl: input.runUrl, mode: input.mode },
    round, contextFile: state.context.file, excludedKeys };
    const out = runScript(RESOLVE_RUNNER, [], { cwd: REPO_DIR, env: scriptEnv(), input: JSON.stringify(request), timeoutMs: 190_000 });
    result.mivo.threadResolution = out.ok === true ? { status: out.status, skippedReason: out.skippedReason, plannedCount: out.plannedCount,
      repliedCount: out.repliedCount, items: out.items } : { status: 'failed', error: scrubSecrets(String(out.error ?? '').slice(0, 300)).text };
    if (out.ok !== true) result.warnings.push(`旧 thread 修复说明回复没有完成:${result.mivo.threadResolution.error}`);
    for (const warning of out.warnings ?? []) result.warnings.push(scrubSecrets(String(warning).slice(0, 300)).text);
  } catch (error) {
    result.warnings.push(`旧 thread 修复说明回复异常:${scrubSecrets(String(error?.message ?? error).slice(0, 300)).text}`);
  }
}

function postReportComment(state, reportFile, { marker = `<!-- mivo-review:report head=${state.input.head} -->`, prefix = '' } = {}) {
  const input = state.input;
  const existing = run('gh', ['api', '--paginate', '--slurp', `repos/${input.targetRepo}/pulls/${input.pr}/reviews?per_page=100`], { cwd: REPO_DIR, allowFail: true });
  if (existing.ok && JSON.parse(existing.stdout).flat().some((r) => String(r.body ?? '').includes(marker))) return { ok: true, deduplicated: true };
  const body = `${prefix}${readFileSync(reportFile, 'utf8').trim()}\n\n${marker}`;
  const r = recordedPrWrite(state, ['api', '--method', 'POST', `repos/${input.targetRepo}/pulls/${input.pr}/reviews`, '--input', '-'],
    { cwd: REPO_DIR, input: JSON.stringify({ event: 'COMMENT', commit_id: input.head, body }), allowFail: true });
  return r.ok ? { ok: true, id: JSON.parse(r.stdout).id } : { ok: false, error: r.stderr.trim().slice(0, 300) };
}

// 实时门禁复核通过才挂 review:merge-ready;没过就不挂、摘掉已有的(门禁恢复后 Mini 重新送审,同 head 沿用结论再加回)。
function attachMergeReady(state, result, gates) {
  if (gates.blockers.length === 0) return addMergeReady(state, result);
  removeMergeReady(state, result);
  const label = profile.mergeReadyLabel ?? MERGE_READY_LABEL;
  if (ownsLabel(profile, label)) {
    result.mivo.labelWithheld = gates.blockers;
    result.warnings.push(`${label} 没挂(挂标前门禁复核未过):${gates.blockers.map((blocker) => blocker.reason).join(';')}`);
  }
  if (gates.retry) result.retry = true;
}

// 代码扫描门的三态随结果回传:Mini 用它做唤醒基线。CodeQL 在 success / neutral 之间变化不改 PR 指纹(ci 是聚合状态,
// 别的门一直 BLOCKED 时 mergeStateStatus 也不动),没有它已挂的标签不会被摘,修好 CodeQL 的 PR 也停在原地。规则不要求时不记。
function recordCodeScan(result, preMerge) {
  const watch = toCodeScanWatch(preMerge);
  if (watch) result.mivo.codeScan = watch;
}

// 跑一次 pre-merge-check(只读),拿 CI / 讨论 / 冲突的实时状态;参数与 finish 内部那次一致。脚本崩溃或没有 JSON 返回 {ok:false,error}。
function runPreMerge(state) {
  const input = state.input;
  return runScript('pre-merge-check.mjs', [String(input.pr), '--lock-token', state.lockToken, '--expected-head', input.head,
    '--expected-authority-digest', state.authorityDigest, '--expected-base', input.base, '--expected-base-ref', state.context.baseRefName],
  { cwd: REPO_DIR, env: scriptEnv(), timeoutMs: 180_000 });
}

function addMergeReady(state, result) {
  const label = profile.mergeReadyLabel ?? MERGE_READY_LABEL;
  if (!ownsLabel(profile, label)) return;
  const input = state.input;
  if (profile.mergeReadyLabel && (process.env.REVIEW_PR_VIEWER_LOGIN?.toLowerCase() !== 'praisebuild[bot]' || !process.env.GH_TOKEN)) {
    result.warnings.push(label + ' 未挂：缺少 PraiseBuild 发布身份');
    result.retry = true;
    return;
  }
  run('gh', ['api', '--method', 'POST', `repos/${input.targetRepo}/labels`, '-f', `name=${label}`, '-f', 'color=0E8A16',
    '-f', 'description=Mivo 自动审查:当前 head 审查通过'], { cwd: REPO_DIR, allowFail: true });
  const beforeObservedAt = Date.now();
  const meta = JSON.parse(gh(['api', `repos/${input.targetRepo}/pulls/${input.pr}`]).stdout);
  if (meta.head?.sha !== input.head || (profile.mergeReadyLabel && (meta.draft || meta.state !== 'open'))) {
    result.warnings.push(profile.mergeReadyLabel ? '加 ' + label + ' 前 head 或 PR 状态已变化,不加标签' : '加 review:merge-ready 前 head 已变化,不加标签');
    return;
  }
  // 已有就不再 POST:重复加同一个标签不留事件,但会刷新 PR 的 updatedAt,下一轮指纹就变了,会一直重审。
  if (!(meta.labels ?? []).some((entry) => entry?.name === label)) {
    const r = recordedPrWrite(state, ['api', '--method', 'POST', `repos/${input.targetRepo}/issues/${input.pr}/labels`, '-f', `labels[]=${label}`], { cwd: REPO_DIR, allowFail: true }, { beforeUpdatedAt: meta.updated_at ?? null, beforeObservedAt });
    if (!r.ok) {
      result.warnings.push(`${label} 标签没加上:${r.stderr.trim().slice(0, 200)}`);
      if (profile.mergeReadyLabel) result.retry = true;
      return;
    }
    if (profile.mergeReadyLabel) {
      const after = gh(['api', `repos/${input.targetRepo}/pulls/${input.pr}`], { allowFail: true });
      let current;
      try { current = after.ok ? JSON.parse(after.stdout) : null; } catch { current = null; }
      if (current?.head?.sha !== input.head || current?.draft || current?.state !== 'open') {
        result.warnings.push(label + ' 挂标后无法确认仍是当前提交，撤回标签');
        removeMergeReady(state, result, { justAdded: true });
        result.retry = true;
        return;
      }
    }
  }
  if (profile.mergeReadyLabel) result.mivo.mergeReadyHead = input.head;
}

function removeMergeReady(state, result, { justAdded = false } = {}) {
  const label = profile.mergeReadyLabel ?? MERGE_READY_LABEL;
  if (!ownsLabel(profile, label)) return;
  const input = state.input;
  if (profile.mergeReadyLabel && (process.env.REVIEW_PR_VIEWER_LOGIN?.toLowerCase() !== 'praisebuild[bot]' || !process.env.GH_TOKEN)) {
    result.warnings.push(label + ' 未摘：缺少 PraiseBuild 发布身份');
    result.retry = true;
    return;
  }
  if (profile.mergeReadyLabel && !justAdded) {
    const current = gh(['api', `repos/${input.targetRepo}/pulls/${input.pr}`], { allowFail: true });
    let meta;
    try { meta = current.ok ? JSON.parse(current.stdout) : null; } catch { meta = null; }
    if (!meta?.head?.sha) {
      result.warnings.push(label + ' 未摘：当前提交读不到');
      result.retry = true;
      return;
    }
    if (meta.head.sha !== input.head || !meta.labels?.some((entry) => entry?.name === label)) return;
  }
  const r = recordedPrWrite(state, ['api', '--method', 'DELETE', `repos/${input.targetRepo}/issues/${input.pr}/labels/${encodeURIComponent(label)}`], { cwd: REPO_DIR, allowFail: true });
  if (!r.ok && !/404|Label does not exist/i.test(r.stderr)) {
    result.warnings.push(`${label} 标签没摘掉:${r.stderr.trim().slice(0, 200)}`);
    if (profile.mergeReadyLabel) result.retry = true;
  }
}

function failReview(state, result, reason, { quota = false } = {}) {
  const input = state.input;
  Object.assign(result, { outcome: 'error', reason, retry: true, enteredReview: true, reviewed: false });
  result.errors.push(reason);
  result.mivo.quota = quota;
  if (profile.mergeReadyLabel && input.mode === 'live') removeMergeReady(state, result);
  // 收口已开始但没有拿到合法答卷:带上收口未完成的记录,Mini 在同一 head 上直接派全量,不回到增量。
  if (state.finalFull?.outcome === 'error') Object.assign(result.mivo, { finalFull: state.finalFull, finalFullContext: state.finalFullContext });
  const final = input.attempt >= 2;
  result.mivo.checkRun = completeCheckRun(input, state.checkRunId, final
    ? { conclusion: 'failure', title: '审查两次未完成,需要人工处理', summary: reason }
    : { conclusion: null, title: '审查未完成,下一轮重试', summary: reason });
  return writeResult(result);
}

// 上模型前窗口关了或工具链不健康:本轮推迟,不算失败;check 保持「审查中」并写明原因,下一轮重审覆盖。
function holdReview(state, result, hold) {
  Object.assign(result, { outcome: 'error', reason: hold.reason, retry: true, enteredReview: false, reviewed: false });
  result.mivo.health = hold.health;
  result.mivo.checkRun = completeCheckRun(state.input, state.checkRunId, { conclusion: null, title: '审查推迟', summary: hold.reason });
  return writeResult(result);
}

// prepare 在写下状态之前就失败时,仍按 pr-worker 第 6 节交一份 error 终态,前置审查才能收尾。
function writeBareError(reason) {
  const env = process.env;
  const result = {
    runId: String(env.INPUT_ROUND_ID ?? ''), mode: 'review-only', pr: Number(env.INPUT_PR), head: String(env.INPUT_HEAD_SHA ?? ''),
    base: String(env.INPUT_BASE_SHA ?? ''), enteredReview: false, reviewed: false, reviewClean: false, merged: false,
    outcome: 'error', reason, threadUrls: [], errors: [reason], warnings: [], retry: true,
    mivo: { targetRepo: String(env.INPUT_TARGET_REPO ?? ''), serverMode: String(env.INPUT_MODE ?? ''), runId: env.GITHUB_RUN_ID || '', findings: [], deferred: [], reportComplete: false },
  };
  mkdirSync(OUT, { recursive: true });
  return writeResult(result);
}

function recordedPrWrite(state, args, options, observation) {
  if (observation === undefined) {
    const beforeObservedAt = Date.now();
    try {
      const read = gh(['api', `repos/${state.input.targetRepo}/pulls/${state.input.pr}`], { allowFail: true });
      const meta = read.ok ? JSON.parse(read.stdout) : null;
      observation = { beforeUpdatedAt: meta?.head?.sha === state.input.head ? meta.updated_at : null, beforeObservedAt };
    } catch { observation = { beforeUpdatedAt: null, beforeObservedAt }; }
  }
  const startedAt = Date.now();
  const response = run('gh', args, options);
  recordSelfWrite({ directory: join(WORK, 'self-writes'), repo: state.input.targetRepo,
    pr: state.input.pr, head: state.input.head, scope: state.lockToken, ...observation,
    args, result: response, startedAt, finishedAt: Date.now() });
  return response;
}

function writeResult(result) {
  result.mivo.completedAt = nowIso();
  const state = readJson(STATE_FILE, null);
  result.selfWriteReceipts = readSelfWrites({ directory: join(WORK, 'self-writes'),
    repo: result.mivo.targetRepo, pr: result.pr, head: result.head, scope: state?.lockToken });
  if (!result.reason) result.reason = result.outcome;
  const ghRoute = summarizeRouteLog(ROUTE_LOG);
  if (ghRoute) result.mivo.ghRoute = ghRoute;
  writeJson(join(OUT, 'result.json'), result);
  console.log(JSON.stringify({ ok: true, pr: result.pr, outcome: result.outcome, reason: result.reason, reviewClean: result.reviewClean }));
  return result;
}

// ── 入口 ───────────────────────────────────────────────────────────────────
const phase = process.argv[2];
async function main() {
  if (!WORK) { console.error('缺少 MIVO_REVIEW_WORK'); return 2; }
  const phases = { prepare, deps, codex, publish };
  if (!phases[phase]) { console.error(`用法: review.mjs <${Object.keys(phases).join('|')}>`); return 2; }
  if (phase !== 'publish' || existsSync(STATE_FILE)) {
    try {
      const targetRepo = phase === 'prepare' ? process.env.INPUT_TARGET_REPO : loadState().input.targetRepo;
      profile = loadRepoProfile(targetRepo, { rulesFile: process.env.MIVO_REVIEW_RULES_FILE, featuresFile: process.env.MIVO_REVIEW_FEATURES_FILE });
    } catch (error) {
      console.error(`[review ${phase}] ${error.message}`);
      return 1;
    }
  }
  try {
    await phases[phase]();
  } catch (error) {
    console.error(`[review ${phase}] ${error.message}`);
    // prepare/deps/codex 的异常都落进 state,由 publish 统一产出结果;publish 自己的异常写 error 结果。
    if (phase !== 'publish' && existsSync(STATE_FILE)) {
      const state = readJson(STATE_FILE, null);
      if (state && state.phase !== 'done-early') finishEarly(state, 'error', `${phase} 异常:${error.message}`, true);
    }
    return phase === 'publish' ? 1 : 0;
  }
}

process.exitCode = await main() ?? 0;
