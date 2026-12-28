import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_COMMENT_LENGTH,
  STICKY_MARKER,
  downloadArtifactFiles,
  ensureStickyMarker,
  escapeMarkdown,
  evaluateFailOn,
  extractZipEntries,
  isBlockingDiagnostic,
  mergeSarifLogs,
  parseBooleanInput,
  parseFailOn,
  parseInputs,
  parseMode,
  parseTimeoutMinutes,
  renderCommentMarkdown,
  resolveCodeInventoryBin,
  runComment,
  truncateComment,
  upsertStickyComment,
  type ActionReport,
  type ReportSummary,
  type SarifLog,
} from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SCRATCH_ROOT = join(REPO_ROOT, 'test', '.scratch');
const tempDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const dir = join(SCRATCH_ROOT, `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a minimal valid ZIP archive buffer (STORE or DEFLATE) for testing extractZipEntries and artifact downloads. */
function buildZip(entries: { name: string; content: string | Buffer; method?: 0 | 8 }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const method = entry.method ?? 8;
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe('input parsing', () => {
  it('applies documented defaults when env vars are unset', () => {
    const inputs = parseInputs({});
    expect(inputs).toEqual({
      mode: 'scan',
      directory: '.',
      baseRef: '',
      headRef: '',
      config: '',
      noConfig: false,
      skipTypecheck: false,
      checkBoundaries: false,
      checkCycles: false,
      checkDeps: false,
      boundariesBaseline: '',
      cyclesBaseline: '',
      depsBaseline: '',
      sarif: true,
      failOn: [],
      githubToken: '',
      artifactName: 'code-inventory-report',
      timeoutMinutes: 10,
    });
  });

  it('resolves the locked code-inventory CLI by default and honors an explicit override', () => {
    const resolved = resolveCodeInventoryBin();
    expect(resolved).toMatch(/node_modules[/\\]code-inventory[/\\]dist[/\\]cli\.js$/);
    expect(existsSync(resolved)).toBe(true);
    expect(resolveCodeInventoryBin('   ')).toBe(resolved);
    expect(resolveCodeInventoryBin(' /custom/bin/code-inventory ')).toBe('/custom/bin/code-inventory');
  });

  it('validates booleans, modes, timeout-minutes, fail-on gates, and config conflicts', () => {
    expect(parseBooleanInput('TRUE', false, 'x')).toBe(true);
    expect(parseBooleanInput(' false ', true, 'x')).toBe(false);
    expect(() => parseBooleanInput('yes', false, 'x')).toThrow(/Invalid boolean input/);

    expect(parseMode('scan-and-comment')).toBe('scan-and-comment');
    expect(() => parseMode('upload')).toThrow(/Invalid mode/);

    expect(parseTimeoutMinutes('2.5')).toBe(2.5);
    expect(() => parseTimeoutMinutes('0')).toThrow(/Invalid timeout-minutes/);
    expect(() => parseTimeoutMinutes('abc')).toThrow(/Invalid timeout-minutes/);

    expect(parseFailOn('boundaries, cycles , blocking-diagnostics , boundaries')).toEqual([
      'boundaries',
      'cycles',
      'blocking-diagnostics',
    ]);
    expect(() => parseFailOn('boundaries,unknown-gate')).toThrow(/Invalid fail-on gate/);
    expect(isBlockingDiagnostic('unresolved-module')).toBe(true);
    expect(isBlockingDiagnostic('TS1005')).toBe(true);
    expect(isBlockingDiagnostic('unresolved-call')).toBe(false);
    expect(isBlockingDiagnostic('typecheck-skipped')).toBe(false);
    expect(isBlockingDiagnostic('TS2322')).toBe(false);

    expect(() => parseInputs({ INPUT_CONFIG: 'custom.json', INPUT_NO_CONFIG: 'true' })).toThrow(/cannot be combined/);
  });
});

describe('fail-on evaluation', () => {
  const cleanSummary: ReportSummary = {
    completeness: 'complete',
    diagnostics: 0,
    changedSymbols: 2,
    candidateTests: 1,
    boundaryViolations: 0,
    cycles: 0,
    unlistedDeps: 0,
    devInProduction: 0,
  };

  it('stays informational when fail-on is empty', () => {
    const dirty: ReportSummary = {
      ...cleanSummary,
      completeness: 'partial',
      diagnostics: 3,
      boundaryViolations: 2,
      cycles: 1,
      unlistedDeps: 1,
      devInProduction: 1,
    };
    const result = evaluateFailOn([], dirty);
    expect(result.failed).toBe(false);
    expect(result.triggered).toEqual([]);
  });

  it('triggers only opted-in gates or all matching gates for any', () => {
    const dirty: ReportSummary = {
      ...cleanSummary,
      completeness: 'partial',
      diagnostics: 2,
      boundaryViolations: 1,
      cycles: 2,
      unlistedDeps: 3,
      devInProduction: 1,
    };
    expect(evaluateFailOn(['boundaries'], dirty)).toMatchObject({
      failed: true,
      triggered: ['boundaries'],
    });
    expect(evaluateFailOn(['cycles', 'dev-in-production'], dirty)).toMatchObject({
      failed: true,
      triggered: ['cycles', 'dev-in-production'],
    });
    expect(evaluateFailOn(['any'], dirty)).toMatchObject({
      failed: true,
      triggered: ['partial', 'boundaries', 'cycles', 'unlisted-deps', 'dev-in-production'],
    });
    expect(evaluateFailOn(['any'], cleanSummary)).toMatchObject({
      failed: false,
      triggered: [],
    });

    // blocking-diagnostics passes on partial scans with only non-blocking diagnostics (e.g. unresolved-call)
    expect(
      evaluateFailOn(['blocking-diagnostics'], {
        ...cleanSummary,
        completeness: 'partial',
        diagnostics: 12,
        blockingDiagnostics: 0,
      }),
    ).toMatchObject({
      failed: false,
      triggered: [],
    });
    expect(
      evaluateFailOn(['blocking-diagnostics'], {
        ...cleanSummary,
        completeness: 'partial',
        diagnostics: 12,
        blockingDiagnostics: 2,
      }),
    ).toMatchObject({
      failed: true,
      triggered: ['blocking-diagnostics'],
    });
  });
});

describe('SARIF merging', () => {
  it('merges multiple SARIF logs deterministically with deduplicated sorted rules and results', () => {
    const logA: SarifLog = {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'code-inventory',
              version: '0.10.0',
              informationUri: 'https://huldoser.github.io/code-inventory/',
              rules: [{ id: 'zeta-rule', shortDescription: { text: 'Zeta' } }],
            },
          },
          results: [
            {
              ruleId: 'zeta-rule',
              level: 'error',
              message: { text: 'Zeta violation' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: 5 } } }],
            },
          ],
        },
      ],
    };
    const logB: SarifLog = {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'code-inventory',
              version: '0.10.0',
              informationUri: 'https://huldoser.github.io/code-inventory/',
              rules: [
                { id: 'alpha-rule', shortDescription: { text: 'Alpha' } },
                { id: 'zeta-rule', shortDescription: { text: 'Duplicate Zeta' } },
              ],
            },
          },
          results: [
            {
              ruleId: 'alpha-rule',
              level: 'warning',
              message: { text: 'Alpha warning' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }],
            },
            {
              ruleId: 'zeta-rule',
              level: 'error',
              message: { text: 'Zeta violation' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: 5 } } }],
            },
          ],
        },
      ],
    };

    const merged1 = mergeSarifLogs([logA, logB]);
    const merged2 = mergeSarifLogs([logB, logA]);
    expect(merged1.version).toBe('2.1.0');
    expect(merged1.runs).toHaveLength(1);
    expect(merged1.runs[0]!.tool.driver.rules.map((r) => r.id)).toEqual(['alpha-rule', 'zeta-rule']);
    expect(merged1.runs[0]!.results.map((r) => r.ruleId)).toEqual(['alpha-rule', 'zeta-rule']);
    expect(merged1.runs[0]!.results).toEqual(merged2.runs[0]!.results);
  });

  it('produces a valid empty SARIF 2.1.0 log when given no input logs', () => {
    const empty = mergeSarifLogs([], '0.10.0');
    expect(empty.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(empty.version).toBe('2.1.0');
    expect(empty.runs).toHaveLength(1);
    expect(empty.runs[0]!.tool.driver.version).toBe('0.10.0');
    expect(empty.runs[0]!.results).toEqual([]);
  });
});

describe('comment rendering, escaping, and truncation', () => {
  it('renders sticky marker and escapes untrusted markdown/HTML sequences', () => {
    const md = renderCommentMarkdown({
      directory: '.',
      snapshotId: 'snap-123',
      changeRange: 'abc...def',
      summary: {
        completeness: 'complete',
        diagnostics: 0,
        changedSymbols: 1,
        candidateTests: 1,
        boundaryViolations: 0,
        cycles: 0,
        unlistedDeps: 0,
        devInProduction: 0,
      },
      failOn: { gates: [], failed: false, triggered: [], reasons: [] },
      checks: { changeImpact: true, boundaries: false, cycles: false, deps: false },
      changedSymbols: [
        {
          name: '<img src=x onerror=alert(1)>|bad',
          kind: 'function',
          file: 'src/[evil].ts',
          line: 10,
          exportedAs: ['default'],
          referenceCount: 2,
          candidateTests: ['test/evil.test.ts'],
        },
      ],
      diffNotes: [],
      boundaryViolations: [],
      cycles: [],
      dependencyIssues: [],
      diagnostics: [],
    });

    expect(md.startsWith(STICKY_MARKER)).toBe(true);
    expect(md).not.toContain('<img src=x');
    expect(md).toContain(escapeMarkdown('<img src=x onerror=alert(1)>|bad'));
    expect(ensureStickyMarker('plain body').startsWith(STICKY_MARKER)).toBe(true);
    expect(ensureStickyMarker(md)).toBe(md);
  });

  it('truncates oversized comments cleanly within GitHub 65,536-character limit', () => {
    const huge =
      STICKY_MARKER +
      '\n## Huge\n<details>\n<summary>Items</summary>\n' +
      Array.from({ length: 3000 }, (_, i) => `- item ${i}: ${'x'.repeat(30)}`).join('\n') +
      '\n</details>\n';
    expect(huge.length).toBeGreaterThan(MAX_COMMENT_LENGTH);
    const truncated = truncateComment(huge);
    expect(truncated.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
    expect(truncated).toContain('Output truncated');
    expect(truncated).toContain('</details>');
  });
});

describe('ZIP extraction and GitHub REST API', () => {
  it('extracts STORE and DEFLATE entries and rejects path traversal', () => {
    const zip = buildZip([
      { name: 'report.json', content: '{"ok":true}', method: 8 },
      { name: 'comment.md', content: 'hello', method: 0 },
    ]);
    const entries = extractZipEntries(zip);
    expect(entries.get('report.json')?.toString('utf8')).toBe('{"ok":true}');
    expect(entries.get('comment.md')?.toString('utf8')).toBe('hello');

    const evilZip = buildZip([{ name: '../escape.txt', content: 'nope', method: 0 }]);
    expect(() => extractZipEntries(evilZip)).toThrow(/unsafe ZIP entry path/);
  });

  it('creates a new sticky comment and updates an existing sticky comment', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const fetchCreate: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      if (method === 'GET') {
        return new Response(JSON.stringify([{ id: 10, body: 'unrelated comment' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 99, html_url: 'https://github.com/o/r/pull/7#issuecomment-99' }), {
        status: 201,
      });
    };

    const created = await upsertStickyComment({
      repository: 'Huldoser/demo',
      pullRequestNumber: 7,
      body: `${STICKY_MARKER}\nhello`,
      marker: STICKY_MARKER,
      token: 'tok',
      fetchImpl: fetchCreate,
    });
    expect(created).toEqual({
      action: 'created',
      commentId: 99,
      url: 'https://github.com/o/r/pull/7#issuecomment-99',
    });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);

    const updateCalls: { url: string; method: string }[] = [];
    const fetchUpdate: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      updateCalls.push({ url, method });
      if (method === 'GET') {
        return new Response(
          JSON.stringify([
            { id: 42, body: `${STICKY_MARKER}\nold body`, html_url: 'https://github.com/o/r/pull/7#c42' },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 42, html_url: 'https://github.com/o/r/pull/7#c42' }), { status: 200 });
    };

    const updated = await upsertStickyComment({
      repository: 'Huldoser/demo',
      pullRequestNumber: 7,
      body: `${STICKY_MARKER}\nnew body`,
      marker: STICKY_MARKER,
      token: 'tok',
      fetchImpl: fetchUpdate,
    });
    expect(updated.action).toBe('updated');
    expect(updated.commentId).toBe(42);
    expect(updateCalls).toEqual([
      { url: 'https://api.github.com/repos/Huldoser/demo/issues/7/comments?per_page=100&page=1', method: 'GET' },
      { url: 'https://api.github.com/repos/Huldoser/demo/issues/comments/42', method: 'PATCH' },
    ]);
  });

  it('downloads workflow_run artifact ZIP without leaking Authorization on redirect and comments on fork PR', async () => {
    const scratch = makeScratchDir('comment-mode');
    const eventPath = join(scratch, 'event.json');
    const summaryPath = join(scratch, 'summary.md');
    writeFileSync(
      eventPath,
      JSON.stringify({ workflow_run: { id: 555, event: 'pull_request', pull_requests: [] } }),
      'utf8',
    );

    const reportPayload: Partial<ActionReport> = {
      schemaVersion: 1,
      kind: 'code-inventory-action-report',
      pullRequestNumber: 123,
      commentMarkdown: `${STICKY_MARKER}\n## From fork PR #123\n`,
    };
    const artifactZip = buildZip([
      { name: 'report.json', content: JSON.stringify(reportPayload), method: 8 },
      { name: 'comment.md', content: `${STICKY_MARKER}\n## From fork PR #123\n`, method: 8 },
    ]);

    let blobAuthHeader: string | null = null;
    let postedPrUrl = '';
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      if (url.endsWith('/actions/runs/555/artifacts?per_page=100&page=1')) {
        return new Response(
          JSON.stringify({ artifacts: [{ id: 888, name: 'code-inventory-report', expired: false }] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/actions/artifacts/888/zip')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://blob.example.test/artifact.zip' },
        });
      }
      if (url === 'https://blob.example.test/artifact.zip') {
        blobAuthHeader = headers.get('authorization');
        return new Response(new Uint8Array(artifactZip), { status: 200 });
      }
      if (url.endsWith('/issues/123/comments?per_page=100&page=1') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/issues/123/comments') && method === 'POST') {
        postedPrUrl = url;
        return new Response(JSON.stringify({ id: 701, html_url: 'https://github.com/Huldoser/demo/pull/123#c701' }), {
          status: 201,
        });
      }
      return new Response('unexpected request: ' + url, { status: 500 });
    };

    const outcome = await runComment({
      artifactName: 'code-inventory-report',
      githubToken: 'secret-token',
      repository: 'Huldoser/demo',
      eventPath,
      summaryFile: summaryPath,
      fetchImpl: mockFetch,
    });

    expect(outcome).toEqual({
      skipped: false,
      pullRequestNumber: 123,
      result: {
        action: 'created',
        commentId: 701,
        url: 'https://github.com/Huldoser/demo/pull/123#c701',
      },
    });
    expect(blobAuthHeader).toBeNull();
    expect(postedPrUrl).toContain('/issues/123/comments');
    expect(readFileSync(summaryPath, 'utf8')).toContain('From fork PR #123');
  });

  it('strips repeated trailing slashes from custom apiUrl in REST requests', async () => {
    const requestedUrls: string[] = [];
    const artifactZip = buildZip([{ name: 'report.json', content: '{"ok":true}', method: 0 }]);
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      const method = init?.method ?? 'GET';
      if (url === 'https://ghe.example.test/api/v3/repos/Huldoser/demo/actions/runs/11/artifacts?per_page=100&page=1') {
        return new Response(JSON.stringify({ artifacts: [{ id: 22, name: 'report', expired: false }] }), {
          status: 200,
        });
      }
      if (url === 'https://ghe.example.test/api/v3/repos/Huldoser/demo/actions/artifacts/22/zip') {
        return new Response(new Uint8Array(artifactZip), { status: 200 });
      }
      if (url === 'https://ghe.example.test/api/v3/repos/Huldoser/demo/issues/5/comments?per_page=100&page=1') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url === 'https://ghe.example.test/api/v3/repos/Huldoser/demo/issues/5/comments' && method === 'POST') {
        return new Response(JSON.stringify({ id: 33, html_url: 'https://ghe.example.test/c/33' }), { status: 201 });
      }
      return new Response('unexpected request: ' + url, { status: 500 });
    };

    const files = await downloadArtifactFiles({
      repository: 'Huldoser/demo',
      runId: 11,
      artifactName: 'report',
      token: 'tok',
      apiUrl: 'https://ghe.example.test/api/v3///',
      fetchImpl: mockFetch,
    });
    expect(files.get('report.json')?.toString('utf8')).toBe('{"ok":true}');

    const created = await upsertStickyComment({
      repository: 'Huldoser/demo',
      pullRequestNumber: 5,
      body: `${STICKY_MARKER}\nhi`,
      marker: STICKY_MARKER,
      token: 'tok',
      apiUrl: 'https://ghe.example.test/api/v3///',
      fetchImpl: mockFetch,
    });
    expect(created.commentId).toBe(33);
    expect(requestedUrls).toEqual([
      'https://ghe.example.test/api/v3/repos/Huldoser/demo/actions/runs/11/artifacts?per_page=100&page=1',
      'https://ghe.example.test/api/v3/repos/Huldoser/demo/actions/artifacts/22/zip',
      'https://ghe.example.test/api/v3/repos/Huldoser/demo/issues/5/comments?per_page=100&page=1',
      'https://ghe.example.test/api/v3/repos/Huldoser/demo/issues/5/comments',
    ]);
  });
});

describe('action.yml and committed dist/ verification', () => {
  it('validates action.yml inputs, outputs, safety flags, and no direct input shell interpolation', () => {
    const actionYml = readFileSync(join(REPO_ROOT, 'action.yml'), 'utf8');
    expect(actionYml).toContain('name: Code changes by code-inventory');
    const descriptionMatch = actionYml.match(/^description:\s*(.+)$/m);
    expect(descriptionMatch).not.toBeNull();
    const description = descriptionMatch![1]!.trim().replace(/^(['"])(.*)\1$/, '$2');
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThan(125);
    expect(actionYml).toContain('author: Andrey Rychkov');
    expect(actionYml).toContain('icon: layers');
    expect(actionYml).toContain('color: blue');
    expect(actionYml).toContain('using: composite');
    expect(actionYml).toContain('npm ci --prefix "$ACTION_PATH" --omit=dev --ignore-scripts --no-audit --no-fund');
    expect(actionYml).not.toContain('npm install');
    expect(actionYml).not.toMatch(/^\s*code-inventory-version:/m);

    const expectedInputs = [
      'mode',
      'directory',
      'base-ref',
      'head-ref',
      'config',
      'no-config',
      'skip-typecheck',
      'check-boundaries',
      'check-cycles',
      'check-deps',
      'boundaries-baseline',
      'cycles-baseline',
      'deps-baseline',
      'sarif',
      'fail-on',
      'github-token',
      'artifact-name',
      'timeout-minutes',
    ];
    for (const input of expectedInputs) {
      expect(actionYml).toMatch(new RegExp(`^  ${input}:`, 'm'));
    }

    const expectedOutputs = [
      'completeness',
      'changed-symbols',
      'candidate-tests',
      'boundary-violations',
      'cycles',
      'unlisted-deps',
      'dev-in-production',
      'report-dir',
      'sarif-file',
    ];
    for (const output of expectedOutputs) {
      expect(actionYml).toMatch(new RegExp(`^  ${output}:`, 'm'));
      expect(actionYml).toContain(`steps.run.outputs.${output}`);
    }

    // Ensure no `${{ inputs.* }}` is interpolated inside run: blocks (all inputs go via env:).
    const runBlocks = actionYml.match(/run:\s*(?:\|\n(?:[ \t]+.*\n)+|[^\n]+)/g) ?? [];
    expect(runBlocks.length).toBeGreaterThanOrEqual(3);
    for (const block of runBlocks) {
      expect(block).not.toContain('${{ inputs.');
    }
  });

  it('keeps committed dist/ identical to a fresh build of src/', () => {
    const distDir = join(REPO_ROOT, 'dist');
    expect(existsSync(join(distDir, 'bin.js'))).toBe(true);

    const freshOutDir = makeScratchDir('dist-check');
    const tscBin = realpathSync(join(REPO_ROOT, 'node_modules', '.bin', 'tsc'));
    execFileSync(process.execPath, [tscBin, '-p', join(REPO_ROOT, 'tsconfig.build.json'), '--outDir', freshOutDir], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const distFiles = readdirSync(distDir).sort();
    const freshFiles = readdirSync(freshOutDir).sort();
    expect(distFiles).toEqual(freshFiles);
    for (const file of freshFiles) {
      expect(readFileSync(join(distDir, file), 'utf8')).toBe(readFileSync(join(freshOutDir, file), 'utf8'));
    }
  });
});
