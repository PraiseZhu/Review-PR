// #289 SC5:2026-12-09T07:07Z–2026-12-10T14:43Z 的 12 次同 head 重派,修复后的判定(夹具由 tools/replay-same-head-skip.mjs --dump 从
// Mini 的 ledger、轮次目录、轮次日志和只读的 PR reviews 还原,只留判定用到的字段)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { replayRows, selectRepeatDispatches, verdictAt, toPreviousRow } from './replay-same-head-skip.mjs';

const rows = JSON.parse(readFileSync(new URL('./fixtures/same-head-skip-replay.json', import.meta.url), 'utf8'));

test('SC5:12 条真实同 head 重派 → 第一步拦 9 条、第二步拦 2 条、#78 19ea2c3 照旧派', () => {
  const out = replayRows(rows);
  assert.equal(out.length, 12);
  const pick = (step) => out.filter((r) => r.step === step).map((r) => `#${r.pr} ${r.head}`);
  assert.deepEqual(pick('clean-settled'), ['#98 855b23b', '#104 ea3f2f2', '#104 ea3f2f2', '#78 074620d', '#78 40e27ce',
    '#108 0e9048d', '#115 5259105', '#108 b8c517a', '#108 b8c517a']);
  assert.deepEqual(pick('findings-base-moved'), ['#108 2fef966', '#78 89159d5']);
  assert.deepEqual(pick(null), ['#78 19ea2c3'], '上次发修改意见后又有新的未解决意见、CI 变化、updatedAt 变化:照旧派');
});

test('selectRepeatDispatches:窗口内、同 PR 同 head 此前派过(含窗口外)的 review 派发才算', () => {
  const e = (at, pr, head, action = 'review') => ({ at, pr, head, action, dispatchId: at });
  const ledger = [e('2026-12-09T01', 1, 'a'), e('2026-12-09T08', 1, 'a'), e('2026-12-09T09', 2, 'b'), e('2026-12-09T10', 2, 'b', 'protected-approve'),
    e('2026-12-09T11', 2, 'b'), e('2026-12-11T00', 1, 'a')];
  assert.deepEqual(selectRepeatDispatches(ledger, { since: '2026-12-09T07', until: '2026-12-10T15' }).map((x) => x.at), ['2026-12-09T08', '2026-12-09T11']);
});

test('verdictAt:只看派发时刻之前审查身份的实质 review;服务器回执记过的批准用回执里的 head(GitHub 会把批准挪到后来的 head)', () => {
  const reviews = [
    { id: 1, user: { login: 'praisebuild[bot]' }, state: 'CHANGES_REQUESTED', commit_id: 'A', submitted_at: '2026-12-10T07:00:00Z' },
    { id: 2, user: { login: 'praisebuild[bot]' }, state: 'APPROVED', commit_id: 'LATER', submitted_at: '2026-12-10T08:43:22Z' },
    { id: 3, user: { login: 'someone' }, state: 'APPROVED', commit_id: 'X', submitted_at: '2026-12-10T08:50:00Z' },
  ];
  const logins = ['praisebuild[bot]'];
  assert.equal(verdictAt(reviews, { at: '2026-12-10T08:00:00Z', logins }).id, 1);
  assert.deepEqual(verdictAt(reviews, { at: '2026-12-10T09:16:00Z', logins, receiptHeads: { 2: 'B' } }),
    { state: 'APPROVED', commitId: 'b', id: 2, submittedAt: '2026-12-10T08:43:22Z' });
  assert.equal(verdictAt(reviews, { at: '2026-12-10T06:00:00Z', logins }), null);
});

test('toPreviousRow:按 round-state 的写法还原 retry / retryAt', () => {
  const candidate = { fingerprintFields: { head: 'h' } };
  assert.equal(toPreviousRow({ candidate, result: { outcome: 'error' } }).retry, true);
  assert.equal(toPreviousRow({ candidate, result: { outcome: 'ci-pending' } }).retryAt, 'set');
  assert.equal(toPreviousRow({ candidate, result: { outcome: 'review-only', reviewClean: true, approval: { status: 'verified' } } }).retry, false);
  assert.equal(toPreviousRow({ candidate: null, result: {} }), null);
});
