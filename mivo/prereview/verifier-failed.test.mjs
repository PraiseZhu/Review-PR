// SC3: round.mjs 收取服务器结果包后提取核对员失败事件(verifier-failed)的纯函数单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { toVerifierFailedEvent } from './round.mjs';

const BASE = { pr: 137, runId: '48900001234', head: 'a'.repeat(40) };

test('SC3 verification.items 有 1 条 ok:false 时记 1 条事件,字段含 pr/runId/head/failed/error(前 200 字)', () => {
  const longErr = `codex exec 退出码 1: ${'x'.repeat(260)}`;
  const ev = toVerifierFailedEvent({
    ...BASE,
    verification: {
      mode: 'enforce',
      items: [{ key: 'k1', uid: 'u1', ok: false, durationMs: 1769, error: longErr }],
      skipped: [],
    },
  });
  assert.deepEqual(ev, {
    pr: BASE.pr,
    runId: BASE.runId,
    head: BASE.head,
    failed: 1,
    error: longErr.slice(0, 200),
  });
  assert.equal(ev.error.length, 200);
});

test('SC3 verification.items 有多条 ok:false 时仍只记 1 条事件,failed 为失败条数,error 取首条失败错误', () => {
  const ev = toVerifierFailedEvent({
    ...BASE,
    verification: {
      mode: 'enforce',
      items: [
        { key: 'k0', uid: 'u0', ok: true, status: 'confirmed' },
        { key: 'k1', uid: 'u1', ok: false, error: 'first failure 400 invalid_json_schema' },
        { key: 'k2', uid: 'u2', ok: false, error: 'second failure' },
      ],
      skipped: [],
    },
  });
  assert.deepEqual(ev, {
    pr: BASE.pr,
    runId: BASE.runId,
    head: BASE.head,
    failed: 2,
    error: 'first failure 400 invalid_json_schema',
  });
});

test('SC3 verification.error 非空时同样记 1 条事件', () => {
  const ev = toVerifierFailedEvent({
    ...BASE,
    verification: {
      mode: 'enforce',
      error: 'runVerification threw unexpected TypeError',
      items: [],
      skipped: [],
    },
  });
  assert.deepEqual(ev, {
    pr: BASE.pr,
    runId: BASE.runId,
    head: BASE.head,
    failed: 1,
    error: 'runVerification threw unexpected TypeError',
  });
});

test('SC3 只有设计内跳过或全部成功或未运行(off/null)时不记事件', () => {
  const skipReasons = ['tier', 'agent-instructions-changed', 'same-model', 'max-findings', 'artifacts-cleanup-failed'];
  for (const reason of skipReasons) {
    assert.equal(
      toVerifierFailedEvent({ ...BASE, verification: { mode: 'enforce', items: [], skipped: [{ key: null, reason }] } }),
      null,
      `设计内跳过 ${reason} 不应记失败事件`,
    );
  }
  assert.equal(
    toVerifierFailedEvent({ ...BASE, verification: { mode: 'enforce', items: [{ key: 'k1', ok: true, status: 'confirmed' }], skipped: [] } }),
    null,
    '全部成功不记',
  );
  assert.equal(
    toVerifierFailedEvent({ ...BASE, verification: { mode: 'off', items: [], skipped: [] } }),
    null,
    'off 模式不记',
  );
  assert.equal(toVerifierFailedEvent({ ...BASE, verification: null }), null);
  assert.equal(toVerifierFailedEvent({ ...BASE, verification: undefined }), null);
});
