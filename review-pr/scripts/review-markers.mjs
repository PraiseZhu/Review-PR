import { isReviewIdentity } from './reviewer-identity.mjs';

// [MIVO-PATCH handoff-gate-kind] Mivo 审查机按作者交接文件打回时用 kind=handoff(见 mivo/lib/handoff.mjs)。
const GATE_KINDS = ['format', 'security', 'handoff'];

export function gateReviewMarker(kind, head) {
  if (!GATE_KINDS.includes(kind) || !/^[0-9a-f]{40,64}$/i.test(head)) throw new Error('gate kind / head 不合法');
  return `<!-- review-pr:gate-review kind=${kind} head=${head.toLowerCase()} -->`;
}

const GATE_REVIEW_MARKER_RE = /<!-- review-pr:gate-review kind=(format|security|handoff) head=([0-9a-f]{40,64}) -->/i;

export function parseGateReviewMarker(body) {
  const marker = String(body ?? '').match(GATE_REVIEW_MARKER_RE);
  if (!marker) return null;
  return { kind: marker[1].toLowerCase(), head: marker[2].toLowerCase() };
}

// Gate-clean is not evidence that a content finding was fixed. Unknown/legacy reviews stay put.
// viewer 可以是旧的登录名字符串,也可以是审查身份对象(集合内任一账号留下的打回都算自己的)。
// [MIVO-PATCH team-admin-exempt] sameHeadKinds 允许在当前 head 格式门已重新通过时(改了描述或作者获豁免),
// 撤掉同 head 上本审查身份留下的 kind=format 门禁打回;默认为空,保持只撤旧 head 门禁打回的原语义。
export function selectGateReviewsToDismiss(reviews, viewer, head, options = {}) {
  const headLower = String(head ?? '').toLowerCase();
  const sameHeadKinds = new Set((options.sameHeadKinds ?? []).map((k) => String(k).toLowerCase()));
  return reviews.filter((r) => {
    const actor = r.user ?? r.author;
    if (r.state !== 'CHANGES_REQUESTED' || !isReviewIdentity(actor, viewer) ||
        !Number.isSafeInteger(r.id) || r.id <= 0) return false;
    const marker = parseGateReviewMarker(r.body);
    const commitOid = String(r.commit_id ?? r.commit?.oid ?? '').toLowerCase();
    return Boolean(marker && commitOid && marker.head === commitOid &&
      (marker.head !== headLower || sameHeadKinds.has(marker.kind)));
  });
}
