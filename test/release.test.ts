import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { majorTag, nextMajorTagStep, nextStep, publish, releaseNotes, waitForStep } from '../scripts/release.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TAG_OBJ_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

const SAMPLE_CHANGELOG = [
  '# code-inventory-action',
  '',
  '## 0.1.1',
  '',
  '### Patch Changes',
  '',
  '- Shorten description for Marketplace.',
  '',
  '## 0.1.0',
  '',
  '### Minor Changes',
  '',
  '- Initial release.',
  '',
].join('\n');

describe('releaseNotes', () => {
  it('extracts the requested section and preserves subsections', () => {
    expect(releaseNotes('0.1.1', SAMPLE_CHANGELOG)).toBe(
      ['### Patch Changes', '', '- Shorten description for Marketplace.'].join('\n'),
    );
    expect(releaseNotes('0.1.0', SAMPLE_CHANGELOG)).toBe(['### Minor Changes', '', '- Initial release.'].join('\n'));
  });

  it('normalizes CRLF line endings and ignores headings inside code fences', () => {
    const changelog = [
      '# code-inventory-action',
      '',
      '## 1.0.0',
      '',
      '### Minor Changes',
      '',
      '- Example:',
      '  ```md',
      '  ## 1.0.0',
      '  ```',
      '',
      '## 0.1.0',
      '',
      '- Earlier release.',
    ].join('\r\n');

    expect(releaseNotes('1.0.0', changelog)).toBe(
      ['### Minor Changes', '', '- Example:', '  ```md', '  ## 1.0.0', '  ```'].join('\n'),
    );
  });

  it('matches the repository CHANGELOG.md for the current package.json version', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    const notes = releaseNotes(pkg.version, changelog);
    expect(notes.length).toBeGreaterThan(0);
  });

  it('rejects invalid or non-stable semver versions', () => {
    for (const invalid of [undefined, null, 123, '', 'v0.1.1', '0.1', '01.0.0', '1.0.0-alpha.1', '1.0.0+build.1']) {
      expect(() => releaseNotes(invalid, SAMPLE_CHANGELOG)).toThrow(/Invalid release version/);
    }
  });

  it('rejects missing sections and does not prefix-match longer versions', () => {
    const changelog = '# pkg\n\n## 0.1.10\n\n- Tenth patch.\n';
    expect(() => releaseNotes('0.1.1', changelog)).toThrow(/missing a section for 0\.1\.1/);
  });

  it('rejects empty sections', () => {
    const changelog = '# pkg\n\n## 0.1.2\n\n## 0.1.1\n\n- Previous.\n';
    expect(() => releaseNotes('0.1.2', changelog)).toThrow(/section for 0\.1\.2 is empty/);
  });

  it('rejects duplicate sections', () => {
    const changelog = '# pkg\n\n## 0.1.1\n\n- First.\n\n## 0.1.1\n\n- Second.\n';
    expect(() => releaseNotes('0.1.1', changelog)).toThrow(/duplicate sections for 0\.1\.1/);
  });
});

describe('majorTag', () => {
  it('returns v<major> for valid stable semver versions', () => {
    expect(majorTag('0.1.1')).toBe('v0');
    expect(majorTag('1.2.3')).toBe('v1');
    expect(majorTag('12.0.0')).toBe('v12');
  });

  it('rejects invalid semver strings', () => {
    expect(() => majorTag('v1.0.0')).toThrow(/Invalid release version/);
    expect(() => majorTag('1.0.0-rc.1')).toThrow(/Invalid release version/);
  });
});

describe('nextStep', () => {
  const notes = '### Patch Changes\n\n- Fix issue.';

  it('returns "create tag" when main matches sha and tag/release are absent', () => {
    const refs = `${SHA_A}\trefs/heads/main\n${SHA_B}\trefs/tags/v0.1.0\n`;
    const releases = [{ tag_name: 'v0.1.0', name: 'v0.1.0', body: 'old', draft: false, prerelease: false }];
    expect(nextStep(SHA_A, 'v0.1.1', notes, refs, releases)).toBe('create tag');
  });

  it('returns "create release" when lightweight tag matches sha and release is absent', () => {
    const refs = `${SHA_A}\trefs/heads/main\n${SHA_A}\trefs/tags/v0.1.1\n`;
    expect(nextStep(SHA_A, 'v0.1.1', notes, refs, [])).toBe('create release');
  });

  it('peels annotated tags and returns "create release" when peeled commit matches sha', () => {
    const refs = [
      `${SHA_A}\trefs/heads/main`,
      `${TAG_OBJ_SHA}\trefs/tags/v0.1.1`,
      `${SHA_A}\trefs/tags/v0.1.1^{}`,
    ].join('\n');
    expect(nextStep(SHA_A, 'v0.1.1', notes, refs, [])).toBe('create release');
  });

  it('returns "done" when tag and published release match idempotently (including CRLF body)', () => {
    const refs = [
      `${SHA_A}\trefs/heads/main`,
      `${TAG_OBJ_SHA}\trefs/tags/v0.1.1`,
      `${SHA_A}\trefs/tags/v0.1.1^{}`,
    ].join('\n');
    const releases = [
      {
        tag_name: 'v0.1.1',
        name: 'v0.1.1',
        body: '### Patch Changes\r\n\r\n- Fix issue.\r\n',
        draft: false,
        prerelease: false,
      },
    ];
    expect(nextStep(SHA_A, 'v0.1.1', notes, refs, releases)).toBe('done');
  });

  it('throws when refs/heads/main is missing or points to a different commit', () => {
    expect(() => nextStep(SHA_A, 'v0.1.1', notes, '', [])).toThrow(/refs\/heads\/main is missing/);
    expect(() => nextStep(SHA_A, 'v0.1.1', notes, `${SHA_B}\trefs/heads/main\n`, [])).toThrow(
      new RegExp(`refs/heads/main is ${SHA_B}`),
    );
  });

  it('throws when the tag points to a different commit (lightweight or peeled annotated)', () => {
    const lightweightRefs = `${SHA_A}\trefs/heads/main\n${SHA_B}\trefs/tags/v0.1.1\n`;
    expect(() => nextStep(SHA_A, 'v0.1.1', notes, lightweightRefs, [])).toThrow(/Tag v0\.1\.1 already points to/);

    const annotatedRefs = [
      `${SHA_A}\trefs/heads/main`,
      `${TAG_OBJ_SHA}\trefs/tags/v0.1.1`,
      `${SHA_B}\trefs/tags/v0.1.1^{}`,
    ].join('\n');
    expect(() => nextStep(SHA_A, 'v0.1.1', notes, annotatedRefs, [])).toThrow(/Tag v0\.1\.1 already points to/);
  });

  it('throws on draft, prerelease, orphan, duplicate, title, or body conflicts', () => {
    const mainOnly = `${SHA_A}\trefs/heads/main\n`;
    const withTag = `${SHA_A}\trefs/heads/main\n${SHA_A}\trefs/tags/v0.1.1\n`;

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, mainOnly, [{ tag_name: 'v0.1.1', draft: true, prerelease: false, body: notes }]),
    ).toThrow(/already exists without matching tag/);

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, withTag, [{ tag_name: 'v0.1.1', draft: true, prerelease: false, body: notes }]),
    ).toThrow(/is a draft/);

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, withTag, [{ tag_name: 'v0.1.1', draft: false, prerelease: true, body: notes }]),
    ).toThrow(/marked as a prerelease/);

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, withTag, [
        { tag_name: 'v0.1.1', name: 'v0.1.1', draft: false, prerelease: false, body: 'Different notes' },
      ]),
    ).toThrow(/different release notes/);

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, withTag, [
        { tag_name: 'v0.1.1', name: 'Wrong Title', draft: false, prerelease: false, body: notes },
      ]),
    ).toThrow(/conflicting title/);

    expect(() =>
      nextStep(SHA_A, 'v0.1.1', notes, withTag, [
        { tag_name: 'v0.1.1', draft: false, prerelease: false, body: notes },
        { tag_name: 'v0.1.1', draft: false, prerelease: false, body: notes },
      ]),
    ).toThrow(/Multiple releases found/);
  });
});

describe('nextMajorTagStep', () => {
  it('returns "create" when the major tag does not exist', () => {
    const refs = `${SHA_A}\trefs/heads/main\n${SHA_A}\trefs/tags/v0.1.1\n`;
    expect(nextMajorTagStep(SHA_A, 'v0', refs)).toBe('create');
  });

  it('returns "update" when lightweight or annotated major tag points elsewhere', () => {
    expect(nextMajorTagStep(SHA_A, 'v0', `${SHA_B}\trefs/tags/v0\n`)).toBe('update');

    const annotated = `${TAG_OBJ_SHA}\trefs/tags/v0\n${SHA_B}\trefs/tags/v0^{}\n`;
    expect(nextMajorTagStep(SHA_A, 'v0', annotated)).toBe('update');
  });

  it('returns "done" when lightweight or peeled annotated major tag already points to sha', () => {
    expect(nextMajorTagStep(SHA_A, 'v0', `${SHA_A}\trefs/tags/v0\n`)).toBe('done');

    const annotated = `${TAG_OBJ_SHA}\trefs/tags/v0\n${SHA_A}\trefs/tags/v0^{}\n`;
    expect(nextMajorTagStep(SHA_A, 'v0', annotated)).toBe('done');
  });

  it('rejects invalid major tag names', () => {
    expect(() => nextMajorTagStep(SHA_A, '0', '')).toThrow(/Invalid major tag/);
    expect(() => nextMajorTagStep(SHA_A, 'v0.1', '')).toThrow(/Invalid major tag/);
    expect(() => nextMajorTagStep(SHA_A, 'v01', '')).toThrow(/Invalid major tag/);
  });
});

describe('waitForStep', () => {
  it('returns immediately without sleeping when the expected step is reached on attempt 1', async () => {
    const delays: number[] = [];
    await waitForStep('done', () => 'done', {
      attempts: 3,
      delayMs: 250,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(delays).toEqual([]);
  });

  it('polls until the expected step is observed', async () => {
    const states = ['create tag', 'create tag', 'create release'] as const;
    let index = 0;
    const delays: number[] = [];

    await waitForStep(
      'create release',
      () => {
        const current = states[index]!;
        index += 1;
        return current;
      },
      {
        attempts: 5,
        delayMs: 100,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(index).toBe(3);
    expect(delays).toEqual([100, 100]);
  });

  it('throws when the expected step is not reached within attempts', async () => {
    const delays: number[] = [];
    await expect(
      waitForStep('done', () => 'create release', {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(/Timed out waiting for step "done" after 3 attempts \(last: "create release"\)/);
    expect(delays).toEqual([50, 50]);
  });

  it('propagates errors from check immediately without retrying', async () => {
    let calls = 0;
    const delays: number[] = [];
    await expect(
      waitForStep(
        'done',
        () => {
          calls += 1;
          throw new Error('conflict detected');
        },
        {
          attempts: 4,
          delayMs: 50,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
      ),
    ).rejects.toThrow(/conflict detected/);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});

describe('publish environment guards', () => {
  it('refuses to run outside a protected main workflow_dispatch run', async () => {
    await expect(publish({ GITHUB_EVENT_NAME: 'push' }, REPO_ROOT)).rejects.toThrow(/GITHUB_EVENT_NAME/);
    await expect(
      publish({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feat' }, REPO_ROOT),
    ).rejects.toThrow(/GITHUB_REF must be "refs\/heads\/main"/);
    await expect(
      publish(
        { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'false' },
        REPO_ROOT,
      ),
    ).rejects.toThrow(/GITHUB_REF_PROTECTED/);
  });
});
