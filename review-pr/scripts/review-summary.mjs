#!/usr/bin/env node
// Stable, host-independent summary for the review-pr-auto Feishu card.
// The caller supplies explicit per-PR review/merge outcomes; this module only
// normalizes, validates, and renders them. It never reads GitHub or performs writes.

import { OUTCOMES } from './review-round.mjs';
import { formatLocalDisplay, formatLocalIso } from './local-time.mjs';
const MODES = new Set(['auto', 'review-only']);
const FINDING_SEVERITIES = new Set(['P0', 'P1', 'P2', 'P3']);
const BLOCKING_SEVERITIES = new Set(['P0', 'P1', 'P2']);
// mivo/config/severity.md:pre-existing 的 P1/P2 单列不阻断,P0 仍阻断。
const PRE_EXISTING_BLOCKING = new Set(['P0']);
// 有待核实项时只保留这些明确的「不通过」结论;其余(含缺省和任何通过写法)一律改为 inconclusive。
const NON_PASS_OUTCOMES = new Set(['changes-requested', 'request-changes', 'failed', 'fail', 'error', 'blocked', 'inconclusive']);
const FINDING_STATUSES = new Set([
  'confirmed', 'rejected', 'pre-existing', 'out-of-scope', 'insufficient-evidence',
]);
const STATUS_ALIASES = new Map([
  ['refuted', 'rejected'],
  ['downgraded', 'confirmed'],
  ['unknown', 'insufficient-evidence'],
]);
const REQUIRED_FINDING_FIELDS = [
  ['trigger', '触发条件'],
  ['behavior', '错误行为'],
  ['impact', '实际影响'],
  ['evidence', '证据'],
  ['origin', 'origin'],
];

const text = (value, fallback = '') => {
  const s = value == null ? '' : String(value).replace(/[\r\n]+/g, ' ').trim();
  return s || fallback;
};

function prNumber(item) {
  const n = Number(item?.pr ?? item?.number);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizePr(item, fallbackReason = '') {
  const pr = prNumber(item);
  if (pr == null) return null;
  return {
    pr,
    title: text(item?.title, ''),
    url: text(item?.url, ''),
    head: text(item?.head, text(item?.headRefOid, '')),
    reason: text(item?.reason, fallbackReason),
    stage: text(item?.stage, ''),
    method: text(item?.method, ''),
    ...(item?.outcome ? { outcome: text(item.outcome) } : {}),
    ...(item?.fixHandoff ? { fixHandoff: { status: text(item.fixHandoff.status),
      sessionId: text(item.fixHandoff.sessionId), reason: text(item.fixHandoff.reason) } } : {}),
  };
}

function normalizeList(list, fallbackReason = '') {
  if (!Array.isArray(list)) return [];
  const byPr = new Map();
  for (const item of list) {
    if (typeof item === 'string') continue;
    const normalized = normalizePr(item, fallbackReason);
    if (!normalized) continue;
    const previous = byPr.get(normalized.pr);
    byPr.set(normalized.pr, {
      ...previous,
      ...normalized,
      title: normalized.title || previous?.title || '',
      url: normalized.url || previous?.url || '',
      head: normalized.head || previous?.head || '',
      reason: normalized.reason || previous?.reason || fallbackReason,
      stage: normalized.stage || previous?.stage || '',
      method: normalized.method || previous?.method || '',
    });
  }
  return [...byPr.values()].sort((a, b) => a.pr - b.pr);
}

function firstArray(...values) {
  return values.find(Array.isArray) ?? [];
}

function normalizeFindingStatus(value) {
  const status = text(value).toLowerCase();
  if (STATUS_ALIASES.has(status)) return STATUS_ALIASES.get(status);
  return FINDING_STATUSES.has(status) ? status : '';
}

function findingKey(item, index) {
  const explicit = text(item?.id ?? item?.findingId ?? item?.key);
  const pr = prNumber(item);
  const prefix = pr ? `#${pr} ` : '';
  if (explicit) return { key: `${prefix}${explicit}`, explicit: true };
  const path = text(item?.path);
  const line = Number.isSafeInteger(item?.line) ? item.line : '';
  return { key: `${prefix}${path ? `${path}:${line}` : `finding-${index + 1}`}`, explicit: false };
}

function normalizeFinding(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const severity = text(item.severity ?? item.level).toUpperCase();
  const reportedStatus = normalizeFindingStatus(item.status ?? item.verdict);
  const fields = {
    trigger: text(item.trigger ?? item.triggerCondition),
    behavior: text(item.behavior ?? item.errorBehavior),
    impact: text(item.impact),
    evidence: text(item.evidence),
    origin: text(item.origin),
  };
  const severityKnown = FINDING_SEVERITIES.has(severity);
  const status = reportedStatus || (item.confirmed === true ? 'confirmed' : 'insufficient-evidence');
  // 必填字段按状态区分(mivo/config/severity.md):confirmed / pre-existing 的 P0-P2 支撑阻断等级,四段证据
  // 加 origin 都要;rejected / out-of-scope 只要可复核证据——缺了证据,「已推翻」「范围外」这个归类本身就不成立。
  // P3 不报,不要求字段。
  const gradesBlocking = status === 'confirmed' || status === 'pre-existing';
  const requiredFields = !(BLOCKING_SEVERITIES.has(severity) || !severityKnown) ? []
    : gradesBlocking ? REQUIRED_FINDING_FIELDS
      : ['rejected', 'out-of-scope'].includes(status) ? REQUIRED_FINDING_FIELDS.filter(([key]) => key === 'evidence') : [];
  const missingFields = requiredFields
    .filter(([key]) => !fields[key])
    .map(([, label]) => label);
  const evidenceIncomplete = missingFields.length > 0;
  // 严重度写错或缺失时无法定级(可能是 P0):只在严重度决定是否阻断的状态(confirmed、pre-existing)
  // 转待核实,不得静默判 pass;out-of-scope 按 severity.md 无条件不阻断,rejected 已推翻,二者保持原状态。
  const severityUnknown = !severityKnown && gradesBlocking;
  const effectiveStatus = evidenceIncomplete || severityUnknown ? 'insufficient-evidence' : status;
  const autoReason = severityUnknown
    ? `严重度不是 P0-P3：${severity || '缺失'}`
    : evidenceIncomplete ? `缺少必填字段：${missingFields.join('、')}` : '';
  const reason = text(item.reason, autoReason);
  const key = findingKey(item, index);
  const blocking = BLOCKING_SEVERITIES.has(severity) && (effectiveStatus === 'confirmed'
    || (effectiveStatus === 'pre-existing' && PRE_EXISTING_BLOCKING.has(severity)));
  return {
    id: key.key,
    explicitId: key.explicit,
    ...(prNumber(item) ? { pr: prNumber(item) } : {}),
    severity,
    status: effectiveStatus,
    ...(effectiveStatus !== status ? { reportedStatus: status } : {}),
    path: text(item.path),
    ...(Number.isSafeInteger(item.line) ? { line: item.line } : {}),
    ...fields,
    reason,
    blocking,
    missingFields,
  };
}

function normalizeFindings(list) {
  if (!Array.isArray(list)) return [];
  const byId = new Map();
  const explicitIds = new Set();
  list.forEach((item, index) => {
    const normalized = normalizeFinding(item, index);
    if (!normalized || !normalized.id) return;
    const { explicitId, ...finding } = normalized;
    // 只有两条都显式给了同一 id 才视为同一条(后者更新前者);其余撞车(位置键之间、显式 id 撞位置键)
    // 都编号区分,不吞掉独立 finding。
    if (byId.has(finding.id) && !(explicitId && explicitIds.has(finding.id))) {
      let n = 2;
      while (byId.has(`${finding.id}#${n}`)) n += 1;
      finding.id = `${finding.id}#${n}`;
    }
    if (explicitId) explicitIds.add(finding.id);
    byId.set(finding.id, finding);
  });
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function findingGroups(findings) {
  const groups = {
    items: findings,
    confirmed: findings.filter((finding) => finding.status === 'confirmed'),
    rejected: findings.filter((finding) => finding.status === 'rejected'),
    preExisting: findings.filter((finding) => finding.status === 'pre-existing'),
    outOfScope: findings.filter((finding) => finding.status === 'out-of-scope'),
    insufficientEvidence: findings.filter((finding) => finding.status === 'insufficient-evidence'),
  };
  groups.blocking = findings.filter((finding) => finding.blocking);
  groups.nonBlocking = findings.filter((finding) => !finding.blocking);
  groups.counts = Object.fromEntries([
    ['confirmed', groups.confirmed.length],
    ['rejected', groups.rejected.length],
    ['pre-existing', groups.preExisting.length],
    ['out-of-scope', groups.outOfScope.length],
    ['insufficient-evidence', groups.insufficientEvidence.length],
    ['blocking', groups.blocking.length],
  ]);
  return groups;
}

/**
 * Normalize the explicit run payload into the stable card data contract.
 * Preferred input shape:
 * {
 *   mode: 'auto'|'review-only',
 *   review: { eligibleCount, entered: [...], notEntered: [...] },
 *   merge: { merged: [...], notMerged: [...] }
 * }
 * Legacy processed/skipped/merged fields remain accepted as a compatibility fallback.
 */
export function buildReviewSummary(input = {}) {
  const mode = MODES.has(input.mode) ? input.mode : (input.reviewOnly ? 'review-only' : 'auto');
  const reviewInput = input.review && typeof input.review === 'object' ? input.review : {};
  const mergeInput = input.merge && typeof input.merge === 'object' ? input.merge : {};
  const scanInput = input.scan && typeof input.scan === 'object' ? input.scan : {};
  const processed = Array.isArray(input.processed) ? input.processed : [];

  const entered = normalizeList(firstArray(
    reviewInput.entered,
    input.enteredReview,
    processed.filter((item) => item?.enteredReview === true || item?.reviewEntered === true || item?.phase === 'review'),
  ));
  const explicitNotEntered = firstArray(
    reviewInput.notEntered,
    input.notEnteredReview,
    input.notEntered,
    processed.filter((item) => item?.enteredReview === false || item?.reviewEntered === false),
  );
  const unchanged = normalizeList(firstArray(
    reviewInput.unchanged,
    input.unchangedReviewPrs,
    scanInput.unchangedReviewPrs,
  ), '代码相对上次成功 review 未变化');
  const notEntered = normalizeList([...explicitNotEntered, ...unchanged], '本轮未进入 review');
  const merged = normalizeList(firstArray(
    mergeInput.merged,
    input.merged,
    processed.filter((item) => item?.merged === true),
  ));
  const notMerged = normalizeList(firstArray(
    mergeInput.notMerged,
    input.notMerged,
    processed.filter((item) => item?.merged === false),
  ), '本轮未合并');
  const candidateDiagnostics = scanInput.candidateDiagnostics ?? input.candidateDiagnostics;
  const findings = normalizeFindings(firstArray(
    input.findings,
    reviewInput.findings,
    input.reviewFindings,
  ));
  const findingSummary = findingGroups(findings);
  const findingValidationErrors = findings
    .filter((finding) => !FINDING_SEVERITIES.has(finding.severity))
    .map((finding) => `${finding.id} 的严重度不是 P0-P3`);
  const requestedOutcome = text(input.overall ?? input.reviewOutcome).toLowerCase();
  // severity.md:insufficient-evidence 继续阻断,不得变成 pass。它不进已确认阻断清单,
  // 但只要存在,结论就不能是任何「通过」写法,也不能缺省。
  const overall = findingSummary.blocking.length > 0
    ? 'changes-requested'
    : findingSummary.insufficientEvidence.length > 0 &&
      !NON_PASS_OUTCOMES.has(requestedOutcome)
      ? 'inconclusive'
      : requestedOutcome;


  const inferredScope = input.reviewScopeCount
    ?? scanInput.totalOpenNonDraft
    ?? (Number(input.totalOpen) >= 0 ? Number(input.totalOpen) - (Number(input.draftSkipped) || 0) : undefined)
    ?? input.candidateCount;
  const eligibleCountRaw = reviewInput.eligibleCount ?? inferredScope;
  const eligibleCount = Number.isInteger(Number(eligibleCountRaw)) && Number(eligibleCountRaw) >= 0
    ? Number(eligibleCountRaw) : entered.length + notEntered.length;
  const enteredCount = entered.length;
  const notEnteredCount = notEntered.length;
  const reviewNumbers = [...entered, ...notEntered].map((p) => p.pr);
  const enteredNumbers = new Set(entered.map((p) => p.pr));
  const mergeNumbers = [...merged, ...notMerged].map((p) => p.pr);
  const coverageComplete = enteredCount + notEnteredCount === eligibleCount && new Set(reviewNumbers).size === eligibleCount;
  const mergeComplete = mergeNumbers.length === eligibleCount && new Set(mergeNumbers).size === eligibleCount &&
    mergeNumbers.every((pr) => reviewNumbers.includes(pr));
  const metric = (value, fallback, label) => {
    const number = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(number) || number < 0) throw new Error(`${label} 必须是非负整数`);
    return number;
  };
  const currentPrCount = metric(scanInput.totalOpen, eligibleCount + (Number(reviewInput.draftCount ?? input.draftSkipped) || 0), '当前 PR 数');
  const candidateCount = metric(scanInput.candidateCount ?? input.candidateCount, enteredCount, '本轮有变化数');
  const enteredNotMergedCount = enteredCount - merged.length;
  // 严重度写错的 finding 已按待核实处理(结论不能是 pass),这里只单列 findingValidationErrors,
  // 不让单条写法错误在 strictCoverage 下拖垮整轮摘要。
  const validationErrors = [];
  if (!coverageComplete) validationErrors.push('审查记录有缺失或进入/跳过重叠');
  if (!mergeComplete) validationErrors.push('合并记录有缺失、重叠或范围不一致');
  if (merged.some((item) => !enteredNumbers.has(item.pr)) || enteredNotMergedCount < 0) {
    validationErrors.push('已合并 PR 必须来自进入 Review 的 PR');
  }
  if (Array.isArray(input.scope) && (input.scope.length !== eligibleCount || reviewNumbers.some((pr) => !input.scope.includes(pr)))) {
    validationErrors.push('结果超出冻结名单范围');
  }
  for (const [provided, actual, label] of [
    [reviewInput.enteredCount, enteredCount, 'enteredCount'], [reviewInput.notEnteredCount, notEnteredCount, 'notEnteredCount'],
    [mergeInput.mergedCount, merged.length, 'mergedCount'], [mergeInput.notMergedCount, notMerged.length, 'notMergedCount'],
  ]) if (provided !== undefined && provided !== actual) validationErrors.push(`${label} 与逐 PR 记录不一致`);
  if (input.strictCoverage && validationErrors.length) throw new Error(validationErrors.join('; '));

  const summary = {
    version: 1,
    runId: text(input.runId, ''),
    mode,
    generatedAt: text(input.generatedAt, formatLocalIso()),
    repo: text(input.repo, ''),
    coverageComplete: coverageComplete && mergeComplete && validationErrors.length === 0,
    validationErrors,
    metrics: { currentPrCount, candidateCount, enteredCount, mergedCount: merged.length, enteredNotMergedCount },
    ...(candidateDiagnostics && typeof candidateDiagnostics === 'object' ? { candidateDiagnostics } : {}),
    review: {
      eligibleCount,
      enteredCount,
      notEnteredCount,
      coverageComplete,
      entered,
      notEntered,
      unchangedCount: Number(reviewInput.unchangedCount ?? input.unchangedCount) || 0,
      draftCount: Number(reviewInput.draftCount ?? input.draftSkipped) || 0,
    },
    merge: {
      mergedCount: merged.length,
      notMergedCount: notMerged.length,
      merged,
      notMerged,
      notMergedGroups: Object.entries(OUTCOMES).filter(([key]) => key !== 'merged').map(([key, label]) => ({
        key, label, items: notMerged.filter((item) => (OUTCOMES[item.outcome] ? item.outcome : 'merge-blocked') === key),
      })).filter((group) => group.items.length),
    },
    findings: findingSummary,
    ...(overall ? { overall } : {}),
    findingValidationErrors,
    policyViolations: mode === 'review-only' && merged.length
      ? [`review-only 模式出现 ${merged.length} 个合并记录`]
      : [],
    errors: normalizeList(firstArray(input.errors, input.failed), '本轮异常'),
    notes: (Array.isArray(input.notes) ? input.notes : []).map((note) => text(note)).filter(Boolean),
  };
  return summary;
}

const escapeMarkdown = (value) => text(value)
  .replaceAll('&', '&amp;')
  .replaceAll('[', '&#91;')
  .replaceAll(']', '&#93;');

function truncate(value, limit) {
  const chars = [...text(value)];
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
}

function mergedLabel(item, titleLimit = Infinity) {
  const title = escapeMarkdown(truncate(item.title || `PR #${item.pr}`, titleLimit));
  const label = `#${item.pr} · ${title}`;
  return item.url ? `[${label}](${item.url})` : label;
}

/** Render the concise human-readable body mirrored by the Feishu card. */
export function formatReviewCard(summary) {
  const s = summary?.version === 1 ? summary : buildReviewSummary(summary);
  const metrics = s.metrics;
  const findingLines = s.findings?.items?.length ? [
    '',
    '### 审查 findings',
    ...(s.overall ? [`结论：${s.overall}`] : []),
    `阻断：${s.findings.blocking.length}`,
    `待核实：${s.findings.insufficientEvidence.length}`,
    `既有：${s.findings.preExisting.length}；范围外：${s.findings.outOfScope.length}；已推翻：${s.findings.rejected.length}`,
    ...s.findings.items.map((finding) => `- ${finding.id} · ${finding.severity || '未知'} · ${finding.status}${finding.reason ? ` · ${finding.reason}` : ''}`),
  ] : [];
  return [
    `PR Review 汇总 · ${s.mode} · ${formatLocalDisplay(s.generatedAt) || '时间未记录'}`,
    s.repo ? `仓库：${s.repo}` : null,
    '',
    `当前 PR：${metrics.currentPrCount}`,
    `本轮有变化：${metrics.candidateCount}`,
    `进入 Review：${metrics.enteredCount}`,
    `本轮已合并：${metrics.mergedCount}`,
    `本轮未合并：${metrics.enteredNotMergedCount}`,
    '',
    '### ✅ 本轮已合并 PR',
    ...(s.merge.merged.length ? s.merge.merged.map((item) => `- ${mergedLabel(item)}`) : ['本轮没有合并 PR']),
    ...findingLines,
  ].filter((line) => line != null).join('\n');
}

function metricColumn(label, value) {
  return {
    tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top',
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `**${value}**\n${label}` } }],
  };
}

function richCard(summary, titleLimit) {
  const metrics = summary.metrics;
  const merged = summary.merge.merged.length
    ? summary.merge.merged.map((item) => mergedLabel(item, titleLimit)).join('\n')
    : '本轮没有合并 PR';
  const findings = summary.findings?.items?.length
    ? [
      ...(summary.overall ? [`结论：${summary.overall}`] : []),
      `阻断：${summary.findings.blocking.length}；待核实：${summary.findings.insufficientEvidence.length}`,
      ...summary.findings.items.map((finding) =>
        `${finding.id} · ${finding.severity || '未知'} · ${finding.status}${finding.reason ? ` · ${finding.reason}` : ''}`),
    ].join('\n')
    : '本轮没有 finding';
  return {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: 'PR Review 汇总' } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `**${escapeMarkdown(summary.repo || '仓库未记录')}**  ·  ${escapeMarkdown(summary.mode)}  ·  ${escapeMarkdown(formatLocalDisplay(summary.generatedAt) || '时间未记录')}` } },
      { tag: 'column_set', flex_mode: 'none', columns: [
        metricColumn('当前 PR', metrics.currentPrCount),
        metricColumn('本轮有变化', metrics.candidateCount),
        metricColumn('进入 Review', metrics.enteredCount),
      ] },
      { tag: 'column_set', flex_mode: 'none', columns: [
        metricColumn('本轮已合并', metrics.mergedCount),
        metricColumn('本轮未合并', metrics.enteredNotMergedCount),
      ] },
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'lark_md', content: '**✅ 本轮已合并 PR**' } },
      { tag: 'div', text: { tag: 'lark_md', content: merged } },
      { tag: 'hr' },
      { tag: 'div', text: { tag: 'lark_md', content: '**审查 findings**' } },
      { tag: 'div', text: { tag: 'lark_md', content: findings } },
    ],
  };
}

// Always return one card. Under byte pressure, shorten titles but never drop a PR number or URL.
export function formatReviewCards(summary, maxBytes = 28_000) {
  const s = summary?.version === 1 ? summary : buildReviewSummary(summary);
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new Error('卡片字节上限必须是正整数');
  const size = (card) => Buffer.byteLength(JSON.stringify(card));
  const fullLimit = Math.max(1, ...s.merge.merged.map((item) => [...text(item.title || `PR #${item.pr}`)].length));
  let card = richCard(s, fullLimit);
  if (size(card) > maxBytes) {
    let low = 1;
    let high = fullLimit;
    let best = null;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = richCard(s, middle);
      if (size(candidate) <= maxBytes) { best = candidate; low = middle + 1; }
      else high = middle - 1;
    }
    if (!best) throw new Error('合并 PR 数量超过单张飞书卡片容量');
    card = best;
  }
  return [{ page: 1, total: 1, card }];
}

if (process.argv[1] && process.argv[1].endsWith('review-summary.mjs')) {
  try {
    const raw = await new Promise((resolve, reject) => {
      let value = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { value += chunk; });
      process.stdin.on('end', () => resolve(value));
      process.stdin.on('error', reject);
    });
    const input = JSON.parse(raw || '{}');
    const summary = buildReviewSummary(input);
    process.stdout.write(JSON.stringify({ ok: true, summary, markdown: formatReviewCard(summary), cards: formatReviewCards(summary) }) + '\n');
  } catch (error) {
    process.stderr.write(`[review-summary] ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
