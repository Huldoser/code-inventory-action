import { join } from 'node:path';
import {
  STICKY_MARKER,
  ensureStickyMarker,
  parseFailOn,
  runComment,
  truncateComment,
  type ActionReport,
  type FailGate,
} from './comment.ts';
import { upsertStickyComment } from './github.ts';
import { runScan } from './scan.ts';

export type ActionMode = 'scan' | 'comment' | 'scan-and-comment';

export interface ActionInputs {
  mode: ActionMode;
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
  codeInventoryVersion: string;
  githubToken: string;
  artifactName: string;
  timeoutMinutes: number;
}

export interface RunActionResult {
  mode: ActionMode;
  report?: ActionReport;
  commented?: boolean;
  failed: boolean;
  failureMessage?: string;
}

const VALID_MODES = new Set<string>(['scan', 'comment', 'scan-and-comment']);

/** Parse a GitHub Action string boolean input ("true" or "false"). */
export function parseBooleanInput(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean input "${name}": expected "true" or "false", got "${raw}".`);
}

/** Parse and validate the action mode input. */
export function parseMode(raw: string | undefined): ActionMode {
  const mode = (raw ?? '').trim().toLowerCase() || 'scan';
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${raw}". Expected "scan", "comment", or "scan-and-comment".`);
  }
  return mode as ActionMode;
}

/** Parse and validate the timeout-minutes input. */
export function parseTimeoutMinutes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 10;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 360) {
    throw new Error(`Invalid timeout-minutes "${raw}": expected a positive number up to 360.`);
  }
  return parsed;
}

/** Parse all GitHub Action INPUT_* environment variables into typed ActionInputs. */
export function parseInputs(env: Readonly<Record<string, string | undefined>>): ActionInputs {
  const noConfig = parseBooleanInput(env.INPUT_NO_CONFIG, false, 'no-config');
  const config = (env.INPUT_CONFIG ?? '').trim();
  if (noConfig && config) {
    throw new Error('Inputs "config" and "no-config: true" cannot be combined.');
  }
  return {
    mode: parseMode(env.INPUT_MODE),
    directory: (env.INPUT_DIRECTORY ?? '').trim() || '.',
    baseRef: (env.INPUT_BASE_REF ?? '').trim(),
    headRef: (env.INPUT_HEAD_REF ?? '').trim(),
    config,
    noConfig,
    skipTypecheck: parseBooleanInput(env.INPUT_SKIP_TYPECHECK, false, 'skip-typecheck'),
    checkBoundaries: parseBooleanInput(env.INPUT_CHECK_BOUNDARIES, false, 'check-boundaries'),
    checkCycles: parseBooleanInput(env.INPUT_CHECK_CYCLES, false, 'check-cycles'),
    checkDeps: parseBooleanInput(env.INPUT_CHECK_DEPS, false, 'check-deps'),
    boundariesBaseline: (env.INPUT_BOUNDARIES_BASELINE ?? '').trim(),
    cyclesBaseline: (env.INPUT_CYCLES_BASELINE ?? '').trim(),
    depsBaseline: (env.INPUT_DEPS_BASELINE ?? '').trim(),
    sarif: parseBooleanInput(env.INPUT_SARIF, true, 'sarif'),
    failOn: parseFailOn(env.INPUT_FAIL_ON),
    codeInventoryVersion: (env.INPUT_CODE_INVENTORY_VERSION ?? '').trim() || '0.10.0',
    githubToken: (env.INPUT_GITHUB_TOKEN ?? '').trim(),
    artifactName: (env.INPUT_ARTIFACT_NAME ?? '').trim() || 'code-inventory-report',
    timeoutMinutes: parseTimeoutMinutes(env.INPUT_TIMEOUT_MINUTES),
  };
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const num = Number(raw.trim());
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function resolveReportDir(env: Readonly<Record<string, string | undefined>>): string {
  if (env.REPORT_DIR?.trim()) return env.REPORT_DIR.trim();
  if (env.RUNNER_TEMP?.trim()) return join(env.RUNNER_TEMP.trim(), 'code-inventory-report');
  return join(process.cwd(), '.code-inventory-report');
}

/** Run the requested action mode (`scan`, `comment`, or `scan-and-comment`). */
export async function runAction(
  env: Readonly<Record<string, string | undefined>>,
  options: { fetchImpl?: typeof globalThis.fetch } = {},
): Promise<RunActionResult> {
  const inputs = parseInputs(env);

  if (inputs.mode === 'comment') {
    const runId = parseOptionalPositiveInt(env.WORKFLOW_RUN_ID);
    const prNumber = parseOptionalPositiveInt(env.PR_NUMBER);
    const outcome = await runComment({
      artifactName: inputs.artifactName,
      githubToken: inputs.githubToken,
      ...(env.REPORT_DIR?.trim() ? { reportDir: env.REPORT_DIR.trim() } : {}),
      ...(env.GITHUB_REPOSITORY?.trim() ? { repository: env.GITHUB_REPOSITORY.trim() } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(prNumber !== undefined ? { pullRequestNumber: prNumber } : {}),
      ...(env.GITHUB_EVENT_PATH?.trim() ? { eventPath: env.GITHUB_EVENT_PATH.trim() } : {}),
      ...(env.GITHUB_STEP_SUMMARY?.trim() ? { summaryFile: env.GITHUB_STEP_SUMMARY.trim() } : {}),
      ...(env.GITHUB_API_URL?.trim() ? { apiUrl: env.GITHUB_API_URL.trim() } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (outcome.skipped) {
      process.stderr.write(`code-inventory-action: ${outcome.reason}\n`);
    }
    return { mode: inputs.mode, commented: !outcome.skipped, failed: false };
  }

  const report = runScan(inputs, {
    codeInventoryBin: (env.CODE_INVENTORY_BIN ?? '').trim(),
    reportDir: resolveReportDir(env),
    ...(env.GITHUB_EVENT_PATH?.trim() ? { eventPath: env.GITHUB_EVENT_PATH.trim() } : {}),
    ...(env.GITHUB_BASE_REF?.trim() ? { githubBaseRef: env.GITHUB_BASE_REF.trim() } : {}),
    ...(env.GITHUB_OUTPUT?.trim() ? { githubOutput: env.GITHUB_OUTPUT.trim() } : {}),
    ...(env.GITHUB_STEP_SUMMARY?.trim() ? { githubStepSummary: env.GITHUB_STEP_SUMMARY.trim() } : {}),
  });

  let commented = false;
  if (inputs.mode === 'scan-and-comment') {
    const prNumber = report.pullRequestNumber ?? parseOptionalPositiveInt(env.PR_NUMBER);
    const repository = env.GITHUB_REPOSITORY?.trim();
    if (prNumber && inputs.githubToken && repository) {
      await upsertStickyComment({
        repository,
        pullRequestNumber: prNumber,
        body: truncateComment(ensureStickyMarker(report.commentMarkdown)),
        marker: STICKY_MARKER,
        token: inputs.githubToken,
        ...(env.GITHUB_API_URL?.trim() ? { apiUrl: env.GITHUB_API_URL.trim() } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      });
      commented = true;
    } else {
      process.stderr.write(
        'code-inventory-action: skipping PR comment in scan-and-comment mode (missing PR number, GITHUB_REPOSITORY, or github-token).\n',
      );
    }
  }

  if (report.failOn.failed) {
    const failureMessage = `code-inventory fail-on gate triggered (${report.failOn.triggered.join(', ')}): ${report.failOn.reasons.join('; ')}.`;
    return {
      mode: inputs.mode,
      report,
      commented,
      failed: true,
      failureMessage,
    };
  }

  return {
    mode: inputs.mode,
    report,
    commented,
    failed: false,
  };
}

export {
  MAX_COMMENT_LENGTH,
  STICKY_MARKER,
  VALID_FAIL_GATES,
  ensureStickyMarker,
  escapeMarkdown,
  evaluateFailOn,
  parseFailOn,
  renderCommentMarkdown,
  runComment,
  truncateComment,
} from './comment.ts';
export type {
  ActionReport,
  BoundaryViolationDetail,
  ChangedSymbolDetail,
  CommentModeOptions,
  CommentModeResult,
  CycleDetail,
  DependencyIssueDetail,
  DiagnosticDetail,
  FailEvaluation,
  FailGate,
  RenderCommentInput,
  ReportSummary,
} from './comment.ts';
export {
  downloadArtifactFiles,
  extractZipEntries,
  parseRepository,
  readGitHubEvent,
  upsertStickyComment,
  writeGitHubOutputs,
  writeGitHubSummary,
} from './github.ts';
export type {
  DownloadArtifactOptions,
  GitHubEventContext,
  UpsertCommentOptions,
  UpsertCommentResult,
  ZipExtractOptions,
} from './github.ts';
export { mergeSarifLogs } from './sarif.ts';
export type { SarifLocation, SarifLog, SarifResult, SarifRule, SarifRun } from './sarif.ts';
export { runScan } from './scan.ts';
export type { ScanEnvironment, ScanInputs } from './scan.ts';
