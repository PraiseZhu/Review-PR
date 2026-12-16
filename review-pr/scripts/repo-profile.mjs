import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// [MIVO-PATCH interactive-target] 交互入口按 origin 找档案时先问「有没有」，没有就沿用通用配置。
export function hasRepoProfile(repo, root = rootDir) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo ?? '')) return false;
  return existsSync(join(root, 'review-pr', 'config', 'repos', repo.toLowerCase().replace('/', '__'), 'profile.json'));
}

export function readRepoProfile(repo, root = rootDir, inherited = new Set()) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo ?? '')) throw new Error('无审查仓档案:' + repo);
  const key = repo.toLowerCase();
  if (inherited.has(key)) throw new Error('审查仓档案循环引用:' + repo);
  const path = join(root, 'review-pr', 'config', 'repos', key.replace('/', '__'), 'profile.json');
  let profile;
  try { profile = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    throw new Error('无法加载目标仓 ' + repo + ' 的审查档案:' + (error.code ?? error.message), { cause: error });
  }
  const { extends: parent, ...fields } = profile;
  return { ...(parent ? readRepoProfile(parent, root, new Set([...inherited, key])) : {}), ...fields, repo };
}

export function profileBodyLines(body) {
  let fence;
  const plain = [];
  for (const line of String(body ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
      fence = fence ? null : marker[1];
      continue;
    }
    if (!fence && !/^(?: {4}|\t| {0,3}>)/.test(line)) plain.push(line);
  }
  return plain;
}
