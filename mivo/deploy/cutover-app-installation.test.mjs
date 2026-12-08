import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readInstallationId, signAppJwt } from './cutover-app-installation.mjs';
import { getInstallation } from './cutover-apply-merge.mjs';

const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 1024,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

test('查安装用 Bearer 发 JWT，JWT 只经 stdin 进 curl；非 200 报出状态码', () => {
  const { privateKey } = keyPair();
  const jwt = signAppJwt(5356284, privateKey);
  const calls = [];
  const reply = (code, body) => (command, args, options) => {
    calls.push({ command, args, input: options.input });
    const format = args[args.indexOf('-w') + 1];
    return { status: 0, stdout: JSON.stringify(body) + format.replace('%{http_code}', code) };
  };
  assert.equal(readInstallationId({ jwt, repo: 'owner/new', spawnImpl: reply(200, { id: 4242 }) }), 4242);
  const [{ command, args, input }] = calls;
  assert.equal(command, 'curl');
  assert.ok(!args.join(' ').includes(jwt), 'JWT 不能出现在 argv');
  assert.deepEqual(args.slice(args.indexOf('-K'), args.indexOf('-K') + 2), ['-K', '-']);
  assert.ok(input.includes('"Authorization: Bearer ' + jwt + '"'));
  assert.doesNotMatch(input, /Authorization: token/);
  assert.ok(input.includes('"https://api.github.com/repos/owner/new/installation"'));
  assert.throws(() => readInstallationId({ jwt, repo: 'owner/new', spawnImpl: reply(401, { message: 'x' }) }), /HTTP 401/);
  assert.throws(() => readInstallationId({ jwt, repo: 'owner/new', spawnImpl: reply(200, { id: 0 }) }), /id 无效/);
  assert.throws(() => readInstallationId({ jwt, repo: 'owner/new', spawnImpl: () => ({ status: 6, stdout: '' }) }), /curl 请求失败/);
});

function fakeCurl() {
  const fs = require('node:fs');
  const { createVerify } = require('node:crypto');
  const args = process.argv.slice(2);
  const format = args[args.indexOf('-w') + 1];
  const reply = (code, body) => process.stdout.write(JSON.stringify(body) + format.replace('%{http_code}', code));
  if (args.join(' ').includes('eyJ')) process.exit(7);
  const lines = fs.readFileSync(0, 'utf8').split('\n');
  const value = (line) => JSON.parse(line.slice(line.indexOf('=') + 1).trim());
  const auth = lines.filter((line) => line.startsWith('header')).map(value).find((header) => header.startsWith('Authorization: '));
  if (!auth?.startsWith('Authorization: Bearer ')) return reply(401, { message: 'A JSON web token could not be decoded' });
  const [header, payload, signature] = auth.slice('Authorization: Bearer '.length).split('.');
  const { iss } = JSON.parse(Buffer.from(payload, 'base64url'));
  const publicKey = fs.readFileSync(process.env.TEST_PUBLIC_KEY, 'utf8');
  if (!createVerify('RSA-SHA256').update(header + '.' + payload).verify(publicKey, signature, 'base64url')) return reply(401, {});
  if (iss !== '5356284') return reply(404, { message: 'Not Found' });
  reply(200, { id: 4242 });
}

function fakeAgentSecret() {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const [command, name, separator, program, ...rest] = process.argv.slice(2);
  if (command !== 'run' || separator !== '--') process.exit(1);
  const env = { ...process.env, [name]: fs.readFileSync(process.env.TEST_PRIVATE_KEY, 'utf8') };
  process.exit(spawnSync(program, rest, { env, stdio: 'inherit' }).status ?? 1);
}

test('合并侧核对经 agent-secret 取私钥、用 Bearer 查到安装；未安装时报出 HTTP 404 且不泄露 JWT', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-app-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const script = (name, fn) => fs.writeFileSync(path.join(bin, name), '#!' + process.execPath + '\n(' + fn.toString() + ')();\n', { mode: 0o755 });
  script('curl', fakeCurl);
  script('agent-secret', fakeAgentSecret);
  script('gh', () => process.exit(1));
  const { privateKey, publicKey } = keyPair();
  fs.writeFileSync(path.join(root, 'private.pem'), privateKey);
  fs.writeFileSync(path.join(root, 'public.pem'), publicKey);
  const saved = { PATH: process.env.PATH, TEST_PRIVATE_KEY: process.env.TEST_PRIVATE_KEY, TEST_PUBLIC_KEY: process.env.TEST_PUBLIC_KEY };
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value; });
  Object.assign(process.env, { PATH: bin + path.delimiter + process.env.PATH,
    TEST_PRIVATE_KEY: path.join(root, 'private.pem'), TEST_PUBLIC_KEY: path.join(root, 'public.pem') });
  assert.equal(getInstallation('owner/new', 'PraiseBuild'), 4242);
  assert.throws(() => getInstallation('owner/new', 'Praise Merge'), (error) => {
    assert.match(error.message, /^Praise Merge 在新仓的安装未核实（HTTP 404）/);
    assert.doesNotMatch(error.message, /eyJ|PRIVATE KEY/);
    return true;
  });
});
