import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detect,
  hasPendingChangesets,
  main,
  majorTag,
  nextMajorTagStep,
  nextStep,
  publish,
  releaseNotes,
  shouldRelease,
  waitForStep,
} from '../scripts/release.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SCRATCH_ROOT = join(REPO_ROOT, 'test', '.scratch');
const tempDirs: string[] = [];
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TAG_OBJ_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

function makeScratchDir(prefix: string): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const dir = join(SCRATCH_ROOT, `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createLocalReleaseRepo(options?: {
  version?: string;
  changelog?: string;
  changesets?: Record<string, string>;
}): {
  originDir: string;
  workDir: string;
  headSha: string;
} {
  const version = options?.version ?? '0.2.0';
  const changelog =
    options?.changelog ?? `# code-inventory-action\n\n## ${version}\n\n### Minor Changes\n\n- Release ${version}.\n`;
  const originDir = makeScratchDir('release-origin');
  const workDir = makeScratchDir('release-work');

  git(originDir, 'init', '--bare');
  git(workDir, 'init', '-b', 'main');
  git(workDir, 'remote', 'add', 'origin', originDir);

  writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: 'code-inventory-action', version }, null, 2));
  writeFileSync(join(workDir, 'CHANGELOG.md'), changelog);
  mkdirSync(join(workDir, '.changeset'), { recursive: true });
  writeFileSync(join(workDir, '.changeset', 'config.json'), '{}\n');
  writeFileSync(join(workDir, '.changeset', 'README.md'), '# Changesets\n');
  for (const [name, content] of Object.entries(options?.changesets ?? {})) {
    writeFileSync(join(workDir, '.changeset', name), content);
  }

  git(workDir, 'add', '.');
  git(workDir, 'commit', '-m', `chore: release ${version}`);
  git(workDir, 'push', '-u', 'origin', 'main');
  const headSha = git(workDir, 'rev-parse', 'HEAD');

  return { originDir, workDir, headSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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

describe('hasPendingChangesets', () => {
  it('returns false when only config.json, README.md, or non-markdown files exist', () => {
    expect(hasPendingChangesets([])).toBe(false);
    expect(hasPendingChangesets(['config.json', 'README.md', 'readme.md', 'pre.json'])).toBe(false);
  });

  it('returns true when any changeset markdown file exists', () => {
    expect(hasPendingChangesets(['config.json', 'README.md', 'bright-cats-jump.md'])).toBe(true);
    expect(hasPendingChangesets(['FIX-ISSUE.MD'])).toBe(true);
  });
});

describe('shouldRelease', () => {
  const baseInput = {
    version: '0.1.1',
    changelog: SAMPLE_CHANGELOG,
    changesetEntries: ['config.json', 'README.md'],
    refs: `${SHA_B}\trefs/tags/v0.1.0\n`,
    eventName: 'push',
  };

  it('returns true on push when version is stable, no pending changesets, top changelog matches, and tag is absent', () => {
    expect(shouldRelease(baseInput)).toEqual({
      shouldRelease: true,
      version: '0.1.1',
      reason: 'Ready to release v0.1.1',
    });
  });

  it('returns false on push when lightweight or annotated v<version> tag already exists on origin', () => {
    const withLightweightTag = shouldRelease({
      ...baseInput,
      refs: `${SHA_A}\trefs/tags/v0.1.1\n`,
    });
    expect(withLightweightTag.shouldRelease).toBe(false);
    expect(withLightweightTag.version).toBe('0.1.1');
    expect(withLightweightTag.reason).toMatch(/already exists on origin/);

    const withAnnotatedTag = shouldRelease({
      ...baseInput,
      refs: `${TAG_OBJ_SHA}\trefs/tags/v0.1.1\n${SHA_A}\trefs/tags/v0.1.1^{}\n`,
    });
    expect(withAnnotatedTag.shouldRelease).toBe(false);
    expect(withAnnotatedTag.reason).toMatch(/already exists on origin/);
  });

  it('allows workflow_dispatch to retry or verify even when v<version> tag already exists on origin', () => {
    const existingTag = shouldRelease({
      ...baseInput,
      eventName: 'workflow_dispatch',
      refs: `${SHA_A}\trefs/tags/v0.1.1\n`,
    });
    expect(existingTag.shouldRelease).toBe(true);
    expect(existingTag.version).toBe('0.1.1');
    expect(existingTag.reason).toMatch(/workflow_dispatch/);

    const missingTag = shouldRelease({
      ...baseInput,
      eventName: 'workflow_dispatch',
    });
    expect(missingTag.shouldRelease).toBe(true);
    expect(missingTag.version).toBe('0.1.1');
  });

  it('returns false when pending changeset markdown files exist', () => {
    for (const eventName of ['push', 'workflow_dispatch']) {
      const result = shouldRelease({
        ...baseInput,
        eventName,
        changesetEntries: ['config.json', 'README.md', 'tiny-fox.md'],
      });
      expect(result.shouldRelease).toBe(false);
      expect(result.version).toBe('0.1.1');
      expect(result.reason).toMatch(/Pending changeset/);
    }
  });

  it('returns false when package.json version is not stable x.y.z', () => {
    for (const version of [undefined, '', 'v0.1.1', '0.1.1-rc.1', '0.1.1+build.1']) {
      const result = shouldRelease({ ...baseInput, version });
      expect(result.shouldRelease).toBe(false);
      expect(result.version).toBe('');
      expect(result.reason).toMatch(/not a stable x\.y\.z/);
    }
  });

  it('returns false when CHANGELOG.md does not start with a nonempty ## <version> section', () => {
    const olderVersion = shouldRelease({
      ...baseInput,
      version: '0.1.0',
      refs: '',
    });
    expect(olderVersion.shouldRelease).toBe(false);
    expect(olderVersion.reason).toMatch(/does not start with "## 0\.1\.0"/);

    const unreleasedFirst = shouldRelease({
      ...baseInput,
      changelog: '# code-inventory-action\n\n## Unreleased\n\n- WIP\n\n## 0.1.1\n\n- Fix.\n',
    });
    expect(unreleasedFirst.shouldRelease).toBe(false);
    expect(unreleasedFirst.reason).toMatch(/does not start with "## 0\.1\.1"/);

    const emptyTopSection = shouldRelease({
      ...baseInput,
      changelog: '# code-inventory-action\n\n## 0.1.1\n\n## 0.1.0\n\n- Initial.\n',
    });
    expect(emptyTopSection.shouldRelease).toBe(false);
    expect(emptyTopSection.reason).toMatch(/section for 0\.1\.1 is empty/);

    const duplicateSection = shouldRelease({
      ...baseInput,
      changelog: '# code-inventory-action\n\n## 0.1.1\n\n- First.\n\n## 0.1.1\n\n- Second.\n',
    });
    expect(duplicateSection.shouldRelease).toBe(false);
    expect(duplicateSection.reason).toMatch(/duplicate sections for 0\.1\.1/);
  });

  it('ignores level-2 headings inside code fences before the real top changelog section', () => {
    const fencedChangelog = [
      '# code-inventory-action',
      '',
      '```md',
      '## 9.9.9',
      '```',
      '',
      '## 0.1.1',
      '',
      '- Real entry.',
    ].join('\n');
    expect(shouldRelease({ ...baseInput, changelog: fencedChangelog }).shouldRelease).toBe(true);
  });

  it('returns false for unsupported events', () => {
    for (const eventName of ['pull_request', 'schedule', '']) {
      const result = shouldRelease({ ...baseInput, eventName });
      expect(result.shouldRelease).toBe(false);
      expect(result.version).toBe('');
      expect(result.reason).toMatch(/Unsupported event/);
    }
  });
});

describe('detect and CLI --detect mode', () => {
  it('writes should-release and version outputs to GITHUB_OUTPUT against a real local git remote', async () => {
    const { workDir } = createLocalReleaseRepo({ version: '0.2.0' });
    const outputFile = join(makeScratchDir('github-output'), 'output.txt');

    await main(['--detect'], { GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: outputFile }, workDir);
    expect(readFileSync(outputFile, 'utf8')).toBe('should-release=true\nversion=0.2.0\n');

    git(workDir, 'tag', 'v0.2.0');
    git(workDir, 'push', 'origin', 'v0.2.0');

    const outputAfterTag = join(makeScratchDir('github-output'), 'after-tag.txt');
    await main(['--detect'], { GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: outputAfterTag }, workDir);
    expect(readFileSync(outputAfterTag, 'utf8')).toBe('should-release=false\nversion=0.2.0\n');

    const outputDispatch = join(makeScratchDir('github-output'), 'dispatch.txt');
    await main(['--detect'], { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: outputDispatch }, workDir);
    expect(readFileSync(outputDispatch, 'utf8')).toBe('should-release=true\nversion=0.2.0\n');
  });

  it('reports should-release=false when a pending changeset exists in .changeset/', () => {
    const { workDir } = createLocalReleaseRepo({
      version: '0.2.0',
      changesets: { 'pending-fix.md': '---\n"code-inventory-action": patch\n---\n\nPending.\n' },
    });
    const result = detect({ GITHUB_EVENT_NAME: 'push' }, workDir, () => '');
    expect(result.shouldRelease).toBe(false);
    expect(result.version).toBe('0.2.0');
    expect(result.reason).toMatch(/Pending changeset/);
  });

  it('rejects unknown CLI arguments via main and native node execution', async () => {
    await expect(main(['--unknown'])).rejects.toThrow(/Usage: node scripts\/release\.ts/);

    const run = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'release.ts'), '--unknown'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/Usage: node scripts\/release\.ts/);
  });
});

describe('publish environment guards', () => {
  it('refuses unsupported events and enforces protected main guards for push and workflow_dispatch', async () => {
    await expect(publish({ GITHUB_EVENT_NAME: 'pull_request' }, REPO_ROOT)).rejects.toThrow(
      /GITHUB_EVENT_NAME must be "push" or "workflow_dispatch"/,
    );
    await expect(publish({}, REPO_ROOT)).rejects.toThrow(/GITHUB_EVENT_NAME must be "push" or "workflow_dispatch"/);

    for (const eventName of ['push', 'workflow_dispatch']) {
      await expect(publish({ GITHUB_EVENT_NAME: eventName, GITHUB_REF: 'refs/heads/feat' }, REPO_ROOT)).rejects.toThrow(
        /GITHUB_REF must be "refs\/heads\/main"/,
      );

      await expect(
        publish(
          { GITHUB_EVENT_NAME: eventName, GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'false' },
          REPO_ROOT,
        ),
      ).rejects.toThrow(/GITHUB_REF_PROTECTED/);

      await expect(
        publish(
          {
            GITHUB_EVENT_NAME: eventName,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_REF_PROTECTED: 'true',
            GITHUB_REPOSITORY: 'invalid-repo',
          },
          REPO_ROOT,
        ),
      ).rejects.toThrow(/invalid GITHUB_REPOSITORY/);

      await expect(
        publish(
          {
            GITHUB_EVENT_NAME: eventName,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_REF_PROTECTED: 'true',
            GITHUB_REPOSITORY: 'Huldoser/code-inventory-action',
            GITHUB_SHA: SHA_A,
          },
          REPO_ROOT,
        ),
      ).rejects.toThrow(/does not match HEAD/);
    }
  });

  it('refuses to publish when pending changeset files exist', async () => {
    const { workDir, headSha } = createLocalReleaseRepo({
      version: '0.2.0',
      changesets: { 'unreleased.md': '---\n"code-inventory-action": patch\n---\n\nFix.\n' },
    });

    await expect(
      publish(
        {
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_REF_PROTECTED: 'true',
          GITHUB_REPOSITORY: 'Huldoser/code-inventory-action',
          GITHUB_SHA: headSha,
        },
        workDir,
      ),
    ).rejects.toThrow(/pending changeset files exist/);
  });

  it('supports --publish CLI flag and default no-arg publish mode', async () => {
    await expect(main([], { GITHUB_EVENT_NAME: 'pull_request' }, REPO_ROOT)).rejects.toThrow(/GITHUB_EVENT_NAME/);
    await expect(main(['--publish'], { GITHUB_EVENT_NAME: 'pull_request' }, REPO_ROOT)).rejects.toThrow(
      /GITHUB_EVENT_NAME/,
    );
  });
});
