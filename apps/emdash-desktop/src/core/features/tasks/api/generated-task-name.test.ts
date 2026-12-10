import { describe, expect, it } from 'vitest';
import { generateRandom } from '../node/name-generation/generateTaskName';
import { isGeneratedTaskName } from './generated-task-name';

describe('isGeneratedTaskName', () => {
  it('recognises the names Maestro makes up for an unnamed task', () => {
    for (const name of ['deep-ads-brush', 'ready-forks-cut', 'neat-kids-grin', 'warm-dots-sip']) {
      expect(isGeneratedTaskName(name)).toBe(true);
    }
    expect(isGeneratedTaskName('deep-ads-brush-2')).toBe(true);
    for (let i = 0; i < 50; i++) expect(isGeneratedTaskName(generateRandom())).toBe(true);
  });

  it('leaves names someone wrote alone', () => {
    for (const name of [
      'fix-login-bug',
      'new-conductor-review',
      'claude-connector-review',
      'Review and merge open PRs',
      'deep-ads',
      'deep-ads-brush-extra',
      '',
    ]) {
      expect(isGeneratedTaskName(name)).toBe(false);
    }
  });
});
