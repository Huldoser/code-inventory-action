import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import {
  evaluateFailOn,
  isBlockingDiagnostic,
  renderCommentMarkdown,
  type ActionReport,
  type BoundaryViolationDetail,
  type ChangedSymbolDetail,
  type CycleDetail,
  type DependencyIssueDetail,
  type DiagnosticDetail,
  type FailGate,
  type ReportSummary,
} from './comment.ts';
import { readGitHubEvent, writeGitHubOutputs, writeGitHubSummary, type GitHubEventContext } from './github.ts';
import { mergeSarifLogs, type SarifLog } from './sarif.ts';

export interface ScanInputs {
  directory: string;
  baseRef: string;
  headRef: string;
  config: string;
  noConfig: boolean;
  skipTypecheck: boolean;
  checkBoundaries: boolean;
  checkCycles: boolean;
  checkDeps: boolean;
  boundariesBaseline: string;
  cyclesBaseline: string;
  depsBaseline: string;
  sarif: boolean;
  failOn: FailGate[];
  timeoutMinutes: number;
}

export interface ScanEnvironment {
  codeInventoryBin?: string;
  reportDir: string;
  eventPath?: string;
  githubBaseRef?: string;
  githubOutput?: string;
  githubStepSummary?: string;
}

const require = createRequire(import.meta.url);

/** Resolve the code-inventory CLI path from an explicit override or the locked dependency. */
export function resolveCodeInventoryBin(override?: string): string {
  const explicit = override?.trim();
  if (explicit) return explicit;
  try {
    const entryPath = require.resolve('code-inventory');
    const cliPath = join(dirname(entryPath), 'cli.js');
    if (existsSync(cliPath)) return cliPath;
  } catch {
    // Fall through to descriptive error below.
  }
  throw new Error(
    'Unable to locate the code-inventory CLI. Run `npm ci --omit=dev --ignore-scripts` in the action directory or set CODE_INVENTORY_BIN.',
  );
}

interface CliLocation {
  file: string;
  line: number;
  column: number;
}

interface CliDiagnostic {
  code: string;
  message: string;
  location?: CliLocation;
}

interface InventoryJson {
  snapshotId: string;
  completeness: 'complete' | 'partial';
  analyzer?: { name?: string; version?: string };
  diagnostics: CliDiagnostic[];
}

interface ChangeImpactJson {
  base: string;
  changes: {
    symbol: {
      name: string;
      kind: string;
      location: CliLocation;
      exportedAs: string[];
    };
    references: unknown[];
    tests: { file: string }[];
  }[];
  notes: (
    | { kind: 'removed-lines' | 'outside-declaration'; file: string; first: number; last: number }
    | { kind: 'deleted-file' | 'no-hunks'; file: string }
    | { kind: 'renamed-file'; from: string; file: string }
    | { kind: 'outside-scan'; file: string; reason: string }
  )[];
}

interface BoundaryReportJson {
  violations: {
    rule: string;
    location: CliLocation;
    message: string;
  }[];
  baseline?: { suppressed: number };
}

interface ModuleCyclesReportJson {
  cycles: { path: string[] }[];
  baseline?: { suppressed: number };
}

interface DependencyAuditReportJson {
  packages: {
    manifest: string;
    unlisted: { name: string; sites: { location: CliLocation }[] }[];
    devInProduction: { name: string; sites: { location: CliLocation }[] }[];
  }[];
  baseline?: { suppressed: number };
}

function formatDiffNote(note: ChangeImpactJson['notes'][number]): string {
  switch (note.kind) {
    case 'deleted-file':
      return `Deleted file: ${note.file}`;
    case 'no-hunks':
      return `No text hunks: ${note.file}`;
    case 'renamed-file':
      return `Renamed file: ${note.from} → ${note.file}`;
    case 'outside-scan':
      return `Outside scan: ${note.file} (${note.reason})`;
    case 'removed-lines':
    case 'outside-declaration': {
      const range = note.first === note.last ? String(note.first) : `${note.first}-${note.last}`;
      return `${note.kind === 'removed-lines' ? 'Removed base lines: ' : 'Outside a declaration: '}${note.file}:${range}`;
    }
  }
}

function gitRefExists(directory: string, ref: string): boolean {
  if (!ref || ref.startsWith('-')) return false;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{tree}`], {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

function resolveChangeRange(
  directory: string,
  baseRefInput: string,
  headRefInput: string,
  event: GitHubEventContext,
  githubBaseRef: string | undefined,
): { baseRef: string | null; headRef: string | null; range: string | null } {
  const explicitBase = baseRefInput.trim();
  const explicitHead = headRefInput.trim();

  if (explicitBase.startsWith('-')) {
    throw new Error(`Invalid base-ref "${explicitBase}": Git revisions must not start with "-".`);
  }
  if (explicitHead.startsWith('-')) {
    throw new Error(`Invalid head-ref "${explicitHead}": Git revisions must not start with "-".`);
  }

  if (explicitBase) {
    if (explicitBase.includes('..') && !explicitHead) {
      return { baseRef: explicitBase, headRef: null, range: explicitBase };
    }
    const range = explicitHead ? `${explicitBase}...${explicitHead}` : explicitBase;
    return { baseRef: explicitBase, headRef: explicitHead || null, range };
  }

  // Auto-resolve base revision from PR payload or GITHUB_BASE_REF.
  const baseCandidates: string[] = [];
  if (event.baseSha) baseCandidates.push(event.baseSha);
  if (githubBaseRef?.trim()) {
    baseCandidates.push(`origin/${githubBaseRef.trim()}`, githubBaseRef.trim());
  } else if (event.baseRef) {
    baseCandidates.push(`origin/${event.baseRef}`, event.baseRef);
  }

  const resolvedBase = baseCandidates.find((candidate) => gitRefExists(directory, candidate)) ?? null;
  if (!resolvedBase) {
    return { baseRef: null, headRef: explicitHead || null, range: null };
  }

  if (explicitHead) {
    return { baseRef: resolvedBase, headRef: explicitHead, range: `${resolvedBase}...${explicitHead}` };
  }
  if (event.headSha && gitRefExists(directory, event.headSha)) {
    return { baseRef: resolvedBase, headRef: event.headSha, range: `${resolvedBase}...${event.headSha}` };
  }
  return { baseRef: resolvedBase, headRef: null, range: resolvedBase };
}

function runCodeInventory(bin: string, args: string[], timeoutMs: number, allowStrictExit: boolean): string {
  const isJsScript = /\.[cm]?js$/i.test(bin);
  const command = isJsScript ? process.execPath : bin;
  const commandArgs = isJsScript ? [bin, ...args] : args;

  try {
    return execFileSync(command, commandArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: 128 * 1024 * 1024,
    });
  } catch (error) {
    const err = error as {
      status?: number | null;
      signal?: string | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    if (allowStrictExit && err.status === 2) {
      return typeof err.stdout === 'string' ? err.stdout : (err.stdout?.toString('utf8') ?? '');
    }
    const stderr = (typeof err.stderr === 'string' ? err.stderr : (err.stderr?.toString('utf8') ?? '')).trim();
    const detail = stderr || err.message || String(error);
    if (err.signal) {
      throw new Error(`code-inventory terminated with signal ${err.signal}: ${detail}`);
    }
    throw new Error(`code-inventory exited with status ${String(err.status ?? 'unknown')}: ${detail}`);
  }
}

/**
 * Extract only the `boundaries` section into a temporary config file so `--from inventory.json`
 * can run `--check-boundaries` even when the project's `code-inventory.json` also sets scan options
 * (`exclude`, `projects`, `scopes`, `skipTypecheck`) that `--from` forbids.
 */
function prepareBoundaryConfig(
  directory: string,
  configPathInput: string,
  noConfig: boolean,
  scratchDir: string,
): string {
  if (noConfig) {
    throw new Error('check-boundaries requires boundary rules in code-inventory.json, but no-config is set to true.');
  }
  const sourceConfigPath = configPathInput ? resolve(configPathInput) : resolve(directory, 'code-inventory.json');
  if (!existsSync(sourceConfigPath)) {
    throw new Error(
      `No boundary rules configured: ${sourceConfigPath} was not found. Add a "boundaries" section to code-inventory.json or pass config.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sourceConfigPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid JSON in config file ${sourceConfigPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('boundaries' in parsed)) {
    throw new Error(
      `No "boundaries" section found in ${sourceConfigPath}. Add boundary rules before enabling check-boundaries.`,
    );
  }
  const boundaryOnlyPath = join(scratchDir, 'boundaries-config.json');
  writeFileSync(
    boundaryOnlyPath,
    JSON.stringify({ boundaries: (parsed as { boundaries: unknown }).boundaries }, null, 2) + '\n',
    'utf8',
  );
  return boundaryOnlyPath;
}

/**
 * Execute `scan` mode: run `code-inventory` once to produce a scratch `inventory.json`,
 * execute fast `--from` queries, merge SARIF 2.1.0 output, render report.json and comment.md,
 * and write GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
 */
export function runScan(inputs: ScanInputs, env: ScanEnvironment): ActionReport {
  const codeInventoryBin = resolveCodeInventoryBin(env.codeInventoryBin);

  const directory = inputs.directory || '.';
  const resolvedDir = resolve(directory);
  const reportDir = resolve(env.reportDir);
  const scratchDir = join(reportDir, '.scratch');
  const timeoutMs = Math.round(inputs.timeoutMinutes * 60_000);
  const event = readGitHubEvent(env.eventPath);

  mkdirSync(reportDir, { recursive: true });
  rmSync(scratchDir, { recursive: true, force: true });
  mkdirSync(scratchDir, { recursive: true });

  try {
    const inventoryPath = join(scratchDir, 'inventory.json');
    const scanArgs = [directory, '--format', 'json', '--output', inventoryPath];
    if (inputs.noConfig) {
      scanArgs.push('--no-config');
    } else if (inputs.config) {
      scanArgs.push('--config', inputs.config);
    }
    if (inputs.skipTypecheck) {
      scanArgs.push('--skip-typecheck');
    }

    runCodeInventory(codeInventoryBin, scanArgs, timeoutMs, true);
    if (!existsSync(inventoryPath)) {
      throw new Error('code-inventory scan did not produce an inventory snapshot.');
    }
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as InventoryJson;
    const analyzerVersion = inventory.analyzer?.version ?? '0.0.0';

    const sarifLogs: SarifLog[] = [];

    // 1. Change impact query (fast --from inventory.json)
    const rangeInfo = resolveChangeRange(resolvedDir, inputs.baseRef, inputs.headRef, event, env.githubBaseRef);
    let changedSymbols: ChangedSymbolDetail[] = [];
    let diffNotes: string[] = [];
    let candidateTestsCount = 0;

    if (rangeInfo.range) {
      const changeOut = runCodeInventory(
        codeInventoryBin,
        [directory, '--from', inventoryPath, '--changed-since', rangeInfo.range, '--format', 'json'],
        timeoutMs,
        true,
      );
      const changeReport = JSON.parse(changeOut) as ChangeImpactJson;
      const uniqueTests = new Set<string>();
      changedSymbols = changeReport.changes.map((entry) => {
        const tests = entry.tests.map((t) => t.file);
        for (const testFile of tests) uniqueTests.add(testFile);
        return {
          name: entry.symbol.name,
          kind: entry.symbol.kind,
          file: entry.symbol.location.file,
          line: entry.symbol.location.line,
          exportedAs: entry.symbol.exportedAs,
          referenceCount: entry.references.length,
          candidateTests: tests,
        };
      });
      candidateTestsCount = uniqueTests.size;
      diffNotes = changeReport.notes.map(formatDiffNote);
    }

    // 2. Boundary checks (optional)
    let boundaryViolations: BoundaryViolationDetail[] = [];
    let boundariesSuppressed: number | undefined;
    if (inputs.checkBoundaries) {
      const boundaryConfigPath = prepareBoundaryConfig(resolvedDir, inputs.config, inputs.noConfig, scratchDir);
      const baseArgs = [
        directory,
        '--from',
        inventoryPath,
        '--config',
        boundaryConfigPath,
        '--check-boundaries',
        ...(inputs.boundariesBaseline ? ['--baseline', inputs.boundariesBaseline] : []),
      ];
      const jsonOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'json'], timeoutMs, true);
      const boundaryReport = JSON.parse(jsonOut) as BoundaryReportJson;
      boundaryViolations = boundaryReport.violations.map((v) => ({
        rule: v.rule,
        file: v.location.file,
        line: v.location.line,
        column: v.location.column,
        message: v.message,
      }));
      boundariesSuppressed = boundaryReport.baseline?.suppressed;
      if (inputs.sarif) {
        const sarifOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'sarif'], timeoutMs, true);
        sarifLogs.push(JSON.parse(sarifOut) as SarifLog);
      }
    }

    // 3. Module cycle checks (optional)
    let cycles: CycleDetail[] = [];
    let cyclesSuppressed: number | undefined;
    if (inputs.checkCycles) {
      const baseArgs = [
        directory,
        '--from',
        inventoryPath,
        '--cycles',
        ...(inputs.cyclesBaseline ? ['--baseline', inputs.cyclesBaseline] : []),
      ];
      const jsonOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'json'], timeoutMs, true);
      const cyclesReport = JSON.parse(jsonOut) as ModuleCyclesReportJson;
      cycles = cyclesReport.cycles.map((c) => ({ path: c.path }));
      cyclesSuppressed = cyclesReport.baseline?.suppressed;
      if (inputs.sarif) {
        const sarifOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'sarif'], timeoutMs, true);
        sarifLogs.push(JSON.parse(sarifOut) as SarifLog);
      }
    }

    // 4. Dependency audit (optional)
    const dependencyIssues: DependencyIssueDetail[] = [];
    let unlistedDepsCount = 0;
    let devInProductionCount = 0;
    let depsSuppressed: number | undefined;
    if (inputs.checkDeps) {
      const baseArgs = [
        directory,
        '--from',
        inventoryPath,
        '--deps',
        ...(inputs.depsBaseline ? ['--baseline', inputs.depsBaseline] : []),
      ];
      const jsonOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'json'], timeoutMs, true);
      const depsReport = JSON.parse(jsonOut) as DependencyAuditReportJson;
      depsSuppressed = depsReport.baseline?.suppressed;
      for (const pkg of depsReport.packages) {
        for (const item of pkg.unlisted) {
          unlistedDepsCount++;
          dependencyIssues.push({
            manifest: pkg.manifest,
            name: item.name,
            kind: 'unlisted',
            sites: item.sites.map((s) => `${s.location.file}:${s.location.line}`),
          });
        }
        for (const item of pkg.devInProduction) {
          devInProductionCount++;
          dependencyIssues.push({
            manifest: pkg.manifest,
            name: item.name,
            kind: 'dev-in-production',
            sites: item.sites.map((s) => `${s.location.file}:${s.location.line}`),
          });
        }
      }
      if (inputs.sarif) {
        const sarifOut = runCodeInventory(codeInventoryBin, [...baseArgs, '--format', 'sarif'], timeoutMs, true);
        sarifLogs.push(JSON.parse(sarifOut) as SarifLog);
      }
    }

    // 5. Default inventory SARIF when sarif is enabled and no gate checks ran
    if (inputs.sarif && !inputs.checkBoundaries && !inputs.checkCycles && !inputs.checkDeps) {
      const sarifOut = runCodeInventory(
        codeInventoryBin,
        [directory, '--from', inventoryPath, '--format', 'sarif'],
        timeoutMs,
        true,
      );
      sarifLogs.push(JSON.parse(sarifOut) as SarifLog);
    }

    let sarifFile = '';
    if (inputs.sarif) {
      const mergedSarif = mergeSarifLogs(sarifLogs, analyzerVersion);
      sarifFile = join(reportDir, 'code-inventory.sarif');
      writeFileSync(sarifFile, JSON.stringify(mergedSarif, null, 2) + '\n', 'utf8');
    }

    const blockingDiagnostics = inventory.diagnostics.filter((d) => isBlockingDiagnostic(d.code)).length;
    const summary: ReportSummary = {
      completeness: inventory.completeness,
      diagnostics: inventory.diagnostics.length,
      blockingDiagnostics,
      changedSymbols: changedSymbols.length,
      candidateTests: candidateTestsCount,
      boundaryViolations: boundaryViolations.length,
      cycles: cycles.length,
      unlistedDeps: unlistedDepsCount,
      devInProduction: devInProductionCount,
    };

    const failOn = evaluateFailOn(inputs.failOn, summary);

    const diagnostics: DiagnosticDetail[] = inventory.diagnostics.map((d) => ({
      code: d.code,
      message: d.message,
      ...(d.location ? { file: d.location.file, line: d.location.line } : {}),
    }));

    const commentMarkdown = renderCommentMarkdown({
      directory,
      snapshotId: inventory.snapshotId,
      changeRange: rangeInfo.range,
      summary,
      failOn,
      checks: {
        changeImpact: rangeInfo.range !== null,
        boundaries: inputs.checkBoundaries,
        cycles: inputs.checkCycles,
        deps: inputs.checkDeps,
      },
      baselines: {
        ...(boundariesSuppressed !== undefined ? { boundariesSuppressed } : {}),
        ...(cyclesSuppressed !== undefined ? { cyclesSuppressed } : {}),
        ...(depsSuppressed !== undefined ? { depsSuppressed } : {}),
      },
      changedSymbols,
      diffNotes,
      boundaryViolations,
      cycles,
      dependencyIssues,
      diagnostics,
    });

    const report: ActionReport = {
      schemaVersion: 1,
      kind: 'code-inventory-action-report',
      pullRequestNumber: event.pullRequestNumber,
      baseRef: rangeInfo.baseRef,
      headRef: rangeInfo.headRef,
      changeRange: rangeInfo.range,
      directory,
      snapshotId: inventory.snapshotId,
      summary,
      failOn,
      sarifFile,
      commentMarkdown,
    };

    writeFileSync(join(reportDir, 'comment.md'), commentMarkdown, 'utf8');
    writeFileSync(join(reportDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

    writeGitHubOutputs(env.githubOutput, {
      completeness: summary.completeness,
      'blocking-diagnostics': String(summary.blockingDiagnostics ?? 0),
      'changed-symbols': String(summary.changedSymbols),
      'candidate-tests': String(summary.candidateTests),
      'boundary-violations': String(summary.boundaryViolations),
      cycles: String(summary.cycles),
      'unlisted-deps': String(summary.unlistedDeps),
      'dev-in-production': String(summary.devInProduction),
      'report-dir': reportDir,
      'sarif-file': sarifFile,
    });

    writeGitHubSummary(env.githubStepSummary, commentMarkdown);

    return report;
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
