// gates.mjs — 前置审查的判门顺序(纯函数,无 I/O)。
// 顺序照搬 review-pr-auto/references/pr-worker.md:维护者确认门 → 未解决 thread → 凭证 / 格式 /
// 受保护路径 / CI / 冲突 / 他人 CR / bot 静默期 / rebase → 送审。唯一调整:凭证硬命中排在最前,
// 与 context.mjs 的 auto 分流和 review-pr SKILL「凭证与隐私门最先执行」一致(泄露越早打回越早轮换)。
// 输入是 context.mjs 的完整输出;输出是「下一步动作」,真正的 GitHub 写入由调用方用 Cindy 脚本执行。
import { toCodeScanGate, toCodeScanWakeState, toStaleCodeScanReason } from './code-scan.mjs';
import { handoffDirFor, toHandoffPending } from './handoff.mjs';
import { LEGACY_PROFILE } from './repo-profile.mjs';
import { toReviewIdentity, isReviewIdentity } from '../../review-pr/scripts/reviewer-identity.mjs';

export const KIND_TOPICS = {
  product: '产品 / UI 变更',
  arch: '技术架构调整',
  security: '安全敏感改动',
  coldUpdate: 'mobile 冷更(runtime fingerprint 变化)',
  rules: '审查规则文档变更',
  pluginBase: '插件基座改动(影响全部已装插件)',
  // 括号里不放逗号:Mivo parseSignoffIssue 用「涉及的…,维护者确认后」截取主题。
  protected: '受保护路径改动(.github / CODEOWNERS)',
};

// 与 review-pr/scripts/context.mjs 的 KIND_PRIORITY 同序:通知 issue 的主题取最先的那一类。
const SIGNOFF_KIND_PRIORITY = ['product', 'security', 'pluginBase', 'rules', 'coldUpdate', 'arch'];

/**
 * 服务器复核没认到放行(Approve 被撤销、评论被删、名单变化)时只回 outcome=protected、不带作者提醒回执;
 * 轮次汇总(collectRoundResults)要求受保护路径的结果有提醒终态,缺了会让整轮 finalize 抛错。
 * 这里补上:沿用前置判门这一轮的回执(Mini 已经发过提醒),丢了就记失败并重试。纯函数,不改入参。
 */
export function withProtectedAuthorNotice(result, { gateResult = null, head = '' } = {}) {
  if (result?.outcome !== 'protected' || result.authorNotice) return result;
  const authorNotice = gateResult?.authorNotice
    ?? { kind: 'protected-path', status: 'failed', head, reason: '服务器复核没认到放行,前置提醒回执已丢失(中断恢复)' };
  return { ...result, authorNotice, ...(authorNotice.status === 'failed' ? { retry: true } : {}) };
}

/** 改了受保护路径(.github 等)?context 的 protectedPath 为准;旧 context 退回 auto 分流。 */
export function isProtectedPathHit(ctx) {
  if (ctx?.protectedPath?.files?.length > 0) return true;
  const auto = ctx?.auto ?? {};
  return (auto.action === 'signoff-gate' ? auto.fallback?.action : auto.action) === 'skip-protected-path';
}

/**
 * 受保护路径放行后要不要派服务器写 review-pr check。纯函数,round.mjs 用它决定派发还是补关 issue:
 * 只有判门结果是 protected、人工放行成立、当前 head 没有维护者 Request Changes 时才考虑;
 * review-pr 已是 success(checkDone)就不再派,改为补关确认 issue(服务器关失败的兜底)。
 */
export function toProtectedDispatch({ decision, protectedPath, checkDone = false } = {}) {
  const eligible = decision?.stage === 'protected' && decision?.outcome === 'protected' &&
    Boolean(protectedPath?.released) && protectedPath?.waitingForAuthor !== true;
  return { dispatch: eligible && !checkDone, closeIssue: eligible && checkDone };
}

/**
 * signoff-release 的参数。带 --close-issue 的 action 只在 hold 标记指向的 issue 绑定本 PR 时才保留该开关:
 * 标记评论任何人都能发,指向别的 PR 的 issue 时关了会越权(终审 F1)。判据来自 context 对 heldIssue 的评估
 * (releaseUntrusted=issue-not-bound);读不到 issue 或编号对不上也不关。没绑定:不关、不评论,返回 warning。
 */
export function toSignoffReleaseArgs({ action, pr, held, heldIssue, bindings = [], payloadFile = '' } = {}) {
  const base = [String(pr), '--labels-only'];
  if (action?.mode !== 'labels-only-close-issue') return { args: [...base, ...bindings] };
  // [MIVO-PATCH protected-author-release] 自动放行关 issue 时带说明文案文件({ closeCommentBody });其余动作不带。
  const closeArgs = ['--close-issue', ...(action.autoRelease && payloadFile ? ['--payload-file', payloadFile] : [])];
  if (!held?.issueUrl) return { args: [...base, ...closeArgs, ...bindings] };
  const reason = !heldIssue || heldIssue.state == null || heldIssue.number !== held.issueNumber ? 'issue-unverified'
    : heldIssue.releaseUntrusted === 'issue-not-bound' ? 'issue-not-bound' : null;
  if (reason) {
    return { args: [...base, ...bindings], warning: `hold 标记指向的 issue #${held.issueNumber ?? '?'} 未通过绑定本 PR 的校验(${reason}),没有评论也没有关闭` };
  }
  return { args: [...base, ...closeArgs, ...bindings] };
}

/**
 * [MIVO-PATCH protected-author-release] 作者是维护者、受保护路径自动放行时,Mini 不发「转人工审核」提醒,
 * 作者提醒回执直接记 deduplicated(指纹带作者),让轮次汇总对 outcome=protected 的终态校验通过。
 */
export function toAutoReleaseNotice({ head = '', by = '' } = {}) {
  return { kind: 'protected-path', status: 'deduplicated', head, fingerprint: `author-maintainer:${String(by).toLowerCase()}`, reason: 'author-maintainer-auto-release' };
}

/**
 * 受保护路径作者提醒回执(kind=protected-path)只对 outcome=protected 有意义:派发前被挡、服务器 run 被取消、
 * 作者中途推新 head 时结果会被改成 error / state-changed 而回执还跟着 gateResult 展开,
 * review-round 的 validateProtectedPathAuthorNotice 会抛「非受保护路径卡点却记录了受保护路径提醒」。写任务结果前统一清掉。
 * 纯函数,不改入参。
 */
export function dropStaleProtectedNotice(result) {
  if (result?.outcome === 'protected' || result?.authorNotice?.kind !== 'protected-path') return result;
  const { authorNotice, ...rest } = result;
  return rest;
}

/**
 * 前置判门这一轮没发出 notice(issue / 评论创建失败)会在 gateResult 里标 retry;同轮派了 protected-approve,
 * 采用服务器结果后这个标记丢了,通报就此静默缺失。protected 结果沿用它,其它结果不动。纯函数,不改入参。
 */
export function withProtectedGateRetry(result, gateResult) {
  if (result?.outcome !== 'protected' || gateResult?.retry !== true || result.retry === true) return result;
  return { ...result, retry: true };
}

/** 关掉存量 protected issue 时留的那句说明(经 signoff-release 的 payload 文件 closeCommentBody 带过去)。 */
export function toAutoReleaseCloseComment({ pr, url, by } = {}) {
  return `作者为维护者，按新规则自动放行：受保护路径改动不再等人工审核，审查机已直接放行（作者 @${by}）。本确认 issue 不再需要。关联 PR:#${pr}(${url})。本 issue 由 review-pr 流程自动关闭。`;
}

/**
 * @returns {{
 *   stage: 'signoff'|'threads'|'security'|'protected'|'format'|'ci'|'gate'|'review',
 *   outcome: string|null,      // pr-worker OUTCOMES;review 时为 null
 *   reason: string,
 *   actions: Array<{script:string, kind?:string, mode?:string}>,  // 需要执行的 Cindy 写脚本
 *   tier?: string,
 * }}
 */
export function decideGate(ctx) {
  return toMergeStateGate(ctx, decideGatePrerequisites(ctx));
}

// 要送审的结论(stage=review)先看 GitHub 算没算完这个 PR 能不能合并(#171):
// mergeStateStatus 或 mergeable 是 UNKNOWN 时先不派服务器审查,记 mergeable-pending(判门后提前释放,下一轮带 retry 重判);
// 算完有冲突(DIRTY / CONFLICTING)判 conflict;其余(含 BLOCKED)照常送审。其他结论不动。
// 动作:只保留确认门的动作(signoff-hold / signoff-release / close-product-issue 等),去掉送审路径的 request-changes
// (缺证据 / 交接文件不完整的打回),下一轮重判时按同一状态重新算出,不会丢。
export function toMergeStateGate(ctx, decision) {
  if (decision?.stage !== 'review') return decision;
  const meta = ctx?.meta ?? {};
  const actions = (decision.actions ?? []).filter((action) => action?.script !== 'request-changes');
  if (meta.mergeStateStatus === 'DIRTY' || meta.mergeable === 'CONFLICTING') {
    return { stage: 'gate', outcome: 'conflict', reason: `与 base 有冲突(mergeStateStatus=${meta.mergeStateStatus ?? '?'},mergeable=${meta.mergeable ?? '?'})`, actions };
  }
  if (meta.mergeStateStatus === 'UNKNOWN' || meta.mergeable === 'UNKNOWN') {
    return { stage: 'gate', outcome: 'mergeable-pending',
      reason: `GitHub 还没算完能否合并(mergeStateStatus=${meta.mergeStateStatus ?? '?'},mergeable=${meta.mergeable ?? '?'}),先不送审,下一轮重判`, actions };
  }
  return decision;
}

function decideGatePrerequisites(ctx) {
  if (!ctx?.ok) return { stage: 'error', outcome: 'error', reason: ctx?.error || 'context 读取失败', actions: [] };
  const signoff = ctx.signoff ?? {};
  const gate = ctx.gate ?? {};
  const auto = ctx.auto ?? {};
  const security = ctx.security ?? {};
  const labels = signoff.labels ?? {};
  const triggers = signoff.triggers ?? [];

  // 0. 凭证硬命中:最先打回(context 不让维护者门包裹它)。
  if ((security.hardHitCount ?? 0) > 0) {
    const stale = auto.action === 'skip-stale-pushback';
    return {
      stage: 'security', outcome: 'security',
      reason: stale
        ? `凭证/密钥硬命中 ${security.hardHitCount} 处,上次已打回且作者未提交新 commit`
        : `凭证/密钥硬命中 ${security.hardHitCount} 处,打回要求移除并轮换`,
      actions: stale ? [] : [{ script: 'request-changes', gateKind: 'security' }],
    };
  }

  // 1. 维护者确认门
  const exempt = signoff.authorExempt === true || ctx.approvalPolicy?.authorIsMaintainer === true;
  // [MIVO-PATCH team-admin-exempt] 当前 head 格式门与安全门均已通过时,若 PR 上仍挂着审查机自己此前发的
  // kind=format 门禁打回(例如此前误判缺界面证据),在任意非安全门路径上都先自动 dismiss,不靠作者推新提交。
  const staleFormatGateIds = Array.isArray(gate.staleFormatGateReviewIds) ? gate.staleFormatGateReviewIds : [];
  const signoffActions =
    ctx.format?.formatPass === true && (security.hardHitCount ?? 0) === 0 && staleFormatGateIds.length > 0
      ? [{ script: 'dismiss-stale-format-review' }]
      : [];
  const protectedHit = isProtectedPathHit(ctx);
  // [MIVO-PATCH protected-author-release] 作者是维护者(context 的 authorSignoffExempt)时,context 把 protectedPath.released
  // 直接算成 via=author-maintainer。这里只认 context 的结论,不自己判作者身份;读不到这个结论就按下面的人工审核流程走(从严)。
  const authorRelease = ctx.protectedPath?.released?.via === 'author-maintainer' ? ctx.protectedPath.released : null;
  const autoRelease = protectedHit && authorRelease ? { by: authorRelease.by } : null;
  if (protectedHit) {
    // 受保护路径:前置审查开确认 issue 转人工审核,放行前审查机不写绿。
    // 放行信号(维护者 Approve / issue 上的 Slack 或 GitHub「同意放行」)统一由 context 的 protectedPath 算好。
    // 它的确认门触发(如 .github/workflows 同时命中 security)并入这一个 issue,不再另开普通 hold。
    // 作者是维护者:开 notice issue(建完即关、不挂标签,Slack 照常通报),自动放行,不等任何人。
    const protectedPath = ctx.protectedPath ?? {};
    if (protectedPath.waitingForAuthor) {
      if (labels.hasAnyLabel) signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
      return {
        stage: 'signoff', outcome: 'changes-requested',
        reason: '维护者在当前 head 上 Request Changes,等待作者修改',
        actions: signoffActions,
      };
    }
    if (autoRelease) {
      const heldIssue = signoff.heldIssue ?? null;
      if (!signoff.held) {
        signoffActions.push({ script: 'signoff-hold', mode: 'full', kind: 'protected', issueMode: 'notice' });
      } else if (heldIssue?.state === 'OPEN' && heldIssue.mode !== 'notice') {
        // 存量:此前按人工审核 hold 住的 protected issue(或更早的普通确认 issue),新规则下不再有人要管它。
        // 关掉并留一句说明(同时摘残留标签);关闭前 toSignoffReleaseArgs 仍会核对 issue 绑定本 PR。
        signoffActions.push({ script: 'signoff-release', mode: 'labels-only-close-issue', autoRelease });
      } else if (labels.hasAnyLabel) {
        signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
      }
    } else if (!protectedPath.released || !signoff.held) {
      // 从未 hold 过即使已放行也开完整 protected issue,让确认记录落在 GitHub。
      // 已有确认 issue 且仍可复用(不是通知 issue、没关闭)只补标签;否则开完整的新 issue。
      const heldIssue = signoff.heldIssue ?? null;
      const reusable = Boolean(signoff.held) && heldIssue?.mode !== 'notice' && heldIssue?.state !== 'CLOSED';
      signoffActions.push({ script: 'signoff-hold', mode: reusable ? 'labels-only' : 'full', kind: 'protected', issueMode: 'protected' });
    }
    if (!autoRelease && protectedPath.released && labels.hasAnyLabel) {
      // 放行后只摘标签。确认 issue 等服务器把 review-pr 写成功后再关(round 的 toProtectedDispatch)。
      signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
    }
  } else if (exempt) {
    // 豁免名单作者碰到确认门:不拦,但开一个通知 issue 让维护者看见(每个 PR 一次,创建后即关闭、不挂标签)。
    if (triggers.length > 0 && !signoff.held) {
      const kind = SIGNOFF_KIND_PRIORITY.find((k) => triggers.some((t) => t.kind === k)) ?? triggers[0].kind;
      signoffActions.push({ script: 'signoff-hold', mode: 'full', kind, issueMode: 'notice' });
    }
    if (labels.hasAnyLabel) signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
  } else {
    const blocking = triggers.filter((t) => t.blocking);
    const waiting = triggers.some((t) => t.waitingForAuthor);
    const released = triggers.length > 0 && triggers.every((t) => !t.blocking && t.released);
    if (blocking.length > 0) {
      const kind = signoff.currentBlocker?.kind ?? blocking[0].kind;
      signoffActions.push(signoff.held
        ? { script: 'signoff-hold', mode: 'labels-only', kind }
        : { script: 'signoff-hold', mode: 'full', kind });
      return {
        stage: 'signoff', outcome: 'maintainer-signoff',
        reason: `维护者确认门在拦:${blocking.map((t) => `${t.kind}(${t.detail})`).join('、')}`,
        actions: signoffActions, kind,
      };
    }
    if (waiting) {
      if (labels.hasAnyLabel) signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
      return {
        stage: 'signoff', outcome: 'changes-requested',
        reason: '维护者在当前 head 上 Request Changes,等待作者修改',
        actions: signoffActions,
      };
    }
    if (released && labels.hasAnyLabel) signoffActions.push({ script: 'signoff-release', mode: 'labels-only-close-issue' });
    if (triggers.length === 0) {
      // 触发全部消失:收掉旧讨论 issue(脚本自己核对 issue 仍 OPEN)并摘掉残留标签。
      if (signoff.held) signoffActions.push({ script: 'close-product-issue', mode: 'no-longer-required' });
      if (labels.hasAnyLabel) signoffActions.push({ script: 'signoff-release', mode: 'labels-only' });
    }
  }

  // 2. 未解决 thread。只剩机器人(Greptile 等)留的 thread 时照样送审,但不放行(2026-10-15 #927:
  //    3 条 Greptile thread 没关,审查机一次没审,PR 被强合)。审查机自己带标记的旧 thread 同口径(#114)。
//    合并仍由组织规则要求 thread 全部 resolve。
  const unresolved = gate.unresolvedThreads?.length ?? gate.unresolvedThreadCount ?? 0;
  const threadsResult = { stage: 'threads', outcome: 'threads-unresolved', reason: `${unresolved} 条 conversation 未 resolve`, actions: signoffActions };
  const threadPendingGates = toPendingThreadGates(gate, unresolved, ctx.reviewerIdentity ?? ctx.approvalPolicy?.viewer);
  if (unresolved > 0 && threadPendingGates === null) return threadsResult;
  const pendingGates = threadPendingGates ?? [];
  const reviewableThreadsOnly = pendingGates.length > 0;
  // [self-findings] 作者就是审查账号、审查机已在当前 head 发过问题清单、自己留的 thread 还没 resolve:
  // 再审只会得到同样结论、再开一条 thread、再触发下一轮(#1191 同一 head 送审 16 次)。按 thread 卡住,
  // 等作者推新提交;审查机的 thread 全部 resolve 后照常重审,与他人 PR「viewer 自己的 CR + thread 全 resolve → 重审」同口径。
  if (pendingGates.includes('reviewer-threads') && gate.selfFindingsAtHead) {
    return { ...threadsResult,
      reason: `审查机已在当前 head 发过问题清单(作者即审查账号,发不了 Request Changes),${unresolved} 条 conversation 未 resolve;等作者推新提交,不重复送审` };
  }

  // 3. 受保护路径 / 格式 / CI / 其他前置门(沿用 context.auto 的确定性分流)
  const withSignoff = (decision) => ({ ...decision, actions: [...signoffActions, ...(decision.actions ?? [])] });
  const action = auto.action === 'signoff-gate' ? auto.fallback?.action : auto.action;
  const reason = auto.action === 'signoff-gate' ? auto.fallback?.reason : auto.reason;
  // 只缺界面证据、其他前置门都过时:照样打回要证据,同时送审代码(2026-10-15 #926/#935 因缺截图零审查被强合)。
  // 审查没有 P0/P1 也不 Approve,等证据补上后重审放行。
  const evidenceOnly = ['pushback-format', 'skip-stale-pushback'].includes(action) && isEvidenceOnly(ctx) && otherGatesClear(gate, reviewableThreadsOnly);
  // [handoff] 交接文件不完整(只在 review-features.json handoff.mode=enforce 且 Mivo 门为 enforce 时成立):同样照审 + 打回 + 不放行。
  const handoffReasons = toHandoffPending(ctx.mivoHandoff);
  const handoffUntold = ctx.meta?.reviewDecision !== 'CHANGES_REQUESTED';
  if (evidenceOnly) {
    const evidenceUntold = action === 'pushback-format' || ctx.meta?.reviewDecision !== 'CHANGES_REQUESTED';
    return withSignoff({ stage: 'review', outcome: null, reason: `${formatReason(ctx)};代码照审,补齐前不放行`,
      actions: evidenceUntold ? [{ script: 'request-changes', gateKind: 'format' }] : [],
      tier: ctx.review?.tier ?? 'standard', pendingGates: ['ui-evidence', ...(handoffReasons.length ? ['handoff'] : []), ...pendingGates] });
  }
  // 只剩可送审的 thread、但还有别的卡点:走 classifyGateBlock 的按真实卡点给结论(冲突、CI、机器人静默期没过=bot-pending 等),
  // 与没有这些 thread 时一样。以前这里一律记 threads-unresolved(不重试),静默期结束后 PR 不再被重判(#167)。
  if (reviewableThreadsOnly && action !== 'review' && !GATE_BLOCK_ACTIONS.has(action)) return threadsResult;
  switch (action) {
    case 'skip-protected-path':
      // 自动放行不发「转人工审核」提醒;作者提醒回执由 round 用 toAutoReleaseNotice 补。
      if (autoRelease) {
        return withSignoff({ stage: 'protected', outcome: 'protected', reason: `受保护路径:作者为维护者(${autoRelease.by}),自动放行`, actions: [], autoRelease });
      }
      return withSignoff({ stage: 'protected', outcome: 'protected', reason, actions: [{ script: 'notify-protected' }] });
    case 'pushback-format':
      return withSignoff({ stage: 'format', outcome: 'format', reason: formatReason(ctx), actions: [{ script: 'request-changes', gateKind: 'format' }] });
    case 'skip-stale-pushback': {
      // 「已打回过」也算上了评论形式的弱打回(如旧的维护者确认提醒)。缺界面证据时若 PR 上没有生效的
      // Request Changes,作者从没收到过补证据的要求:打回一次;打回后 reviewDecision 变成 CHANGES_REQUESTED,不会重复。
      const evidenceUntold = ctx.format?.formatPass === false && ctx.format?.uiEvidenceRequired === true &&
        ctx.meta?.reviewDecision !== 'CHANGES_REQUESTED';
      if (evidenceUntold) {
        return withSignoff({ stage: 'format', outcome: 'format', reason: formatReason(ctx), actions: [{ script: 'request-changes', gateKind: 'format' }] });
      }
      return withSignoff({ stage: 'format', outcome: ctx.format?.formatPass === false ? 'format' : 'changes-requested', reason, actions: [] });
    }
    case 'approve-workflows':
      return withSignoff({ stage: 'ci', outcome: 'ci-pending', reason, actions: [{ script: 'approve-workflows' }] });
    case 'skip-workflow-ci-change':
      return withSignoff({ stage: 'ci', outcome: 'ci-pending', reason, actions: [] });
    case 'skip-stale-rebase':
      return withSignoff({ stage: 'gate', outcome: 'rebase', reason, actions: [{ script: 'notify-rebase' }] });
    case 'skip-gate':
    case 'skip-structural-block':
    case 'bypass-structural-block':
      return withSignoff(classifyGateBlock(ctx, reason));
    case 'review':
      // [verdict-overruled-at-head] 这次送审只是为了放行审查身份自己的旧 CR(自解死锁),而当前 head 已经审过、结论是「核对员推翻了全部卡点,不 Approve」:
      // 服务器对同一份代码不会换结论,重审只会再发一条评论、旧 CR 还在,下一轮又送审(#1920 同一 head 3 次)。等作者推新提交,或维护者 Approve / dismiss 旧 CR。
      if (gate.selfBlockedResolvable === true && gate.overruledAtHead) {
        return withSignoff({ stage: 'gate', outcome: 'merge-blocked', actions: [],
          reason: `审查机已在当前 head(${String(ctx.meta?.headRefOid ?? '').slice(0, 7)})审过:核对员推翻了全部卡点,按规则不 Approve,审查身份的旧 Request Changes 还在;等作者推新提交,或维护者 Approve / dismiss,不重复送审` });
      }
      if (handoffReasons.length) {
        return withSignoff({ stage: 'review', outcome: null, tier: ctx.review?.tier ?? 'standard',
          reason: `交接文件不完整(${handoffReasons.length} 处);代码照审,补齐前不放行`,
          actions: handoffUntold ? [{ script: 'request-changes', gateKind: 'handoff' }] : [], pendingGates: ['handoff', ...pendingGates] });
      }
      return withSignoff({ stage: 'review', outcome: null, actions: [], tier: ctx.review?.tier ?? 'standard',
        ...(pendingGates.length
          ? { reason: `只剩 ${unresolved} 条${threadAuthorText(pendingGates)}留的 conversation 未 resolve;代码照审,resolve 前不放行`, pendingGates }
          : { reason: '前置门全部通过,送服务器审查' }) });
    default:
      return withSignoff({ stage: 'error', outcome: 'error', reason: `未知的 auto.action:${action ?? '(empty)'}`, actions: [] });
  }
}

// decideGate 里交给 classifyGateBlock 的 auto.action。
const GATE_BLOCK_ACTIONS = new Set(['skip-gate', 'skip-structural-block', 'bypass-structural-block']);

// 审查机自己留的 thread 首条评论里的标记前缀(finding.mjs 写入;这里只认字面前缀,不要求完整 key/round/head)。
const REVIEWER_FINDING_MARKER = '<!-- mivo-finding key=';

/**
 * 未 resolve 的 thread 能否只作「送审但不放行」处理。
 * 返回 null:有人/未知/不合格的 thread,照旧硬拦;[]:没有未 resolve 的 thread;
 * 非空数组:全部 thread 都属于可送审的两类,按固定顺序给出挂起原因。
 *  - bot-threads:首条评论作者是 Bot(context.mjs 的 isBot),且不是审查身份。
 *  - reviewer-threads:首条评论作者在审查身份集合里(context.reviewerIdentity;旧 context 只有 approvalPolicy.viewer 就是单账号集合),
 *    且首条正文带 mivo-finding 标记。审查账号换成 bot 后也是 Bot,所以这条要先于普通 bot 判。
 * 读不到明细、数量对不上、身份集合为空、首评缺作者/正文,一律按有人的算。
 */
function toPendingThreadGates(gate, unresolved, viewer) {
  if (unresolved <= 0) return [];
  const threads = gate.unresolvedThreads;
  if (!Array.isArray(threads) || threads.length !== unresolved) return null;
  const identity = toReviewIdentity(viewer);
  let bot = false;
  let reviewer = false;
  for (const t of threads) {
    const first = Array.isArray(t?.comments) ? t.comments[0] : null;
    if (isReviewIdentity(first?.author, identity) && typeof first?.body === 'string' && first.body.includes(REVIEWER_FINDING_MARKER)) { reviewer = true; continue; }
    if (t?.isBot === true) { bot = true; continue; }
    return null;
  }
  return [...(bot ? ['bot-threads'] : []), ...(reviewer ? ['reviewer-threads'] : [])];
}

function threadAuthorText(pendingGates) {
  const bot = pendingGates.includes('bot-threads');
  const reviewer = pendingGates.includes('reviewer-threads');
  if (bot && reviewer) return '机器人或审查机自己';
  return reviewer ? '审查机自己' : '机器人';
}

// 格式门唯一的问题是缺界面证据(与 buildGatePushback 的 evidenceOnly 同口径)。
function isEvidenceOnly(ctx) {
  return ctx.format?.formatPass === false && ctx.format?.uiEvidenceRequired === true && (ctx.format?.formatIssues ?? []).length === 1;
}

// 格式门之外的前置门(冲突、CI、他人 CR、bot 静默期、rebase 等)都过了;只剩机器人/审查机自己 thread 的不算卡。
const THREAD_BLOCKER_RE = /条 conversation 未 resolve/;
function otherGatesClear(gate, reviewableThreadsOnly) {
  if (gate.gatePass === true) return true;
  const blockers = gate.blockers ?? [];
  return reviewableThreadsOnly && blockers.length > 0 && blockers.every((b) => THREAD_BLOCKER_RE.test(String(b)));
}

/** 送审但不能放行的前置门 → 给作者看的说明。 */
export const PENDING_GATE_TEXT = {
  'ui-evidence': 'PR 描述里还缺改动后的界面证据(截图/录屏或 HTML)',
  handoff: 'PR 还缺有效的交接文件(docs/pr/<PR号>/review.md 与 qa.md)',
  'bot-threads': '还有机器人(如 Greptile)留的讨论没有 resolve',
  'reviewer-threads': '还有审查机自己留的讨论没有 resolve',
};

const AUTHOR_SELF_APPROVAL_CODE = 'independent-approval-required';
// approve-reviewed-pr 里「没读全」的拦截:读失败不是确定的拦截,下一轮重读可能就过了。
const UNCERTAIN_APPROVAL_CODES = new Set(['authority-unverified', 'viewer-unverified', 'threads-unverified', 'reviews-unverified']);

/**
 * 作者就是审查账号(自己的 PR)时 Approve 必被拒(independent-approval-required),审查机改以评论发报告。
 * 但只有「除这一条外没有别的拦截项」才能挂 review:merge-ready、写 success;还有未 resolve 的讨论、别人的 CR 等
 * 就该与「送审但不放行」一致(2026-10-17 #1081)。approve-reviewed-pr 的回执带逐项 failures:[{code, reason}]
 * (approval.code 只取第一个真拦截,不够用)。读不到明细(旧回执、缺字段、形状不对)一律按「还有别的拦截项」处理。
 * @returns {{authorOnly: boolean, others: Array<{code: string, reason: string}>, retry: boolean}}
 *   others = 作者自批之外的拦截项;retry = 其中有读取不确定的项,值得下一轮重读。纯函数,不改入参。
 */
export function toAuthorSelfApproval(approvalResult) {
  const failures = approvalResult?.failures;
  const readable = Array.isArray(failures) && failures.length > 0 &&
    failures.every((f) => typeof f?.code === 'string' && f.code !== '' && typeof f?.reason === 'string' && f.reason !== '') &&
    failures.some((f) => f.code === AUTHOR_SELF_APPROVAL_CODE);
  if (!readable) return { authorOnly: false, others: [{ code: 'failures-unreadable', reason: '拦截项明细读不到,无法确认只剩作者自批这一项' }], retry: true };
  const others = failures.filter((f) => f.code !== AUTHOR_SELF_APPROVAL_CODE).map(({ code, reason }) => ({ code, reason }));
  return { authorOnly: others.length === 0, others, retry: others.some((f) => UNCERTAIN_APPROVAL_CODES.has(f.code)) };
}

/**
 * 挂 review:merge-ready 之前按实时门禁复核(2026-10-17 补审):已 Approve 路径用 finish 带回的 preMerge,作者自批路径补跑 pre-merge-check。
 * 只拦确定的负面——CI 失败、conversation 未 resolve、与 base 冲突、head/base 在复核时已变;CI 在跑/awaiting/unknown、机器人没说完、
 * canMerge=false(review-only 下「等维护者 Approve」是常态)都不拦。读不到(缺失、ok:false、thread 没读全)拦并标 retry。
 * 代码扫描 / 代码质量门(2026-10-18,#1025):目标分支的组织规则要求 CodeQL 时,它必须是明确的 success;neutral(含「configuration not found」)、
 * failure、进行中、缺失、读不到都不挂(GitHub 自己会挡合并,标签不能先说能合),这一道不标 retry。判据与唤醒口径见 code-scan.mjs。
 * 拦下后标签由 Mini 在门禁恢复、重新送审时再加回(同 head 沿用结论)。纯函数。
 * @returns {{blockers: Array<{code: string, reason: string}>, retry: boolean}}
 */
export function toMergeReadyGateBlockers(preMerge) {
  if (!preMerge || typeof preMerge !== 'object') {
    return { blockers: [{ code: 'pre-merge-missing', reason: '合并前门禁复核结果缺失,无法确认 CI、讨论和冲突' }], retry: true };
  }
  if (preMerge.ok === false) {
    return { blockers: [{ code: 'pre-merge-failed', reason: `合并前门禁复核没有完成:${String(preMerge.error ?? preMerge.reason ?? '未知').slice(0, 200)}` }], retry: true };
  }
  const blockers = [];
  let retry = false;
  if (preMerge.headVerified === false || preMerge.baseVerified === false) {
    blockers.push({ code: 'head-or-base-changed', reason: '复核时 head 或 base 已变化' });
    retry = true;
  }
  const unresolved = preMerge.unresolvedThreads?.length ?? 0;
  if (preMerge.threadsVerified === false) {
    blockers.push({ code: 'threads-unverified', reason: 'review thread 状态未完整读取' });
    retry = true;
  } else if (unresolved > 0) {
    blockers.push({ code: 'threads-unresolved', reason: `仍有 ${unresolved} 条 conversation 未 resolve` });
  }
  if (preMerge.ci?.status === 'failed') {
    blockers.push({ code: 'ci-failed', reason: `CI 失败${preMerge.ci.reason ? `:${String(preMerge.ci.reason).slice(0, 160)}` : ''}` });
  }
  if (preMerge.mergeStateStatus === 'DIRTY' || preMerge.mergeable === 'CONFLICTING') {
    blockers.push({ code: 'conflict', reason: '与 base 有冲突' });
  }
  // 代码扫描门不标 retry(见 code-scan.mjs):等 CodeQL 的结果靠 Mini 的 wakeCodeScanPrs 对照三态唤醒,不靠每轮重新派发
  blockers.push(...toCodeScanGate(preMerge.codeScanning).blockers);
  return { blockers, retry };
}

/**
 * 服务器评估代码扫描门的三态({required: true, state: 'pass'|'fail'|'transient'}),随结果回传给 Mini 做唤醒基线:
 * CodeQL 在 success / neutral 之间变化不改 PR 指纹,Mini 靠它对照(见 code-scan.mjs 的 toCodeScanWake)。
 * 规则不要求、复核结果缺失或没完成时返回 null(没有可对照的)。纯函数。
 */
export function toCodeScanWatch(preMerge) {
  if (!preMerge || typeof preMerge !== 'object' || preMerge.ok === false) return null;
  const state = toCodeScanWakeState(toCodeScanGate(preMerge.codeScanning));
  return state ? { required: true, state } : null;
}

// 稳定、由人驱动的卡点:出现时之前的审查通过结论不再成立,标签该摘。不含瞬态(CI 在跑、机器人没说完、读失败)——
// 否则 CI 重跑一次标签就被摘、审查通过后又加回来,来回抖动;也不含 protected(受保护路径走自己的放行信号)。
const STALE_MERGE_READY_OUTCOMES = new Set([
  'conflict', 'threads-unresolved', 'changes-requested', 'maintainer-signoff', 'security', 'format', 'ci-failed', 'rebase', 'retarget',
]);

/**
 * Mini 每轮判门后,review:merge-ready 标签还该不该留。标签的含义是「当前 head/base 的审查回执、CI、安全、讨论和依赖门都过」
 * (pr-rules.json mergeReady._comment),新提交或门禁失效必须撤销。head 变化由调用方另判;这里只看门禁:
 *   - 与 base 有冲突(mergeStateStatus=DIRTY / mergeable=CONFLICTING),不管判门先撞上了哪个卡点;
 *   - 判门停在稳定卡点(见 STALE_MERGE_READY_OUTCOMES)。stage=review(含只剩机器人 thread 的送审)交给服务器的 publishAdvisory;
 *   - 代码扫描 / 质量门稳定不通过(2026-10-18,codeScan 是 code-scan.mjs 的 toCodeScanGate 结果):neutral / failure 才摘,
 *     进行中、缺失、读不到不摘——CodeQL 重跑一次标签就被摘、跑完又加回会来回抖动。
 * 判门与冲突只用 context 已有字段,不多打 API;codeScan 由调用方在标签挂着时按需读(规则按 base 缓存,check run 一次 REST)。
 * GitHub 的 BLOCKED 多半只是「等维护者 Approve」,是带标签 PR 的常态,不算失效。
 * @returns {string|null} 失效原因;null = 不摘。
 */
// 受管的 status 组展示标签,与 review-pr/scripts/lib.mjs DISPLAY_LABELS 里 group=status 的名字一致(gates.test.mjs 核对)。
export const STATUS_LABELS = ['status:awaiting-author', 'status:conflict', 'status:ci-failed', 'status:threads-open', 'status:blocked-by-pr',
  'status:needs-human', 'status:auto-fixing', 'status:awaiting-bot-review', 'status:ci-running'];

/** 已关闭 / 合并 PR 的搜索结果 → 要删掉的 status 标签。只看受管 status 组,别的标签(touches、人工标签)不碰。 */
export function toClosedStatusLabelRemovals(items = [], managed = STATUS_LABELS) {
  const allowed = new Set(managed);
  return (items ?? []).flatMap((item) => {
    if (!item?.pull_request || item.state !== 'closed' || !Number.isSafeInteger(item.number)) return [];
    const labels = (item.labels ?? []).map((label) => label?.name).filter((name) => allowed.has(name));
    return labels.length ? [{ pr: item.number, labels }] : [];
  });
}

export function toStaleMergeReadyReason({ decision, meta, codeScan = null } = {}) {
  if (meta?.mergeStateStatus === 'DIRTY' || meta?.mergeable === 'CONFLICTING') {
    return `与 base 有冲突(mergeStateStatus=${meta.mergeStateStatus ?? '?'},mergeable=${meta.mergeable ?? '?'})`;
  }
  if (decision?.stage !== 'review' && STALE_MERGE_READY_OUTCOMES.has(decision?.outcome)) {
    return `判门未过:${decision.outcome}${decision.reason ? `(${decision.reason})` : ''}`;
  }
  return toStaleCodeScanReason(codeScan);
}

function formatReason(ctx) {
  const issues = ctx.format?.formatIssues ?? [];
  return issues.length ? `格式门未通过:${issues.join(';')}` : '格式门未通过';
}

/** skip-gate 的具体卡点 → pr-worker OUTCOMES。优先级:冲突 → 他人 CR → CI → bot → retarget → 其他。 */
export function classifyGateBlock(ctx, reason) {
  const gate = ctx.gate ?? {};
  const blockClass = gate.blockClass ?? 'none';
  const ciStatus = gate.ci?.status;
  if (blockClass === 'conflict' || ctx.meta?.mergeStateStatus === 'DIRTY') return { stage: 'gate', outcome: 'conflict', reason, actions: [] };
  if (blockClass === 'review-changes-requested') return { stage: 'gate', outcome: 'changes-requested', reason, actions: [] };
  if (ciStatus === 'failed' || blockClass === 'ci-failed') return { stage: 'ci', outcome: 'ci-failed', reason, actions: [{ script: 'retry-ci' }] };
  if (ciStatus === 'pending' || ciStatus === 'awaiting' || blockClass === 'ci-pending' || blockClass === 'workflow-awaiting') {
    return { stage: 'ci', outcome: 'ci-pending', reason, actions: [] };
  }
  if (ciStatus === 'unknown' || blockClass === 'ci-unknown') return { stage: 'ci', outcome: 'ci-unknown', reason, actions: [] };
  if (gate.botSettle && gate.botSettle.settled === false) return { stage: 'gate', outcome: 'bot-pending', reason, actions: [] };
  if (ctx.meta?.needsRetarget) return { stage: 'gate', outcome: 'retarget', reason, actions: [] };
  if ((gate.reviewerPushbacks ?? []).some((p) => p.signal === 'strong' && !p.hasNewerCommit)) {
    return { stage: 'gate', outcome: 'changes-requested', reason, actions: [] };
  }
  if (blockClass === 'stale-rebase-unknown') return { stage: 'gate', outcome: 'error', reason, actions: [], retry: true };
  return { stage: 'gate', outcome: 'merge-blocked', reason, actions: [] };
}

/**
 * 确认 issue / PR 首评文案(Mivo 现有固定模板,见方案附录 A)。不调用模型。
 * mode:normal = 普通确认门;protected = 受保护路径(转人工审核);notice = 豁免作者的通知。
 * 三种模式的 issue 骨架一致(标题前缀「维护者确认 · PR #」+ 三段 ### ),Mivo parseSignoffIssue 靠它解析;
 * 正文里不能出现「关联 PR:#」(footer 由 signoff-hold 追加,解析取最后一处)。
 */
export function buildSignoffPayload(ctx, kind, mode = 'normal') {
  const pr = ctx.pr;
  const title = ctx.meta?.title ?? '';
  const author = ctx.meta?.author ?? '';
  const isProtected = mode === 'protected';
  // [MIVO-PATCH protected-author-release] 受保护路径的 notice:作者是维护者,自动放行,只通知。
  const isProtectedNotice = mode === 'notice' && kind === 'protected';
  const protectedFileList = (ctx.protectedPath?.files ?? []).slice(0, 5).join(' / ');
  const trigger = isProtected
    ? { detail: `改动受保护路径 ${protectedFileList}(转人工审核)`, files: ctx.protectedPath?.files ?? [] }
    : isProtectedNotice
      ? { detail: `改动受保护路径 ${protectedFileList}(作者为维护者，自动放行)`, files: ctx.protectedPath?.files ?? [] }
      : (ctx.signoff?.triggers ?? []).find((t) => t.kind === kind) ?? ctx.signoff?.currentBlocker ?? {};
  const blockingKinds = (ctx.signoff?.triggers ?? []).filter((t) => t.blocking).map((t) => t.kind);
  const files = [...(ctx.files ?? [])]
    .map((f) => ({ path: f.path, lines: (f.additions ?? 0) + (f.deletions ?? 0) }))
    .sort((a, b) => b.lines - a.lines);
  const triggerFiles = new Set([
    ...(trigger.uiFiles ?? []), ...(trigger.files ?? []), ...(trigger.pathFiles ?? []), ...(trigger.coreFilePaths ?? []),
  ]);
  const ranked = triggerFiles.size ? files.filter((f) => triggerFiles.has(f.path)) : files;
  const top = (ranked.length ? ranked : files).slice(0, 5);
  const changedSummary = top.length
    ? ['涉及文件(前 5 个,按改动行数):', ...top.map((f) => `- \`${f.path}\`(${f.lines} 行)`)].join('\n')
    : '';
  const confirmSection = isProtectedNotice
    ? [
      '- 本 issue 只是通知：作者是维护者，受保护路径改动按规则自动放行，不需要回复',
      '- 自动审查不审这类改动；审查机直接把 `review-pr` 检查写为通过',
    ]
    : mode === 'notice'
    ? ['- 本 issue 只是通知：作者在豁免名单内，维护者确认门不拦，PR 照常进入自动审查，不需要回复。']
    : [
      '- **通过**：在相关 Slack 会话留言「同意放行」、在本 issue 下评论「同意放行」，或直接在 PR 上 Approve；批一次一直有效',
      '- **需要修改**：Request Changes，作者改完后重新同意或重新 Approve 即放行',
      ...(isProtected ? ['- 本 PR 改了受保护路径，自动审查不审这类改动；放行后审查机把 `review-pr` 检查写为通过'] : []),
    ];
  const issueBody = [
    '### 触发原因',
    '',
    `**${kind}** — ${trigger.detail ?? ''}`,
    '',
    changedSummary,
    '',
    '### PR',
    ctx.meta?.url ?? '',
    '',
    '### 确认方式',
    '',
    ...confirmSection,
  ].join('\n');
  const topicList = isProtected
    ? KIND_TOPICS.protected
    : (blockingKinds.length ? blockingKinds : [kind]).map((k) => KIND_TOPICS[k] ?? k).join('、');
  const commentBody = isProtectedNotice
    ? [
      `本 PR 改了受保护路径（${(ctx.protectedPath?.files ?? []).slice(0, 5).join(' / ')}），作者是维护者，按规则自动放行（自动审查不审这类改动，审查机直接把 review-pr 写为通过）；已开通知 issue 告知维护者：{{ISSUE_URL}}`,
    ].join('\n')
    : mode === 'notice'
    ? [
      `本 PR 命中维护者确认门（触发类别：${KIND_TOPICS[kind] ?? kind}）。作者在豁免名单内，确认门不拦，PR 照常进入自动审查；已开通知 issue 告知维护者：{{ISSUE_URL}}`,
    ].join('\n')
    : isProtected
      ? [
        `本 PR 改了受保护路径（${(ctx.protectedPath?.files ?? []).slice(0, 5).join(' / ')}），自动审查不审这类改动，**已转人工审核**。`,
        '',
        '维护者在确认 issue 下评论「同意放行」、在 Slack 讨论串回复「同意放行」，或直接在 PR 上 Approve 后，审查机会把 review-pr 写成通过；批一次之后再推新提交不用重批。',
        '',
        '确认 issue：{{ISSUE_URL}}',
      ].join('\n')
      : [
        `本 PR 需要**维护者确认**（触发类别：${topicList}）。`,
        '',
        '请维护者审阅后**直接在 PR 上 Approve** 表示确认，或在 Slack 讨论串、讨论 issue 下回复「同意放行」；如需作者修改，请 Request Changes 并写明要求。',
        '',
        '讨论 issue：{{ISSUE_URL}}',
      ].join('\n');
  return { issueTitle: `维护者确认 · PR #${pr} ${title}`.trim(), issueBody, commentBody, author };
}

/** 格式门 / 凭证门的打回正文(Cindy 口径:凭证只写文件/行号/类型,不引用原文)。 */
export function buildGatePushback(ctx, gateKind) {
  const author = ctx.meta?.author ? `@${ctx.meta.author} ` : '';
  if (gateKind === 'security') {
    const hits = ctx.security?.hardHits ?? [];
    const lines = hits.map((h) => `- \`${h.file}\` 第 ${h.line} 行:${h.kind}`);
    return {
      body: [
        `${author}这个 PR 的改动里有疑似真实凭证/密钥(${hits.length} 处),自动审查先打回,不进入代码审查。`,
        '',
        ...lines,
        '',
        '请移除这些内容并清理分支历史(凭证一旦推到远端就应视为已泄露,请同时轮换)。改完推送后,下一轮 auto-review 会自动重新审查这个 PR。',
      ].join('\n'),
      comments: hits.filter((h) => h.file && !/^PR (title|body)$/.test(h.file) && Number.isInteger(h.line) && h.line > 0)
        .map((h) => ({ path: h.file, line: h.line, side: 'RIGHT', body: `[P0] 疑似真实凭证(${h.kind})。请移除并轮换,不要只在后续 commit 里删掉。` })),
    };
  }
  if (gateKind === 'handoff') {
    const reasons = toHandoffPending(ctx.mivoHandoff, { firstReview: ctx.mivoHandoff?.firstReview === true });
    const paths = ctx.mivoHandoff?.paths ?? LEGACY_PROFILE.paths;
    return {
      body: [
        `${author}这个 PR 的交接文件(\`${handoffDirFor(ctx.pr, paths)}/review.md\` 与 \`qa.md\`)还不完整。代码照常审查,补齐前不放行。`,
        '',
        ...reasons.map((r) => `- ${r}`),
        '',
        `写法见仓内 \`${paths.handoffReadme}\`;本地可以先跑 \`node ${paths.handoffCheck} <PR号>\` 自查。改完推送后,下一轮会自动重新审查。`,
      ].join('\n'),
      comments: [],
    };
  }
  const issues = ctx.format?.formatIssues ?? [];
  // 缺界面证据是唯一问题时,说清楚只要补截图或 HTML(改界面不需要维护者确认)。
  const evidenceOnly = ctx.format?.uiEvidenceRequired === true && issues.length === 1;
  // 只缺界面证据、其他前置门都过时,这一轮照样送审代码(decideGate 的 evidenceOnly 分支,2026-10-15)。
  // 文案按 decideGate 的真实去向写,不另写一套判断(#212:#1920 打回写「不进入代码审查」,4 秒后照常派了服务器审查)。
  const reviewing = evidenceOnly && decideGate(ctx).stage === 'review';
  const evidenceLead = reviewing
    ? `${author}这个 PR 改了界面,描述里还没有改动后的界面证据。代码审查照常进行,补上证据前不会放行。`
    : `${author}这个 PR 改了界面,描述里还没有改动后的界面证据,自动审查先打回,不进入代码审查。`;
  return {
    body: [
      evidenceOnly ? evidenceLead : `${author}这个 PR 的标题或描述不符合仓库的 PR 格式要求,自动审查先打回,不进入代码审查。`,
      '',
      ...issues.map((i) => `- ${i}`),
      '',
      evidenceOnly
        ? '改界面不需要等维护者确认,只要在描述里补上截图/录屏或 HTML 界面。提示文字、按钮文案变了也算界面变化,要补证据;只改交互(如快捷键、手势)、界面看不出变化的,在「效果展示」第一行写「不涉及」,并用一句话说明为什么。改完描述后,下一轮 auto-review 会自动重新判门。'
        : '请按 PR 模板补齐(标题 `<type>(<scope>): <描述>`;描述包含「这次改了什么 / 怎么验证的 / 风险」三段)。改完后,下一轮 auto-review 会自动重新审查这个 PR。',
    ].join('\n'),
    comments: [],
  };
}
