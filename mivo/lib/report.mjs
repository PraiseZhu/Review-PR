// report.mjs — 校验模型交回的审查结果,并拼出发到 GitHub 的最终报告。纯函数。
// 报告骨架与结论口径照搬 Cindy:## Findings / ## Rule coverage / ## Verification / ## Overall,
// 只报 P0/P1/P2。Mivo 加一行「Mivo 自动审查」区分 PraiseZhu 本人的评论(两者同一账号发出)。
// 作者转 issue 跟进的 P1/P2(见 deferrals.mjs)单列成「已转 issue 跟进的问题」,不阻断、不开 thread。
// 第 2 轮起落在没改动文件上的新 P2(splitLateFindings)单列成「后来发现」,同样不阻断、不开 thread。
// 计划方任务 issue 划定的范围之外的 P1/P2(splitBeyondTask,#244)单列成「任务范围外的问题」,同样不阻断、不开 thread。
import { readFileSync } from 'node:fs';
import { toDeferredSummary } from './deferrals.mjs';
import { normalizeHandoffCoverage } from './handoff.mjs';
import { FINDING_ITEM_SCHEMA, SEVERITIES, normalizeFinding, readHandoffRiskIds, escapeModelText, classifyOrigin, classifyBeyondTask, checkEvidence, renderFindingBody, titleOfBody, toPathKey } from './finding.mjs';
import { matchesScope, isPrScopePattern } from './task-issue.mjs';

export const REPORT_SECTIONS = ['## Findings', '## Rule coverage', '## Verification', '## Overall'];
export const REPORT_HEADER = 'Mivo 自动审查';
export const DEFERRED_SECTION = '## 已转 issue 跟进的问题（不阻断本 PR）';
export const PREEXISTING_SECTION = '## PR 之前就存在的问题（不阻断本 PR）';
export const RULED_KEPT_SECTION = '## 维护者已裁定不改、审查机本轮仍报了（未阻断）';
export const ADJUDICATED_SECTION = '## 已采信的盯梢裁决（服务器已核验，不阻断本 PR）';
export const VERIFIER_REFUTED_SECTION = '## 核对员认为不成立（不阻断本 PR）';
export const VERIFIER_DOWNGRADED_SECTION = '## 核对员降级（不阻断本 PR）';
export const VERIFIER_PREEXISTING_SECTION = '## 核对员判定为既有问题（不阻断本 PR）';
export const VERIFIER_OUT_OF_SCOPE_SECTION = '## 核对员判定为范围外（不阻断本 PR）';
export const VERIFIER_INSUFFICIENT_SECTION = '## 核对员待核实（继续阻断本 PR）';
// 打回且有阻断的 P1/P2 时附在结论行后:告诉作者本 PR 修不了的 P1/P2 可以怎么转 issue 跟进。
export const DEFER_HINT = '本 PR 修不了、要留到后续 PR 修的 P1/P2，可以转 issue 跟进：开 issue 写明来自本 PR；在 PR 说明加「转 issue 跟进的审查问题」一节登记，每条一行 `- #<issue 号> <简述>`；再回复并 resolve 对应讨论。审查机重审时不再因它打回。P0 不能这样处理。';
const SEVERITY_RE = /^\s*\[(P[012])\]/;

export const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['report', 'findings', 'handoffCoverage'],
  properties: {
    report: { type: 'string', description: '完整 Markdown 审查报告,含四段骨架' },
    findings: { type: 'array', items: FINDING_ITEM_SCHEMA },
    handoffCoverage: {
      type: 'array',
      description: '作者交接 review.md 第 3 节每条 R 的核对结论,每条当前 R 一项;没有交接或没有 R 填空数组',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'evidence', 'note'],
        properties: {
          id: { type: 'string', description: 'R 编号,如 R1' },
          verdict: { type: 'string', enum: ['成立', '不成立', '未核实'] },
          evidence: { type: 'array', description: '证据位置,最多 8 项;每项必须是 PR head 上真实存在的文件和行号',
            items: { type: 'object', additionalProperties: false, required: ['path', 'line'], properties: { path: { type: 'string' }, line: { type: 'integer' } } } },
          note: { type: 'string', description: '核对依据,不超过 800 字;未核实要写原因' },
        },
      },
    },
  },
};

/**
 * @param {unknown} answer 模型交回的 JSON
 * @param {{diffFiles: Record<string,{rightLines:Set<number>, addedLines?:Set<number>}>, deferrals?: {issue:number}[], headReader?: (path:string)=>{exists:boolean,lineCount:number}}} p
 *   diffFiles 是 splitDiffByFile 的结果;deferrals 是服务器核验通过的转 issue 条目;headReader 按 head 上的 git 对象读文件(核对证据)
 * @returns {{ok:true, report:string, findings:object[], deferred:object[], preexisting:object[], notes:string[], evidenceIncomplete:number} | {ok:false, error:string}}
 *   findings 是阻断问题;deferred 是转 issue 跟进的 P1/P2(带 deferredTo,不阻断);preexisting 是 PR 之前就存在的 P1/P2(不阻断)
 *   没有 severity 字段的 v1 项保持原来的判级与输出形状;v2 项带 severity/title/证据/来源等元数据。
 */
export function validateAnswer(answer, { diffFiles, deferrals = [], headReader = null, handoff = null }) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return { ok: false, error: '答卷不是 JSON 对象' };
  if (typeof answer.report !== 'string' || !answer.report.trim()) return { ok: false, error: '答卷缺少 report' };
  if (!Array.isArray(answer.findings)) return { ok: false, error: '答卷缺少 findings 数组' };
  const missing = REPORT_SECTIONS.filter((section) => !new RegExp(`^${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(answer.report));
  if (missing.length) return { ok: false, error: `报告缺少段落:${missing.join(' / ')}` };
  const notes = [];
  const findings = [];
  const deferred = [];
  const preexisting = [];
  let evidenceIncomplete = 0;
  const verifiedIssues = new Set((deferrals ?? []).map((d) => d.issue));
  // 作者交接:只有解析出合法 review 才收 handoffCoverage / handoffRiskIds;出错只记 notes,不影响 ok。
  const handoffOn = handoff?.review?.status === 'parsed';
  const handoffObserveDir = handoff?.featureMode === 'observe' && typeof handoff?.dir === 'string' && handoff.dir.trim()
    ? `${toPathKey(handoff.dir).replace(/\/+$/, '')}/` : null;
  const isHandoffDoc = (filePath) => Boolean(handoffObserveDir) && toPathKey(filePath).startsWith(handoffObserveDir);
  const riskIds = new Set(handoffOn ? handoff.review.risks.filter((r) => !r.ambiguous).map((r) => r.id) : []);
  for (const [index, raw] of answer.findings.entries()) {
    const v2 = typeof raw?.severity === 'string';
    const path = String(raw?.path ?? '').trim();
    let body = String(raw?.body ?? '').trim();
    const severity = v2 ? (SEVERITIES.includes(raw.severity) ? raw.severity : undefined) : body.match(SEVERITY_RE)?.[1];
    if (!severity) {
      notes.push(`第 ${index + 1} 条问题不属于 P0/P1/P2,按口径不发布`);
      continue;
    }
    if (!diffFiles[path]) return { ok: false, error: `第 ${index + 1} 条问题的文件 ${path || '(empty)'} 不在本 PR diff 里` };
    const line = Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null;
    const side = raw.side === 'LEFT' ? 'LEFT' : 'RIGHT';
    let item;
    if (line != null && side === 'RIGHT' && diffFiles[path].rightLines.has(line)) {
      item = { path, line, side, body };
    } else {
      // 行号不在 diff 的新侧时不伪造行号:改成文件级 thread(Cindy pr-worker 第 4 节)。文件级项不能带 line 键。
      if (line != null) notes.push(`第 ${index + 1} 条问题的行号 ${line} 不在 diff 新侧,改为文件级评论`);
      item = { path, subject_type: 'file', body };
    }
    if (v2) {
      const normalized = normalizeFinding(raw);
      for (const note of normalized.notes) notes.push(`第 ${index + 1} 条问题:${note}`);
      const meta = normalized.item;
      const origin = classifyOrigin({ ...meta, path, line }, { diffFiles });
      if (origin.note) notes.push(`第 ${index + 1} 条问题:${origin.note}`);
      meta.origin = origin.origin;
      let evidenceComplete = meta.evidence.length > 0;
      let evidenceRegular = false;
      if (headReader) {
        const checked = checkEvidence(meta, { headReader });
        evidenceComplete = checked.complete;
        evidenceRegular = checked.regular === true;
        if (!checked.complete) {
          evidenceIncomplete += 1;
          const where = checked.missing.map((m) => (m.path ? `${m.path}${m.line ? `:${m.line}` : ''}` : '(无证据)')).join('、');
          notes.push(`第 ${index + 1} 条问题的证据不完整(${where} 在 head 上找不到),照常阻断`);
        }
      }
      body = renderFindingBody(meta);
      item = { ...item, body, severity, title: meta.title, trigger: meta.trigger, behavior: meta.behavior, impact: meta.impact, fix: meta.fix,
        verify: meta.verify, evidence: meta.evidence, instances: meta.instances, origin: meta.origin, bugClass: meta.bugClass,
        supersedes: meta.supersedes, evidenceComplete, beyondTask: meta.beyondTask, beyondTaskQuote: meta.beyondTaskQuote, locationsTruncated: meta.locationsTruncated, evidenceRegular };
      if (handoffOn) {
        const linked = readHandoffRiskIds(raw.handoffRiskIds, riskIds);
        if (!linked.complete) notes.push(`第 ${index + 1} 条问题的 handoffRiskIds 缺失或含无效编号,不计入交接关联`);
        item = { ...item, handoffRiskIds: linked.ids, handoffMappingComplete: linked.complete };
      }
    }
    // 交接处于 observe 模式时，交接文件本身的 P2 仅作提醒、不阻断；P0/P1 及代码文件 P2 照常处理。
    if (handoffObserveDir && severity === 'P2') {
      const targetPaths = [path, ...(item.instances ?? []).map((i) => i?.path)].filter(Boolean);
      if (targetPaths.length && targetPaths.every(isHandoffDoc)) {
        notes.push(`第 ${index + 1} 条问题是交接文件(${path})的 P2,交接处于 observe 模式仅作提醒、不阻断`);
        continue;
      }
    }
    // PR 之前就存在的 P1/P2 不阻断本 PR;P0 不论来源都阻断。
    const place = (target) => ((v2 && ['P1', 'P2'].includes(severity) && target.origin === 'pre-existing') ? preexisting : findings).push(target);
    // 转 issue 跟进:只有 P1/P2、且 issue 号在服务器核验通过的列表里才不阻断;其他情况照常阻断。
    const target = raw.deferredTo ?? null;
    if (target === null) {
      place(item);
    } else if (!Number.isInteger(target) || target <= 0) {
      notes.push(`第 ${index + 1} 条问题的 deferredTo 不是 issue 号,按 null 处理`);
      place(item);
    } else if (severity === 'P0') {
      notes.push(`第 ${index + 1} 条是 P0,不能转 issue(#${target}),照常阻断`);
      place(item);
    } else if (!verifiedIssues.has(target)) {
      notes.push(`第 ${index + 1} 条的 deferredTo #${target} 不在核验通过的 issue 里,照常阻断`);
      place(item);
    } else {
      deferred.push({ ...item, deferredTo: target });
    }
  }
  const coverage = handoffOn ? normalizeHandoffCoverage({ raw: answer.handoffCoverage, review: handoff.review, plan: handoff.plan ?? [], headReader: handoff.headReader, source: handoff.source })
    : { coverage: [], meta: {}, warnings: [] };
  notes.push(...coverage.warnings);
  return { ok: true, report: answer.report.trim(), findings, deferred, preexisting, notes, evidenceIncomplete,
    handoffCoverage: coverage.coverage, handoffCoverageMeta: coverage.meta };
}

// ── 作者交接核对:统计与报告小节 ─────────────────────────────────────────────────
export const HANDOFF_SECTION = '### 作者交接核对';

/**
 * 防带偏指标。findings 必须是 publish 阶段最终的阻断问题数组(核对员/裁定之后)。
 * blocking = associated + outside;outside 就是「交接之外的发现」:没有有效 R 关联声明的阻断问题。
 * deferred / preexisting / 被核对员移除的都不在 findings 里,不计。
 */
export function computeHandoffStats({ review, coverage = [], meta = {}, findings = [], head = null, runId = null }) {
  const blocking = findings.length;
  if (review?.status !== 'parsed') {
    return { version: 1, measuredHead: head, measuredRunId: runId, reused: false, reviewAvailable: false, complete: false,
      risks: 0, coverageVerified: 0, coverageReused: 0, blocking, associated: 0, outside: blocking, mappingUnknown: 0 };
  }
  const associated = findings.filter((f) => (f.handoffRiskIds ?? []).length > 0).length;
  const mappingUnknown = findings.filter((f) => f.handoffMappingComplete !== true).length;
  const verified = coverage.filter((c) => ['成立', '不成立'].includes(c.verdict) && meta[c.id]?.evidenceValid === true);
  return { version: 1, measuredHead: head, measuredRunId: runId, reused: false, reviewAvailable: true, complete: mappingUnknown === 0,
    risks: new Set(review.risks.map((r) => r.id)).size, coverageVerified: verified.length, coverageReused: verified.filter((c) => meta[c.id]?.reused === true).length,
    blocking, associated, outside: blocking - associated, mappingUnknown };
}

const oneLineText = (text, max = 300) => escapeModelText(String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/`/g, "'").trim()).slice(0, max);

/** 服务端生成的「作者交接核对」小节(逐 R 结论 + 固定一行「交接之外的发现：N 条」)。 */
export function renderHandoffCoverageSection({ coverage = [], meta = {}, stats = null } = {}) {
  const lines = [HANDOFF_SECTION, ''];
  if (!coverage.length) lines.push('- 本 PR 的作者交接没有风险条目（R）。');
  for (const c of coverage) {
    const m = meta[c.id] ?? {};
    const evidence = (c.evidence ?? []).map((e) => `\`${oneLineText(e.line ? `${e.path}:${e.line}` : e.path, 120)}\``).join('、') || '(无)';
    const marks = [m.reused ? `沿用（来源 head \`${String(m.sourceHead ?? '').slice(0, 7)}\`）` : '', m.evidenceValid === false && c.verdict !== '未核实' ? '证据未通过检查' : ''].filter(Boolean);
    lines.push(`- ${c.id} · ${c.verdict} · 证据 ${evidence}${marks.length ? ` · ${marks.join('；')}` : ''}${c.note ? ` · ${oneLineText(c.note)}` : ''}`);
  }
  if (stats) {
    lines.push('', `交接之外的发现：${stats.outside} 条${stats.reviewAvailable === false || stats.complete === false ? '（关联记录不完整，不用于趋势比较）' : ''}`);
  }
  lines.push('');
  return lines;
}

/** 把服务端生成的小节放进 Rule coverage 末尾;模型自己写的同名小节先去掉,避免两个计数并存。 */
function applyHandoffSection(lines, section) {
  const start = lines.findIndex((line) => /^## Rule coverage\s*$/.test(line));
  if (start < 0) return lines;
  let end = start + 1;
  while (end < lines.length && !/^## /.test(lines[end])) end += 1;
  let body = lines.slice(start + 1, end);
  // 模型可能写了不止一个同名小节:全部去掉,否则旧计数会和服务端的计数并存。
  for (let own = body.findIndex((line) => line.startsWith(HANDOFF_SECTION)); own >= 0; own = body.findIndex((line) => line.startsWith(HANDOFF_SECTION))) {
    let stop = own + 1;
    while (stop < body.length && !/^#{2,3} /.test(body[stop])) stop += 1;
    body = [...body.slice(0, own), ...body.slice(stop)];
  }
  while (body.length && !body.at(-1).trim()) body.pop();
  return [...lines.slice(0, start + 1), ...body, '', ...section, ...lines.slice(end)];
}

/** 报告里「已转 issue 跟进的问题」一节;没有转 issue 的问题、也没有未采用的登记时返回空数组。 */
export function renderDeferredSection({ deferred = [], rejected = [] } = {}) {
  if (!deferred.length && !rejected.length) return [];
  const lines = [DEFERRED_SECTION, ''];
  if (deferred.length) {
    for (const finding of deferred) {
      const where = finding.line ? `${finding.path}:${finding.line}` : finding.path;
      const first = String(finding.body ?? '').split('\n')[0].trim();
      lines.push(`- #${finding.deferredTo} · \`${where}\` · ${first.length > 200 ? `${first.slice(0, 199)}…` : first}`);
    }
  } else {
    lines.push('- 无');
  }
  if (rejected.length) {
    // 未采用的引用一律包反引号:不生成链接,也不给别的仓发回链通知。
    lines.push('- 登记了但没采用：');
    for (const item of rejected) lines.push(`  - \`${String(item.ref ?? '').replace(/`/g, '')}\`：${item.reason}`);
  }
  lines.push('');
  return lines;
}

const whereOf = (finding) => (finding.line ? `${finding.path}:${finding.line}` : finding.path);
const titleOf = (finding) => {
  const text = finding.title || titleOfBody(finding.body);
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
};

/** 报告里「PR 之前就存在的问题」一节;没有时返回空数组。这些 P1/P2 不阻断本 PR,建议另开 issue 跟进。 */
export function renderPreexistingSection(list = []) {
  if (!list.length) return [];
  return [PREEXISTING_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 建议另开 issue 跟进`), ''];
}

// ── 后来发现(#221)──────────────────────────────────────────────────────────
// 第 2 轮起才冒出、落在上一轮审过且本轮没改动的文件上的新 P2:不阻断,单列一节,作者自己决定修不修或转 issue 跟进。
// 开关:config/review-features.json 的 lateFindings.mode:enforce 分桶;off(默认)与改动前完全一致。
export const LATE_FINDINGS_MODES = ['off', 'enforce'];
export const LATE_SECTION = '## 后来发现（不阻断本 PR）';

/** 读开关;读不到、不合法 → off 并给 warning;没有 lateFindings 块 → off、不告警。 */
export function loadLateFindingsMode(file, read = readFileSync) {
  let raw;
  try { raw = JSON.parse(read(file, 'utf8')); } catch (error) {
    return { mode: 'off', warning: `review-features.json 读不到或不合法(${String(error.message).slice(0, 120)}),后来发现分桶按 off 处理` };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { mode: 'off', warning: 'review-features.json 顶层不是对象,后来发现分桶按 off 处理' };
  if (raw.lateFindings === undefined) return { mode: 'off', warning: null };
  const mode = raw.lateFindings?.mode;
  if (!LATE_FINDINGS_MODES.includes(mode)) return { mode: 'off', warning: `review-features.json 的 lateFindings.mode 不合法(${String(mode).slice(0, 40)}),后来发现分桶按 off 处理` };
  return { mode, warning: null };
}

/**
 * 把阻断问题里符合条件的新 P2 移进「后来发现」。纯函数,不改输入。条件全部满足才移:
 * 开关 enforce;有上一轮可信结果(unchangedFiles 不是 null);P2;`supersedes` 为 null;没转 issue;来源不是 pre-existing;
 * 不是连续报出(seenRounds ≤ 1,上一轮已阻断的同 key 问题照常阻断);问题文件和同类位置的文件都在 unchangedFiles 里。
 * @param {{findings: object[], unchangedFiles: string[]|null, mode?: string}} p
 * @returns {{findings: object[], late: object[]}}
 */
export function splitLateFindings({ findings = [], unchangedFiles = null, mode = 'off' }) {
  if (mode !== 'enforce' || !Array.isArray(unchangedFiles)) return { findings: [...findings], late: [] };
  const unchanged = new Set(unchangedFiles);
  const isLate = (f) => f.severity === 'P2' && (f.supersedes ?? null) === null && (f.deferredTo ?? null) === null && f.origin !== 'pre-existing'
    && (f.seenRounds ?? 1) <= 1 && [f.path, ...(f.instances ?? []).map((i) => i?.path)].filter(Boolean).every((p) => unchanged.has(p));
  const blocking = [];
  const late = [];
  for (const f of findings) (isLate(f) ? late : blocking).push(f);
  return { findings: blocking, late };
}

/** 报告里「后来发现」一节;没有时返回空数组。 */
export function renderLateSection(list = []) {
  if (!list.length) return [];
  return [LATE_SECTION, '',
    '下面的 P2 是第 2 轮起才报出的新问题,所在文件上一轮已审过、本轮没有改动,不阻断本 PR。作者自己决定本 PR 修、另开 PR 修或转 issue 跟进。', '',
    ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P2'}] ${titleOf(f)}`), ''];
}

// ── 任务范围外(#244,总 issue #132 D19)──────────────────────────────────────────
// 计划方的任务 issue 写明不做、分给别的子 issue、写明接受,或最坏结果不比合并前差且 issue 没要求的 P1/P2:不阻断,单列一节。
// 模型在答卷里声明(beyondTask / beyondTaskQuote),服务器按 finding.mjs classifyBeyondTask 核对后才移出阻断。
// 开关:config/review-features.json 的 taskIssue.mode 为 enforce、子 issue 是计划方级别且已写进任务书(task-issue.mjs isTaskBoundaryActive)。
export const BEYOND_TASK_SECTION = '## 任务范围外的问题（不阻断本 PR）';
export const BEYOND_TASK_LABELS = { 'not-do': '任务 issue 写明不做', 'other-work': '总 issue 分给别的子 issue', accepted: '计划方写明接受', 'no-worse': '最坏结果不比合并前差，任务 issue 没要求' };

/**
 * 把阻断问题里核对通过的「任务范围外」P1/P2 移出。纯函数,不改输入。
 * @param {object} p
 * @param {object[]} p.findings 本轮阻断问题(已分配 key)
 * @param {{active:boolean, planText:object}|null} p.boundary 为 null 或 active=false 时原样返回
 * @param {object[]} [p.previousBlocking] 上一轮的阻断问题({key,path,locationFiles,...},convergence.mjs toPreviousRound)
 * @param {(path:string)=>boolean} [p.fileExists] 文件在本轮 head 上是否是普通文件;受保护的文件不是(改名、删除、换成目录 / 符号链接 / 子模块)时这一轮从严
 * @param {string[]} [p.reportedKeys] 本轮在别的桶里(转 issue、裁定不改、采信裁决等)出现的 key;连同 findings 的 key 一起算「本轮再报了」
 * @param {boolean} [p.previousUnknown] 上一轮结果读不到、PR 上却已有审查机的 thread
 * @returns {{findings: object[], beyond: object[], notes: string[]}} notes 是声明了但没通过核对的原因(进结果包 warnings)
 */
function isOutsidePrBodyScope(finding, boundary) {
  if (boundary?.via !== 'pr-body' || boundary.stagePr === true) return false;
  const paths = [finding?.path, ...(finding?.instances ?? []).map((i) => i?.path)].filter(Boolean);
  if (!paths.length) return false;
  const notDoPatterns = (Array.isArray(boundary.notDoPatterns) ? boundary.notDoPatterns : []).filter((p) => isPrScopePattern(p));
  const scopePatterns = (Array.isArray(boundary.scopePatterns) ? boundary.scopePatterns : []).filter((p) => isPrScopePattern(p));
  if (!notDoPatterns.length && !scopePatterns.length) return false;
  const allowed = [...scopePatterns, ...(Array.isArray(boundary.alwaysInScope) ? boundary.alwaysInScope : [])];
  const inScope = (p) => {
    const norm = String(p).replace(/^\.\//, '');
    return norm === 'node_modules' || norm.startsWith('node_modules/') || allowed.some((pat) => matchesScope(norm, pat));
  };
  const isOutside = (p) => notDoPatterns.some((pat) => matchesScope(p, pat)) || (scopePatterns.length > 0 && !inScope(p));
  return paths.every(isOutside);
}

export function splitBeyondTask({ findings = [], boundary = null, previousBlocking = [], reportedKeys = [], previousUnknown = false, fileExists = () => true }) {
  if (boundary?.active !== true) return { findings: [...findings], beyond: [], notes: [] };
  const reported = new Set([...reportedKeys, ...findings.map((f) => f.key)].filter(Boolean));
  // 受保护的文件:上一轮问题的位置、证据、同类位置所在文件(结果包的 locationFiles)。旧记录没有 locationFiles 时不拿 path 补位,记 null;
  // 有文件已不在本轮 head 上或不是普通文件时也记 null。null 由 classifyBeyondTask 整轮从严。
  const previousOpen = previousBlocking.filter((p) => p?.key && !reported.has(p.key)).map((p) => {
    const files = Array.isArray(p.locationFiles) ? [...new Set([p.path, ...p.locationFiles].filter(Boolean))] : [];
    return { ...p, files: files.length && files.every((f) => fileExists(f)) ? files : null };
  });
  const isOutsideScope = boundary.via === 'pr-body' ? (item) => isOutsidePrBodyScope(item, boundary) : null;
  const blocking = [];
  const beyond = [];
  const notes = [];
  for (const f of findings) {
    const checked = classifyBeyondTask(f, { planText: boundary.planText, previousOpen, previousUnknown, via: boundary.via ?? null, isOutsideScope });
    if (checked.beyond) { beyond.push(f.beyondTask && f.beyondTask !== 'none' ? f : { ...f, beyondTask: checked.basis }); continue; }
    if (checked.note) notes.push(`「${titleOf(f)}」${checked.note}`);
    blocking.push(f);
  }
  return { findings: blocking, beyond, notes };
}

/** 报告里「任务范围外的问题」一节;没有时返回空数组。 */
export function renderBeyondTaskSection(list = []) {
  if (!list.length) return [];
  return [BEYOND_TASK_SECTION, '',
    '下面的 P1/P2 不在计划方任务 issue 划定的范围内,不阻断本 PR,也没有开 thread。维护者决定另开 issue 跟进还是不处理;不建议在本 PR 里修。', '',
    ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P2'}] ${titleOf(f)} · 依据:${BEYOND_TASK_LABELS[f.beyondTask] ?? f.beyondTask}${f.beyondTaskQuote ? `「${oneLineText(f.beyondTaskQuote, 200)}」` : ''}`), ''];
}

/** 报告里「维护者已裁定不改、审查机本轮仍报了」一节;这些 P1/P2 已从阻断问题里移出。 */
export function renderRuledKeptSection(list = []) {
  if (!list.length) return [];
  return [RULED_KEPT_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 裁定:@${f.rulingBy ?? ''}`), ''];
}

/** 报告里「已采信的盯梢裁决」一节:裁决席按统一分级判不成立或够不上必修,服务器核过是同一条问题、代码没改、标准相同。 */
export function renderAdjudicatedSection(list = []) {
  if (!list.length) return [];
  const verdictText = (v) => (v === 'p3' ? '够不上必修(P3)' : '不成立');
  return [ADJUDICATED_SECTION, '',
    '盯梢修复会话与下面的意见各执一词,裁决席按统一分级终审。服务器已核对:是同一条问题、裁决之后相关文件没改、用的是当前分级标准。',
    '',
    ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P2'}] ${titleOf(f)} · 裁决:${verdictText(f.verdict)}${f.by ? ` · 裁决者 ${f.by}` : ''}${f.url ? ` · [裁决回帖](${f.url})` : ''}`), ''];
}

const locations = (list) => (list ?? []).map((e) => `\`${whereOf(e)}\``).join('、') || '(未给出)';
const oneLine = (text, max = 300) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

/** 报告里「核对员认为不成立」一节:公开列出标题、位置和推翻证据,作者与维护者可以复核核对员。没有时返回空数组。 */
export function renderVerifierRefutedSection(list = []) {
  if (!list.length) return [];
  return [VERIFIER_REFUTED_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 推翻证据：${locations(f.evidence)}${f.note ? ` · 依据：${oneLine(f.note)}` : ''}`), ''];
}

export const VERIFIER_UNAVAILABLE_SECTION = '## 核对员未运行（不影响结论）';
/** 核对员模型不可用没核的 P1/P2:只提示,不改结论和阻断判定(这些 P1/P2 照常阻断)。unverified=0 或没有原因时返回空数组。 */
export function renderVerifierUnavailableSection({ count = 0, reason = '' } = {}) {
  if (!count) return [];
  return [VERIFIER_UNAVAILABLE_SECTION, '', `${reason || '核对员模型当前不可用'},${count} 条 P1/P2 没有经过核对员核对,照常阻断。`, ''];
}

/** 报告里「核对员降级」一节:问题成立但核对员认为实际只是 P3,不报,附理由。 */
export function renderVerifierDowngradedSection(list = []) {
  if (!list.length) return [];
  return [VERIFIER_DOWNGRADED_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 降级理由：${oneLine(f.note)}`), ''];
}

/** 核对员判定为既有问题或范围外的 finding:移出阻断但保留可复核依据。 */
export function renderVerifierPreexistingSection(list = []) {
  if (!list.length) return [];
  return [VERIFIER_PREEXISTING_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 依据：${oneLine(f.note)}${f.evidence?.length ? ` · 证据：${locations(f.evidence)}` : ''}`), ''];
}

export function renderVerifierOutOfScopeSection(list = []) {
  if (!list.length) return [];
  return [VERIFIER_OUT_OF_SCOPE_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 依据：${oneLine(f.note)}${f.evidence?.length ? ` · 证据：${locations(f.evidence)}` : ''}`), ''];
}

/** 证据不足不能放行，单独列出并保持 finding 在阻断清单。 */
export function renderVerifierInsufficientEvidenceSection(list = []) {
  if (!list.length) return [];
  return [VERIFIER_INSUFFICIENT_SECTION, '', ...list.map((f) => `- \`${whereOf(f)}\` · [${f.severity ?? 'P1'}] ${titleOf(f)} · 待核实：${oneLine(f.note || '核对员无法取得足够证据')}`), ''];
}

/**
 * 最终报告:固定头部 + 模型正文;结论行按问题数量重写,保证与实际发布的 thread 一致。
 * 有转 issue 跟进的问题或未采用的登记时,在 Rule coverage 前插一节单列;打回且阻断问题里有 P1/P2 时,结论行后附转 issue 的做法。
 */

const MARKER_BLOCK_RE = /\n*<!--\s*mivo-finding[\s\S]*?-->/g;
const stripFindingMarker = (body) => String(body ?? "").replace(MARKER_BLOCK_RE, "").trim();

/** 用最终阻断 findings 重建 Findings 段正文,与 thread 等级一致;去掉服务端 mivo-finding marker。 */
function renderBlockingFindings(findings = []) {
  if (!findings.length) return ["无"];
  const out = [];
  for (const finding of findings) {
    const severity = finding.severity ?? String(finding.body ?? "").match(/^\s*\[(P[012])\]/)?.[1] ?? "P1";
    const title = finding.title || titleOfBody(finding.body);
    out.push("[" + severity + "] " + whereOf(finding) + " — " + title);
    if (finding.title) {
      if (finding.trigger) out.push("触发条件：" + finding.trigger);
      if (finding.behavior) out.push("错误行为：" + finding.behavior);
      if (finding.impact) out.push("影响：" + finding.impact);
      if (finding.evidence && finding.evidence.length) out.push("证据：" + finding.evidence.map((e) => "`" + whereOf(e) + "`").join("、"));
      if (finding.instances && finding.instances.length) out.push("同类位置：" + finding.instances.map((e) => "`" + whereOf(e) + "`").join("、"));
      if (finding.fix) out.push("建议修复：" + finding.fix);
      if (finding.verify) out.push("验证方式：" + finding.verify);
    } else {
      const rest = stripFindingMarker(finding.body).split("\n").slice(1).join("\n").trim();
      if (rest) out.push(rest);
    }
    out.push("");
  }
  while (out.length && out.at(-1) === "") out.pop();
  return out;
}

function replaceFindingsSection(lines, findings) {
  const start = lines.findIndex((line) => /^## Findings\s*$/.test(line));
  if (start < 0) return lines;
  let end = start + 1;
  while (end < lines.length && !/^## /.test(lines[end])) end += 1;
  const body = renderBlockingFindings(findings);
  return [...lines.slice(0, start + 1), "", ...body, "", ...lines.slice(end)];
}

/**
 * 放行前收口全量的状态说明(Verification 下一行)。outcome 来自结果包 mivo.finalFull.outcome,kind 来自 finalFullContext.kind。
 * 没有收口记录(沿用旧结论等)返回 null。
 */
export function finalFullLine({ finalFull = null, kind = null } = {}) {
  if (!finalFull) return null;
  if (finalFull.outcome === 'skipped-fix-round') return '收口全量:本轮是修复轮,改动只落在上次收口问题所在文件,未再收口。';
  if (finalFull.outcome === 'skipped-small-delta') {
    // 链式收口(#262):依据写给作者看——上次全量在哪个版本、这是之后第几轮、累计改了多少行。字段不全时只写结论。
    const head = typeof finalFull.basedOn?.head === 'string' ? finalFull.basedOn.head.slice(0, 12) : '';
    const detail = head && Number.isInteger(finalFull.rounds) && Number.isFinite(finalFull.changedLines)
      ? `上次全量审查在 \`${head}\`,这是之后第 ${finalFull.rounds} 轮,累计改动 ${finalFull.changedLines} 行,在限额内。` : '';
    return `收口全量:本轮改动小,只审了改动处,未再全量。${detail}`;
  }
  if (finalFull.outcome === 'pending-budget') return '收口全量:收口待补——本轮只完成增量,剩余模型预算不足以再做收口,尚未放行;审查机会在同一 head 上自动补跑全量。';
  if (finalFull.outcome === 'error') return '收口全量:收口未完成(模型调用失败),尚未放行;审查机会在同一 head 上自动补跑全量。';
  if (kind === 'same-run') return '收口全量:本轮增量判干净后,同一次运行接着对完整 diff 做了放行前收口全量,以下结论以收口为准。';
  if (kind === 'budget-retry') return '收口全量:补跑(上一次运行的收口没做完),本轮对完整 diff 做收口全量。';
  return '全量审查:本轮已审完整 diff,不需要再做收口。';
}

/** 收口待补的报告:只完成增量,不是通过。Overall 写 pending,不能留下 pass。 */
export function pendingFinalFullReport({ pr, url, head, base, diffHash, tier, scope, remainingMs, requiredMs, skillSha = '', specDigest = '' }) {
  const min = (ms) => Math.max(0, Math.floor((Number(ms) || 0) / 60_000));
  const versions = `${skillSha ? ` · skill \`${String(skillSha).slice(0, 7)}\`` : ''}${specDigest ? ` · spec \`${String(specDigest).slice(0, 7)}\`` : ''}`;
  return [
    `> ${REPORT_HEADER} · [PR](${url}) · head \`${String(head).slice(0, 12)}\` · base \`${String(base).slice(0, 12)}\` · diffHash \`${String(diffHash ?? '').slice(0, 12)}\` · 档位 ${tier}${versions}`,
    '', '## Findings', '', '本轮增量审查没有发现阻断问题,但放行前的收口全量还没做,所以这不是最终结论。', '',
    '## Rule coverage', '', '收口全量完成后给出。', '',
    '## Verification', '', `审查范围:${scope?.reason ?? '增量'}`, '',
    `只完成增量;本轮未完成收口。作业剩余模型预算约 ${min(remainingMs)} 分钟,收口全量至少需要 ${min(requiredMs)} 分钟。审查机会在同一 head 上自动补跑全量,补跑完成前不会 Approve。`, '',
    '## Overall', '', 'pending —— 收口待补，尚未放行。', '',
  ].join('\n');
}

export function finalizeReport({ report, findings, deferred = [], deferralsRejected = [], preexisting = [], late = [], beyondTask = [], ruledKept = [], adjudicatedKept = [], convergenceLines = [], verifierRefuted = [], verifierDowngraded = [], verifierPreexisting = [], verifierOutOfScope = [], verifierInsufficientEvidence = [], verifierUnavailable = null,
  pr, url, head, base, diffHash, tier, scope, skillSha = '', specDigest = '', finalFull = null, finalFullKind = null, handoff = null }) {
  const summary = toDeferredSummary(deferred);
  const overruled = verifierRefuted.length + verifierDowngraded.length;
  const reclassified = verifierPreexisting.length + verifierOutOfScope.length;
  let conclusion = findings.length === 0
    ? (summary ? `pass —— 没有阻断的 P0/P1/P2；${summary.text}，不阻断本 PR。` : (preexisting.length || late.length || beyondTask.length || overruled || reclassified || adjudicatedKept.length ? 'pass —— 没有阻断的 P0/P1/P2。' : 'pass —— 没有 P0/P1/P2。'))
    : `changes-requested —— ${findings.length} 条 P0/P1/P2，已在对应位置开 review thread。`;
  if (findings.length && summary) conclusion += `另有 ${summary.text}，不阻断。`;
  if (!findings.length && preexisting.length) conclusion += `另有 ${preexisting.length} 条 PR 之前就存在的 P1/P2，不阻断本 PR。`;
  if (late.length) conclusion += `另有 ${late.length} 条后来发现的 P2（所在文件上一轮已审、本轮没改），不阻断本 PR。`;
  if (beyondTask.length) conclusion += `另有 ${beyondTask.length} 条任务范围外的 P1/P2（不在计划方任务 issue 划定的范围内），不阻断本 PR。`;
  if (adjudicatedKept.length) conclusion += `另有 ${adjudicatedKept.length} 条 P1/P2 经盯梢裁决席判定不成立或够不上必修，服务器已核验采信，不阻断。`;
  // 核对员推翻/降级的 P1/P2 不阻断;全部卡点都被推翻/降级时也照常放行(PraiseZhu/Review-PR#248),两节明细照常列出。
  if (overruled) conclusion += `另有 ${overruled} 条 P1/P2 被核对员推翻/降级，不阻断。`;
  if (reclassified) conclusion += `另有 ${reclassified} 条 P1/P2 被核对员判定为既有问题或范围外，不阻断。`;
  let lines = replaceFindingsSection(String(report).trim().split('\n'), findings);
  if (handoff?.review?.status === 'parsed') lines = applyHandoffSection(lines, renderHandoffCoverageSection(handoff));
  const overallIndex = lines.findIndex((line) => /^## Overall\s*$/.test(line));
  if (overallIndex >= 0) {
    let next = overallIndex + 1;
    while (next < lines.length && !lines[next].trim()) next += 1;
    let conclusionIndex = next;
    if (next < lines.length && /^(pass|changes-requested)\b/.test(lines[next].trim())) lines[next] = conclusion;
    else { lines.splice(overallIndex + 1, 0, '', conclusion); conclusionIndex = overallIndex + 2; }
    if (findings.some((finding) => /^\s*\[P[12]\]/.test(finding.body))) lines.splice(conclusionIndex + 1, 0, '', DEFER_HINT);
  }
  const verificationIndex = lines.findIndex((line) => /^## Verification\s*$/.test(line));
  const scopeLine = scope?.mode === 'incremental'
    ? `审查范围:${scope.reason}`
    : `审查范围:全量(${scope?.reason ?? '首次审查'})`;
  if (verificationIndex >= 0 && !lines.slice(verificationIndex + 1, verificationIndex + 3).some((line) => line.startsWith('审查范围'))) {
    const stateLine = finalFullLine({ finalFull, kind: finalFullKind });
    lines.splice(verificationIndex + 1, 0, '', scopeLine, ...(stateLine ? ['', stateLine] : []));
  }
  // 单列的几节在 Rule coverage 前一次性插入,已转 issue 的在最前。
  const extraLines = [...renderDeferredSection({ deferred, rejected: deferralsRejected }), ...renderPreexistingSection(preexisting), ...renderLateSection(late), ...renderBeyondTaskSection(beyondTask),
    ...renderRuledKeptSection(ruledKept), ...renderAdjudicatedSection(adjudicatedKept), ...renderVerifierRefutedSection(verifierRefuted), ...renderVerifierDowngradedSection(verifierDowngraded),
    ...renderVerifierPreexistingSection(verifierPreexisting), ...renderVerifierOutOfScopeSection(verifierOutOfScope), ...renderVerifierInsufficientEvidenceSection(verifierInsufficientEvidence),
    ...renderVerifierUnavailableSection(verifierUnavailable ?? {}), ...convergenceLines];
  if (extraLines.length) {
    const coverageIndex = lines.findIndex((line) => /^## Rule coverage\s*$/.test(line));
    if (coverageIndex >= 0) lines.splice(coverageIndex, 0, ...(lines[coverageIndex - 1]?.trim() ? [''] : []), ...extraLines);
    else lines.push('', ...extraLines);
  }
  const versions = `${skillSha ? ` · skill \`${String(skillSha).slice(0, 7)}\`` : ''}${specDigest ? ` · spec \`${String(specDigest).slice(0, 7)}\`` : ''}`;
  const header = [
    `> ${REPORT_HEADER} · [PR](${url}) · head \`${String(head).slice(0, 12)}\` · base \`${String(base).slice(0, 12)}\` · diffHash \`${String(diffHash ?? '').slice(0, 12)}\` · 档位 ${tier}${versions}`,
    '',
  ];
  const body = lines.join('\n').replace(/^>\s*Mivo 自动审查[^\n]*\n+/, '');
  return `${header.join('\n')}${body}\n`;
}

/** 复用上一轮结论时的报告:说明来源,不冒充本轮重新读过代码。 */
export function reusedReport({ previousReport, scope }) {
  const note = `> 本轮沿用上一轮审查结论(${scope.reason};上一轮 head \`${String(scope.basedOn ?? '').slice(0, 12)}\`)。`;
  return `${note}\n\n${String(previousReport ?? '').trim()}\n`;
}

/**
 * 沿用上一轮结论、其中的阻断问题有被采信的盯梢裁决(#124)或按 key 转的 issue(#127)覆盖时:Findings 与 Overall 按剩下的问题重写,
 * 在 Rule coverage 前单列采信的裁决与已转 issue 的问题(旧报告里的「已转 issue」一节先去掉,不重复),
 * 避免同一条报告前面写「已采信」、结论还写「打回」。
 */
export function adjudicatedReuseReport({ previousReport, scope, findings = [], adjudicatedKept = [], deferred = [], deferralsRejected = [] }) {
  let lines = replaceFindingsSection(String(previousReport ?? '').trim().split('\n'), findings);
  lines = dropSection(lines, DEFERRED_SECTION);
  const summary = toDeferredSummary(deferred);
  const extras = [
    ...(summary ? [`另有 ${summary.text}，不阻断。`] : []),
    ...(adjudicatedKept.length ? [`另有 ${adjudicatedKept.length} 条 P1/P2 经盯梢裁决席判定不成立或够不上必修，服务器已核验采信，不阻断。`] : []),
  ].join('');
  const conclusion = findings.length
    ? `changes-requested —— ${findings.length} 条 P0/P1/P2，已在对应位置开 review thread。${extras}`
    : `pass —— 没有阻断的 P0/P1/P2。${extras}`;
  const overallIndex = lines.findIndex((line) => /^## Overall\s*$/.test(line));
  if (overallIndex >= 0) {
    let next = overallIndex + 1;
    while (next < lines.length && !lines[next].trim()) next += 1;
    if (next < lines.length && /^(pass|changes-requested)\b/.test(lines[next].trim())) lines[next] = conclusion;
    else lines.splice(overallIndex + 1, 0, '', conclusion);
  } else lines.push('', '## Overall', '', conclusion);
  const section = [...renderDeferredSection({ deferred, rejected: deferralsRejected }), ...renderAdjudicatedSection(adjudicatedKept)];
  const coverageIndex = lines.findIndex((line) => /^## Rule coverage\s*$/.test(line));
  if (coverageIndex >= 0) lines.splice(coverageIndex, 0, ...(lines[coverageIndex - 1]?.trim() ? [''] : []), ...section);
  else lines.push('', ...section);
  return reusedReport({ previousReport: lines.join('\n'), scope });
}

// 去掉某个二级标题开头的一节(到下一个二级标题为止);没有就原样返回。
function dropSection(lines, heading) {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return lines;
  let end = start + 1;
  while (end < lines.length && !/^## /.test(lines[end])) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end)];
}

// 发布前最后一道:报告和问题里出现高置信凭证格式就替换掉。审查 agent 读得到 runner 上的文件,
// PR 里的提示注入可能诱导它把凭证抄进报告;报告是发到 PR 上的,宁可多删。
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{36,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9][A-Za-z0-9-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];
export function scrubSecrets(text) {
  let out = String(text ?? '');
  let hits = 0;
  for (const re of SECRET_PATTERNS) out = out.replace(re, () => { hits += 1; return '‹凭证已脱敏›'; });
  return { text: out, hits };
}
