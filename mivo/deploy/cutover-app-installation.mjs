// 用 GitHub App 的 JWT 查某仓的安装 id（GET /repos/{repo}/installation）。
// App JWT 必须以 `Authorization: Bearer` 发送：gh 把 GH_TOKEN 一律当 `Authorization: token` 发，
// GitHub 对 App JWT 回 401，所以这里改走 curl，写法照 mivo/gh-app-router/app-token.mjs：
// 配置经 stdin（`-K -`）传入，JWT 不进 argv。
import { createSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const META = '\n__CUTOVER_APP_HTTP__';
const curlQuote = (value) =>
  `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;

export function signAppJwt(appId, privateKey, nowMs = Date.now()) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(nowMs / 1000) - 60;
  const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat, exp: iat + 540, iss: String(appId) });
  return input + '.' + createSign('RSA-SHA256').update(input).sign(privateKey, 'base64url');
}

export function readInstallationId({ jwt, repo, spawnImpl = spawnSync }) {
  const config = [
    `url = ${curlQuote('https://api.github.com/repos/' + repo + '/installation')}`,
    `header = ${curlQuote('Accept: application/vnd.github+json')}`,
    `header = ${curlQuote('Authorization: Bearer ' + jwt)}`,
    `header = ${curlQuote('X-GitHub-Api-Version: 2022-11-28')}`,
    `header = ${curlQuote('User-Agent: mivo-cutover')}`,
  ].join('\n');
  const result = spawnImpl('curl', ['-sS', '--max-time', '15', '--proto', '=https', '-K', '-', '-w', META + '%{http_code}'],
    { input: config, encoding: 'utf8', timeout: 20_000, maxBuffer: 1 << 20 });
  if (result.error || result.status !== 0) throw new Error('curl 请求失败');
  const out = String(result.stdout ?? '');
  const at = out.lastIndexOf(META);
  const code = at === -1 ? '' : out.slice(at + META.length).trim();
  if (code !== '200') throw new Error('HTTP ' + (/^\d{3}$/.test(code) ? code : '未知'));
  let id;
  try { id = JSON.parse(out.slice(0, at)).id; } catch { throw new Error('返回内容不是 JSON'); }
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('返回的 id 无效');
  return id;
}

// 命令行：agent-secret run <KEY> -- node cutover-app-installation.mjs <KEY> <appId> <repo>
// 私钥只从环境变量 <KEY> 读；成功时 stdout 只有 id，失败时 stdout 为 `error: <原因>`，原因不含 JWT 或私钥。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [key, appId, repo] = process.argv.slice(2);
  const privateKey = key ? process.env[key] : undefined;
  if (key) delete process.env[key];
  try {
    if (!privateKey || !/^\d+$/.test(appId ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('参数或私钥缺失');
    process.stdout.write(String(readInstallationId({ jwt: signAppJwt(appId, privateKey), repo })));
  } catch (error) {
    process.stdout.write('error: ' + error.message);
    process.exitCode = 1;
  }
}
