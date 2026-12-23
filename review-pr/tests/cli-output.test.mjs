// [MIVO-PATCH cli-output]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const scripts = new URL('../scripts/', import.meta.url);

for (const status of [0, 1]) {
  test(`管道完整接收大 JSON，退出码 ${status}`, () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { print, fail } from '${new URL('lib.mjs', scripts).href}';
      const message = '审查'.repeat(100000);
      ${status ? 'fail(new Error(message));' : 'print({ ok: true, message });'}
    `], { encoding: 'utf8', timeout: 15000 });
    assert.ifError(child.error);
    assert.equal(child.status, status, child.stderr);
    assert.ok(Buffer.byteLength(child.stdout) >= 600000);
    const message = '审查'.repeat(100000);
    assert.deepEqual(JSON.parse(child.stdout), status ? { ok: false, error: message } : { ok: true, message });
  });
}

test('审查脚本不得强退截断管道输出', () => {
  for (const file of readdirSync(scripts)) {
    if (!/\.[cm]?js$/.test(file) || file.endsWith('.test.mjs')) continue;
    const source = readFileSync(new URL(file, scripts), 'utf8');
    assert.doesNotMatch(source, /\bprocess\.exit\s*\(/, file);
  }
});
