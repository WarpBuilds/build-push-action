import {describe, expect, it} from 'vitest';

import {remoteBuilderCacheEnv} from '../src/warpbuild.js';

const github = 'https://results-receiver.actions.githubusercontent.com/';

describe('remoteBuilderCacheEnv', () => {
  it("gives a builder on another machine GitHub's cache address", () => {
    for (const driver of ['remote', 'kubernetes', 'cloud']) {
      expect(remoteBuilderCacheEnv(driver, {WARPBUILD_GITHUB_RESULTS_URL: github})).toEqual({
        ACTIONS_RESULTS_URL: github,
        ACTIONS_CACHE_URL: github
      });
    }
  });
  it('leaves a builder on this machine alone', () => {
    for (const driver of ['docker', 'docker-container', undefined]) {
      expect(remoteBuilderCacheEnv(driver, {WARPBUILD_GITHUB_RESULTS_URL: github})).toEqual({});
    }
  });
  it('changes nothing on a runner without the variable', () => {
    expect(remoteBuilderCacheEnv('remote', {})).toEqual({});
    expect(remoteBuilderCacheEnv('remote', {WARPBUILD_GITHUB_RESULTS_URL: ''})).toEqual({});
  });
});
