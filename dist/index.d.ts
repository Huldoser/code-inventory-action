import { type ActionReport, type FailGate } from './comment.ts';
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
/** Parse a GitHub Action string boolean input ("true" or "false"). */
export declare function parseBooleanInput(raw: string | undefined, defaultValue: boolean, name: string): boolean;
/** Parse and validate the action mode input. */
export declare function parseMode(raw: string | undefined): ActionMode;
/** Parse and validate the timeout-minutes input. */
export declare function parseTimeoutMinutes(raw: string | undefined): number;
/** Parse all GitHub Action INPUT_* environment variables into typed ActionInputs. */
export declare function parseInputs(env: Readonly<Record<string, string | undefined>>): ActionInputs;
/** Run the requested action mode (`scan`, `comment`, or `scan-and-comment`). */
export declare function runAction(env: Readonly<Record<string, string | undefined>>, options?: {
    fetchImpl?: typeof globalThis.fetch;
}): Promise<RunActionResult>;
export { MAX_COMMENT_LENGTH, STICKY_MARKER, VALID_FAIL_GATES, ensureStickyMarker, escapeMarkdown, evaluateFailOn, isBlockingDiagnostic, parseFailOn, renderCommentMarkdown, runComment, truncateComment, } from './comment.ts';
export type { ActionReport, BoundaryViolationDetail, ChangedSymbolDetail, CommentModeOptions, CommentModeResult, CycleDetail, DependencyIssueDetail, DiagnosticDetail, FailEvaluation, FailGate, RenderCommentInput, ReportSummary, } from './comment.ts';
export { downloadArtifactFiles, extractZipEntries, parseRepository, readGitHubEvent, upsertStickyComment, writeGitHubOutputs, writeGitHubSummary, } from './github.ts';
export type { DownloadArtifactOptions, GitHubEventContext, UpsertCommentOptions, UpsertCommentResult, ZipExtractOptions, } from './github.ts';
export { mergeSarifLogs } from './sarif.ts';
export type { SarifLocation, SarifLog, SarifResult, SarifRule, SarifRun } from './sarif.ts';
export { resolveCodeInventoryBin, runScan } from './scan.ts';
export type { ScanEnvironment, ScanInputs } from './scan.ts';
