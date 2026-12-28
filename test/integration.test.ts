import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STICKY_MARKER, type ActionReport, type SarifLog } from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DIST_BIN = join(REPO_ROOT, 'dist', 'bin.js');
const require = createRequire(import.meta.url);
const CODE_INVENTORY_CLI = join(dirname(require.resolve('code-inventory')), 'cli.js');
const SCRATCH_ROOT = join(REPO_ROOT, 'test', '.scratch');
const tempDirs: string[] = [];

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

function parseGitHubOutput(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  const content = readFileSync(filePath, 'utf8');
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const eq = line.indexOf('=');
    if (eq > 0) {
      result[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return result;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('end-to-end scan mode via dist/bin.js', () => {
  it('scans a real git repo with PR changes, boundary violations, cycles, unlisted deps, dev-in-production, SARIF, outputs, and fail-on', () => {
    expect(existsSync(DIST_BIN)).toBe(true);
    expect(existsSync(CODE_INVENTORY_CLI)).toBe(true);

    const workspace = makeScratchDir('e2e-repo');
    const projectDir = join(workspace, 'repo');
    mkdirSync(join(projectDir, 'src', 'db'), { recursive: true });
    mkdirSync(join(projectDir, 'src', 'ui'), { recursive: true });
    mkdirSync(join(projectDir, 'src', 'cycle'), { recursive: true });
    mkdirSync(join(projectDir, 'test'), { recursive: true });

    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify(
        {
          name: 'fixture-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {},
          devDependencies: {
            'dev-only-tool': '1.0.0',
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            allowImportingTsExtensions: true,
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*.ts', 'test/**/*.ts'],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'code-inventory.json'),
      JSON.stringify(
        {
          exclude: ['dist/**'],
          scopes: {
            test: ['test/**/*.ts'],
          },
          boundaries: {
            rules: [
              {
                name: 'no-ui-to-db',
                from: ['src/ui/**'],
                disallow: ['src/db/**'],
                message: 'UI modules must not import DB modules directly.',
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    writeFileSync(
      join(projectDir, 'src', 'math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'test', 'math.test.ts'),
      "import { add } from '../src/math.ts';\nexport function runTest(): number {\n  return add(1, 2);\n}\n",
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'db', 'store.ts'),
      'export function readStore(): string {\n  return "ok";\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'ui', 'view.ts'),
      'export function renderView(): string {\n  return "view";\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'cycle', 'a.ts'),
      'export function alpha(): number {\n  return 1;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'cycle', 'b.ts'),
      'export function beta(): number {\n  return 2;\n}\n',
      'utf8',
    );

    git(projectDir, 'init', '-b', 'main');
    git(projectDir, 'add', '.');
    git(projectDir, 'commit', '-m', 'Initial commit');
    const baseSha = git(projectDir, 'rev-parse', 'HEAD');

    // Simulate PR changes: modify add(), violate boundary, create cycle, import unlisted & dev dep in production.
    writeFileSync(
      join(projectDir, 'src', 'math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'ui', 'view.ts'),
      "import 'unlisted-pkg';\nimport 'dev-only-tool';\nimport { readStore } from '../db/store.ts';\nexport function renderView(): string {\n  return readStore();\n}\n",
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'cycle', 'a.ts'),
      "import { beta } from './b.ts';\nexport function alpha(): number {\n  return beta();\n}\n",
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'cycle', 'b.ts'),
      "import { alpha } from './a.ts';\nexport function beta(): number {\n  return alpha();\n}\n",
      'utf8',
    );

    git(projectDir, 'add', '.');
    git(projectDir, 'commit', '-m', 'PR changes');
    const headSha = git(projectDir, 'rev-parse', 'HEAD');

    const eventPath = join(workspace, 'pr-event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 42,
          base: { sha: baseSha, ref: 'main' },
          head: { sha: headSha },
        },
      }),
      'utf8',
    );

    // 1. Informational run (default fail-on: '')
    const reportDir = join(workspace, 'report-info');
    const outputFile = join(workspace, 'github-output.txt');
    const summaryFile = join(workspace, 'github-summary.md');

    const infoRun = spawnSync(process.execPath, [DIST_BIN], {
      cwd: projectDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODE_INVENTORY_BIN: '',
        REPORT_DIR: reportDir,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'scan',
        INPUT_DIRECTORY: '.',
        INPUT_SKIP_TYPECHECK: 'true',
        INPUT_CHECK_BOUNDARIES: 'true',
        INPUT_CHECK_CYCLES: 'true',
        INPUT_CHECK_DEPS: 'true',
        INPUT_SARIF: 'true',
        INPUT_FAIL_ON: '',
      },
    });

    expect(infoRun.status, infoRun.stderr).toBe(0);
    expect(existsSync(join(reportDir, '.scratch'))).toBe(false);

    const report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as ActionReport;
    expect(report.schemaVersion).toBe(1);
    expect(report.pullRequestNumber).toBe(42);
    expect(report.summary.completeness).toBe('partial');
    expect(report.summary.diagnostics).toBeGreaterThanOrEqual(1);
    expect(report.summary.changedSymbols).toBeGreaterThanOrEqual(1);
    expect(report.summary.candidateTests).toBe(1);
    expect(report.summary.boundaryViolations).toBe(1);
    expect(report.summary.cycles).toBe(1);
    expect(report.summary.unlistedDeps).toBe(1);
    expect(report.summary.devInProduction).toBe(1);
    expect(report.failOn.failed).toBe(false);

    const commentMd = readFileSync(join(reportDir, 'comment.md'), 'utf8');
    expect(commentMd.startsWith(STICKY_MARKER)).toBe(true);
    expect(commentMd).toContain('add');
    expect(commentMd).toContain('test/math.test.ts');
    expect(commentMd).toContain('no-ui-to-db');
    expect(commentMd).toContain('src/cycle/a.ts');
    expect(commentMd).toContain('unlisted-pkg');
    expect(commentMd).toContain('dev-only-tool');

    const sarifPath = join(reportDir, 'code-inventory.sarif');
    expect(existsSync(sarifPath)).toBe(true);
    const sarif = JSON.parse(readFileSync(sarifPath, 'utf8')) as SarifLog;
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    const ruleIds = sarif.runs[0]!.tool.driver.rules.map((r) => r.id);
    expect(ruleIds).toContain('no-ui-to-db');
    expect(ruleIds).toContain('module-cycle');
    expect(ruleIds).toContain('unlisted-dependency');
    expect(ruleIds).toContain('dev-dependency-in-production');

    const outputs = parseGitHubOutput(outputFile);
    expect(outputs.completeness).toBe('partial');
    expect(Number(outputs['blocking-diagnostics'])).toBeGreaterThanOrEqual(1);
    expect(Number(outputs['changed-symbols'])).toBeGreaterThanOrEqual(1);
    expect(outputs['candidate-tests']).toBe('1');
    expect(outputs['boundary-violations']).toBe('1');
    expect(outputs.cycles).toBe('1');
    expect(outputs['unlisted-deps']).toBe('1');
    expect(outputs['dev-in-production']).toBe('1');
    expect(outputs['report-dir']).toBe(reportDir);
    expect(outputs['sarif-file']).toBe(sarifPath);

    expect(readFileSync(summaryFile, 'utf8')).toContain(STICKY_MARKER);

    // 2. Opted-in fail-on run must exit non-zero and report triggered gates
    const failReportDir = join(workspace, 'report-fail');
    const failRun = spawnSync(process.execPath, [DIST_BIN], {
      cwd: projectDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODE_INVENTORY_BIN: CODE_INVENTORY_CLI,
        REPORT_DIR: failReportDir,
        GITHUB_EVENT_PATH: eventPath,
        INPUT_MODE: 'scan',
        INPUT_DIRECTORY: '.',
        INPUT_SKIP_TYPECHECK: 'true',
        INPUT_CHECK_BOUNDARIES: 'true',
        INPUT_CHECK_CYCLES: 'true',
        INPUT_CHECK_DEPS: 'true',
        INPUT_SARIF: 'false',
        INPUT_FAIL_ON: 'partial,blocking-diagnostics,boundaries,cycles,unlisted-deps,dev-in-production',
      },
    });

    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain(
      'partial, blocking-diagnostics, boundaries, cycles, unlisted-deps, dev-in-production',
    );
    expect(existsSync(join(failReportDir, 'code-inventory.sarif'))).toBe(false);
    const failReport = JSON.parse(readFileSync(join(failReportDir, 'report.json'), 'utf8')) as ActionReport;
    expect(failReport.failOn.failed).toBe(true);
    expect(failReport.failOn.triggered).toEqual([
      'partial',
      'blocking-diagnostics',
      'boundaries',
      'cycles',
      'unlisted-deps',
      'dev-in-production',
    ]);
    expect(failReport.sarifFile).toBe('');
  });

  it('produces complete analysis and default inventory SARIF on a clean repo with fail-on: any passing', () => {
    const workspace = makeScratchDir('e2e-clean');
    const projectDir = join(workspace, 'repo');
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    mkdirSync(join(projectDir, 'test'), { recursive: true });

    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ name: 'clean-app', version: '1.0.0', type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            allowImportingTsExtensions: true,
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*.ts', 'test/**/*.ts'],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'src', 'greet.ts'),
      'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(projectDir, 'test', 'greet.test.ts'),
      "import { greet } from '../src/greet.ts';\nexport const result = greet('world');\n",
      'utf8',
    );

    git(projectDir, 'init', '-b', 'main');
    git(projectDir, 'add', '.');
    git(projectDir, 'commit', '-m', 'Initial clean commit');
    const baseSha = git(projectDir, 'rev-parse', 'HEAD');

    writeFileSync(
      join(projectDir, 'src', 'greet.ts'),
      'export function greet(name: string): string {\n  return `Hi, ${name}!`;\n}\n',
      'utf8',
    );
    git(projectDir, 'add', '.');
    git(projectDir, 'commit', '-m', 'Update greeting');

    const reportDir = join(workspace, 'report-clean');
    const run = spawnSync(process.execPath, [DIST_BIN], {
      cwd: projectDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CODE_INVENTORY_BIN: '',
        REPORT_DIR: reportDir,
        INPUT_MODE: 'scan',
        INPUT_DIRECTORY: '.',
        INPUT_BASE_REF: baseSha,
        INPUT_SARIF: 'true',
        INPUT_FAIL_ON: 'any',
      },
    });

    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as ActionReport;
    expect(report.summary.completeness).toBe('complete');
    expect(report.summary.changedSymbols).toBe(1);
    expect(report.summary.candidateTests).toBe(1);
    expect(report.failOn.failed).toBe(false);
    expect(existsSync(join(reportDir, 'code-inventory.sarif'))).toBe(true);
    const sarif = JSON.parse(readFileSync(join(reportDir, 'code-inventory.sarif'), 'utf8')) as SarifLog;
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
  });
});
