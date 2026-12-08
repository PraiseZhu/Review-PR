import { join } from 'node:path';
import { SKILL_ROOT } from './common.mjs';
import { readRepoProfile } from '../../review-pr/scripts/repo-profile.mjs';

export const LEGACY_REPO = 'xindong/mivo-canvas-plugin';
export const LEGACY_PROFILE = readRepoProfile(LEGACY_REPO);

export function loadRepoProfile(repo, { root = SKILL_ROOT, rulesFile, featuresFile } = {}) {
  const profile = readRepoProfile(repo, root);
  return {
    ...profile,
    rulesFile: (profile.allowOverrides && rulesFile) || join(root, profile.rulesFile),
    ruleMapFile: join(root, profile.ruleMapFile),
    featuresFile: (profile.allowOverrides && featuresFile) || join(root, profile.featuresFile),
  };
}

export function ownsLabel(profile, label) {
  return !profile.externalLabels.includes(label);
}
