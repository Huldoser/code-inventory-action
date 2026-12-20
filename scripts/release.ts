import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const MAJOR_TAG_RE = /^v(?:0|[1-9]\d*)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type ReleaseStep = 'create tag' | 'create release' | 'done';
export type MajorTagStep = 'create' | 'update' | 'done';

export interface ReleaseDetectionInput {
  readonly version: unknown;
  readonly changelog: string;
  readonly changesetEntries: readonly string[];
  readonly refs: string;
  readonly eventName: string;
}

export interface ReleaseDetectionResult {
  readonly shouldRelease: boolean;
  readonly version: string;
  readonly reason: string;
}

export interface WaitOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function normalizeText(text: string): string {
  return text.replaceAll('\r\n', '\n').trim();
}

function assertStableSemver(version: unknown): asserts version is string {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid release version "${String(version)}" (expected stable x.y.z)`);
  }
}

/**
 * Validate `version` as a stable `x.y.z` semver string and extract its `## <version>` section from `CHANGELOG.md`.
 */
export function releaseNotes(version: unknown, changelog: string): string {
  assertStableSemver(version);

  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  const heading = `## ${version}`;
  const matches: number[] = [];

  let activeFence: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedStart = line.trimStart();
    if (activeFence !== undefined) {
      if (trimmedStart.startsWith(activeFence)) {
        activeFence = undefined;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (fenceMatch) {
      activeFence = fenceMatch[1]![0]!.repeat(fenceMatch[1]!.length);
      continue;
    }
    if (line.trimEnd() === heading) {
      matches.push(i);
    }
  }

  if (matches.length === 0) {
    throw new Error(`CHANGELOG.md is missing a section for ${version}`);
  }
  if (matches.length > 1) {
    throw new Error(`CHANGELOG.md has duplicate sections for ${version}`);
  }

  const sectionLines: string[] = [];
  let inSectionFence: string | undefined;
  for (let i = matches[0]! + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedStart = line.trimStart();
    if (inSectionFence !== undefined) {
      if (trimmedStart.startsWith(inSectionFence)) {
        inSectionFence = undefined;
      }
      sectionLines.push(line);
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (fenceMatch) {
      inSectionFence = fenceMatch[1]![0]!.repeat(fenceMatch[1]!.length);
      sectionLines.push(line);
      continue;
    }
    if (/^#{1,2}\s/.test(line)) {
      break;
    }
    sectionLines.push(line);
  }

  const body = sectionLines.join('\n').trim();
  if (body.length === 0) {
    throw new Error(`CHANGELOG.md section for ${version} is empty`);
  }
  return body;
}

/** Return the floating major tag name (`v<major>`) for a stable `x.y.z` semver string. */
export function majorTag(version: string): string {
  assertStableSemver(version);
  const major = version.split('.')[0]!;
  return `v${major}`;
}

function firstChangelogHeading(changelog: string): string | undefined {
  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  let activeFence: string | undefined;
  for (const line of lines) {
    const trimmedStart = line.trimStart();
    if (activeFence !== undefined) {
      if (trimmedStart.startsWith(activeFence)) {
        activeFence = undefined;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (fenceMatch) {
      activeFence = fenceMatch[1]![0]!.repeat(fenceMatch[1]!.length);
      continue;
    }
    if (/^##\s/.test(line)) {
      return line.trimEnd();
    }
  }
  return undefined;
}

/**
 * Return true when `.changeset/` contains any pending changeset markdown files (ignoring `README.md`).
 */
export function hasPendingChangesets(entries: readonly string[]): boolean {
  return entries.some((entry) => {
    const lower = entry.toLowerCase();
    return lower.endsWith('.md') && lower !== 'readme.md';
  });
}

function readChangesetEntries(repoRoot: string): string[] {
  const changesetDir = join(repoRoot, '.changeset');
  if (!existsSync(changesetDir)) {
    return [];
  }
  return readdirSync(changesetDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

function parseRefs(refs: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of refs.replaceAll('\r\n', '\n').split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length !== 2) {
      throw new Error(`Unexpected git ls-remote line: "${line}"`);
    }
    const [refSha, refName] = parts as [string, string];
    map.set(refName, refSha.toLowerCase());
  }
  return map;
}

function resolveTagSha(refMap: ReadonlyMap<string, string>, tag: string): string | undefined {
  return refMap.get(`refs/tags/${tag}^{}`) ?? refMap.get(`refs/tags/${tag}`);
}

/**
 * Determine whether the current commit should run the release pipeline (`verify` + `release`).
 *
 * Requires a stable `x.y.z` version, no pending `.changeset/*.md` files (ignoring `README.md`), and a `CHANGELOG.md`
 * starting with a nonempty `## <version>` section. On `push`, also requires that `refs/tags/v<version>` does not yet
 * exist on `origin`; `workflow_dispatch` allows retrying or verifying an incomplete release or floating `v<major>`
 * sync.
 */
export function shouldRelease(input: ReleaseDetectionInput): ReleaseDetectionResult {
  if (input.eventName !== 'push' && input.eventName !== 'workflow_dispatch') {
    return {
      shouldRelease: false,
      version: '',
      reason: `Unsupported event "${input.eventName}" (expected "push" or "workflow_dispatch")`,
    };
  }

  if (typeof input.version !== 'string' || !SEMVER_RE.test(input.version)) {
    return {
      shouldRelease: false,
      version: '',
      reason: `package.json version "${String(input.version)}" is not a stable x.y.z semver`,
    };
  }

  const version = input.version;

  if (hasPendingChangesets(input.changesetEntries)) {
    return {
      shouldRelease: false,
      version,
      reason: 'Pending changeset files exist in .changeset/',
    };
  }

  const topHeading = firstChangelogHeading(input.changelog);
  if (topHeading !== `## ${version}`) {
    return {
      shouldRelease: false,
      version,
      reason: `CHANGELOG.md does not start with "## ${version}" (found ${topHeading ? `"${topHeading}"` : 'no release heading'})`,
    };
  }

  try {
    releaseNotes(version, input.changelog);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      shouldRelease: false,
      version,
      reason: message,
    };
  }

  const tag = `v${version}`;
  const refMap = parseRefs(input.refs);
  const tagSha = resolveTagSha(refMap, tag);

  if (tagSha !== undefined && input.eventName === 'push') {
    return {
      shouldRelease: false,
      version,
      reason: `Tag ${tag} already exists on origin (${tagSha})`,
    };
  }

  const reason =
    tagSha !== undefined
      ? `Manual workflow_dispatch for ${tag} (tag exists at ${tagSha}; verifying release and floating major tag)`
      : `Ready to release ${tag}`;

  return {
    shouldRelease: true,
    version,
    reason,
  };
}

/**
 * Determine the next idempotent step for publishing an immutable `v<version>` tag and GitHub Release.
 */
export function nextStep(sha: string, tag: string, body: string, refs: string, releases: unknown[]): ReleaseStep {
  const expectedSha = sha.toLowerCase();
  const refMap = parseRefs(refs);

  const mainSha = refMap.get('refs/heads/main');
  if (mainSha !== expectedSha) {
    throw new Error(`refs/heads/main is ${mainSha ?? 'missing'}, expected ${expectedSha}`);
  }

  if (!Array.isArray(releases)) {
    throw new Error('Expected releases to be an array');
  }

  const matchingReleases: Record<string, unknown>[] = [];
  for (const entry of releases) {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error('Unexpected non-object entry in releases list');
    }
    const record = entry as Record<string, unknown>;
    if (record.tag_name === tag) {
      matchingReleases.push(record);
    }
  }

  if (matchingReleases.length > 1) {
    throw new Error(`Multiple releases found for ${tag}`);
  }

  const release = matchingReleases[0];
  const tagSha = resolveTagSha(refMap, tag);

  if (tagSha !== undefined && tagSha !== expectedSha) {
    throw new Error(`Tag ${tag} already points to ${tagSha}, expected ${expectedSha}`);
  }

  if (tagSha === undefined) {
    if (release !== undefined) {
      throw new Error(`Release for ${tag} already exists without matching tag (draft=${String(release.draft)})`);
    }
    return 'create tag';
  }

  if (release === undefined) {
    return 'create release';
  }

  if (release.draft !== false) {
    throw new Error(`Release for ${tag} is a draft`);
  }
  if (release.prerelease !== false) {
    throw new Error(`Release for ${tag} is marked as a prerelease`);
  }
  if (typeof release.name === 'string' && release.name.length > 0 && release.name !== tag) {
    throw new Error(`Release for ${tag} has conflicting title "${release.name}"`);
  }
  const actualBody = typeof release.body === 'string' ? normalizeText(release.body) : '';
  if (actualBody !== normalizeText(body)) {
    throw new Error(`Release for ${tag} already exists with different release notes`);
  }

  return 'done';
}

/**
 * Determine whether the floating `v<major>` tag needs to be created, updated, or is already at `sha`.
 */
export function nextMajorTagStep(sha: string, major: string, refs: string): MajorTagStep {
  if (!MAJOR_TAG_RE.test(major)) {
    throw new Error(`Invalid major tag "${major}" (expected v<major>)`);
  }

  const expectedSha = sha.toLowerCase();
  const refMap = parseRefs(refs);
  const majorSha = resolveTagSha(refMap, major);

  if (majorSha === undefined) {
    return 'create';
  }
  if (majorSha !== expectedSha) {
    return 'update';
  }
  return 'done';
}

/**
 * Poll `check` until it returns `expected` to absorb GitHub API propagation lag after POST/PATCH calls.
 */
export async function waitForStep<T extends string>(
  expected: T,
  check: () => T | Promise<T>,
  options: WaitOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? 6;
  const delayMs = options.delayMs ?? 1_000;
  const sleep = options.sleep ?? defaultSleep;

  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error(`attempts must be a positive integer, got ${attempts}`);
  }

  let last: T | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const current = await check();
    if (current === expected) {
      return;
    }
    last = current;
    if (attempt < attempts) {
      await sleep(delayMs);
    }
  }

  throw new Error(`Timed out waiting for step "${expected}" after ${attempts} attempts (last: "${String(last)}")`);
}

function execText(file: string, args: readonly string[], cwd: string, input?: string): string {
  try {
    return execFileSync(file, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(input !== undefined ? { input } : {}),
    });
  } catch (error: unknown) {
    const details =
      typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.trim()
        : '';
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(details ? `${message}\n${details}` : message, { cause: error });
  }
}

function ghJson(method: 'POST' | 'PATCH', endpoint: string, payload: Record<string, unknown>, cwd: string): string {
  return execText('gh', ['api', '--method', method, endpoint, '--input', '-'], cwd, JSON.stringify(payload));
}

export function detect(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string = REPO_ROOT,
  readRefs?: () => string,
): ReleaseDetectionResult {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
  const changelogPath = join(repoRoot, 'CHANGELOG.md');
  const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : '';
  const changesetEntries = readChangesetEntries(repoRoot);
  const eventName = env.GITHUB_EVENT_NAME ?? 'push';
  const refs = readRefs ? readRefs() : execText('git', ['ls-remote', '--tags', 'origin'], repoRoot);

  const result = shouldRelease({
    version: pkg.version,
    changelog,
    changesetEntries,
    refs,
    eventName,
  });

  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `should-release=${result.shouldRelease ? 'true' : 'false'}\nversion=${result.version}\n`,
      'utf8',
    );
  }

  process.stdout.write(
    `detect: should-release=${result.shouldRelease ? 'true' : 'false'} version=${result.version || '(none)'} (${result.reason})\n`,
  );

  return result;
}

export async function publish(env: NodeJS.ProcessEnv = process.env, repoRoot: string = REPO_ROOT): Promise<void> {
  if (env.GITHUB_EVENT_NAME !== 'push' && env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error(`Refusing to publish: GITHUB_EVENT_NAME must be "push" or "workflow_dispatch"`);
  }
  if (env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error(`Refusing to publish: GITHUB_REF must be "refs/heads/main"`);
  }
  if (env.GITHUB_REF_PROTECTED !== 'true') {
    throw new Error(`Refusing to publish: GITHUB_REF_PROTECTED must be "true"`);
  }

  const repository = env.GITHUB_REPOSITORY ?? '';
  if (!REPO_RE.test(repository)) {
    throw new Error(`Refusing to publish: invalid GITHUB_REPOSITORY "${repository}"`);
  }

  const sha = (env.GITHUB_SHA ?? '').toLowerCase();
  if (!SHA_RE.test(sha)) {
    throw new Error(`Refusing to publish: invalid GITHUB_SHA "${env.GITHUB_SHA ?? ''}"`);
  }

  const headSha = execText('git', ['rev-parse', 'HEAD'], repoRoot).trim().toLowerCase();
  if (sha !== headSha) {
    throw new Error(`Refusing to publish: GITHUB_SHA (${sha}) does not match HEAD (${headSha})`);
  }

  if (hasPendingChangesets(readChangesetEntries(repoRoot))) {
    throw new Error('Refusing to publish: pending changeset files exist in .changeset/');
  }

  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
  const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const notes = releaseNotes(pkg.version, changelog);
  const version = pkg.version as string;
  const topHeading = firstChangelogHeading(changelog);
  if (topHeading !== `## ${version}`) {
    throw new Error(
      `Refusing to publish: CHANGELOG.md does not start with "## ${version}" (found ${topHeading ? `"${topHeading}"` : 'no release heading'})`,
    );
  }
  const tag = `v${version}`;
  const major = majorTag(version);

  const readRefs = (): string => execText('git', ['ls-remote', '--heads', '--tags', 'origin'], repoRoot);
  const readReleases = (): unknown[] => {
    const raw = execText('gh', ['api', '--paginate', '--slurp', `repos/${repository}/releases`], repoRoot);
    const pages = JSON.parse(raw) as unknown;
    if (!Array.isArray(pages)) {
      throw new Error('Unexpected releases API response');
    }
    return pages.flat();
  };

  let step = nextStep(sha, tag, notes, readRefs(), readReleases());

  if (step === 'create tag') {
    process.stdout.write(`Creating tag ${tag} at ${sha}\n`);
    ghJson('POST', `repos/${repository}/git/refs`, { ref: `refs/tags/${tag}`, sha }, repoRoot);
    await waitForStep('create release', () => nextStep(sha, tag, notes, readRefs(), readReleases()));
    step = 'create release';
  }

  if (step === 'create release') {
    process.stdout.write(`Creating GitHub Release ${tag}\n`);
    ghJson(
      'POST',
      `repos/${repository}/releases`,
      {
        tag_name: tag,
        name: tag,
        body: notes,
        draft: false,
        prerelease: false,
      },
      repoRoot,
    );
    await waitForStep('done', () => nextStep(sha, tag, notes, readRefs(), readReleases()));
  } else {
    process.stdout.write(`Release ${tag} already published at ${sha}\n`);
  }

  const majorStep = nextMajorTagStep(sha, major, readRefs());
  if (majorStep === 'create') {
    process.stdout.write(`Creating floating tag ${major} at ${sha}\n`);
    ghJson('POST', `repos/${repository}/git/refs`, { ref: `refs/tags/${major}`, sha }, repoRoot);
    await waitForStep('done', () => nextMajorTagStep(sha, major, readRefs()));
  } else if (majorStep === 'update') {
    process.stdout.write(`Updating floating tag ${major} to ${sha}\n`);
    ghJson('PATCH', `repos/${repository}/git/refs/tags/${major}`, { sha, force: true }, repoRoot);
    await waitForStep('done', () => nextMajorTagStep(sha, major, readRefs()));
  } else {
    process.stdout.write(`Floating tag ${major} already points to ${sha}\n`);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string = REPO_ROOT,
): Promise<void> {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--publish')) {
    await publish(env, repoRoot);
    return;
  }
  if (argv.length === 1 && argv[0] === '--detect') {
    detect(env, repoRoot);
    return;
  }
  throw new Error(`Usage: node scripts/release.ts [--detect | --publish] (got: ${argv.join(' ')})`);
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`release failed: ${message}\n`);
    process.exitCode = 1;
  });
}
