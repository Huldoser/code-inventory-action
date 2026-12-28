import { type UpsertCommentResult } from './github.ts';
export declare const STICKY_MARKER = "<!-- code-inventory-action -->";
export declare const MAX_COMMENT_LENGTH = 65536;
export declare const VALID_FAIL_GATES: readonly ["partial", "blocking-diagnostics", "boundaries", "cycles", "unlisted-deps", "dev-in-production", "any"];
export type FailGate = (typeof VALID_FAIL_GATES)[number];
/**
 * Tell whether a diagnostic code means the scan itself is broken (parse errors, unresolved modules, missing files or
 * type packages), matching `code-inventory --strict`.
 */
export declare function isBlockingDiagnostic(code: string): boolean;
export interface ReportSummary {
    completeness: 'complete' | 'partial';
    diagnostics: number;
    blockingDiagnostics?: number;
    changedSymbols: number;
    candidateTests: number;
    boundaryViolations: number;
    cycles: number;
    unlistedDeps: number;
    devInProduction: number;
}
export interface FailEvaluation {
    gates: FailGate[];
    failed: boolean;
    triggered: FailGate[];
    reasons: string[];
}
export interface ActionReport {
    schemaVersion: 1;
    kind: 'code-inventory-action-report';
    pullRequestNumber: number | null;
    baseRef: string | null;
    headRef: string | null;
    changeRange: string | null;
    directory: string;
    snapshotId: string;
    summary: ReportSummary;
    failOn: FailEvaluation;
    sarifFile: string;
    commentMarkdown: string;
}
export interface ChangedSymbolDetail {
    name: string;
    kind: string;
    file: string;
    line: number;
    exportedAs: string[];
    referenceCount: number;
    candidateTests: string[];
}
export interface BoundaryViolationDetail {
    rule: string;
    file: string;
    line: number;
    column: number;
    message: string;
}
export interface CycleDetail {
    path: string[];
}
export interface DependencyIssueDetail {
    manifest: string;
    name: string;
    kind: 'unlisted' | 'dev-in-production';
    sites: string[];
}
export interface DiagnosticDetail {
    code: string;
    file?: string;
    line?: number;
    message: string;
}
export interface RenderCommentInput {
    directory: string;
    snapshotId: string;
    changeRange: string | null;
    summary: ReportSummary;
    failOn: FailEvaluation;
    checks: {
        changeImpact: boolean;
        boundaries: boolean;
        cycles: boolean;
        deps: boolean;
    };
    baselines?: {
        boundariesSuppressed?: number;
        cyclesSuppressed?: number;
        depsSuppressed?: number;
    };
    changedSymbols: ChangedSymbolDetail[];
    diffNotes: string[];
    boundaryViolations: BoundaryViolationDetail[];
    cycles: CycleDetail[];
    dependencyIssues: DependencyIssueDetail[];
    diagnostics: DiagnosticDetail[];
}
export interface CommentModeOptions {
    artifactName: string;
    githubToken: string;
    reportDir?: string;
    repository?: string;
    runId?: number;
    pullRequestNumber?: number;
    eventPath?: string;
    summaryFile?: string;
    apiUrl?: string;
    fetchImpl?: typeof globalThis.fetch;
}
export type CommentModeResult = {
    skipped: true;
    reason: string;
} | {
    skipped: false;
    pullRequestNumber: number;
    result: UpsertCommentResult;
};
/** Parse a comma-separated fail-on input string into validated unique gates. */
export declare function parseFailOn(raw: string | undefined): FailGate[];
/** Evaluate configured fail-on gates against scan summary counts. */
export declare function evaluateFailOn(gates: readonly FailGate[], summary: ReportSummary): FailEvaluation;
/** Escape untrusted source strings for safe rendering inside GitHub Flavored Markdown. */
export declare function escapeMarkdown(text: string): string;
/** Ensure the comment body starts with the sticky HTML marker. */
export declare function ensureStickyMarker(body: string): string;
/** Enforce GitHub's 65,536-character comment size limit with a clean truncation notice. */
export declare function truncateComment(body: string, maxLength?: number): string;
/** Render a unified sticky pull request comment in GitHub Flavored Markdown. */
export declare function renderCommentMarkdown(input: RenderCommentInput): string;
/**
 * Execute `comment` mode: load report.json / comment.md from REPORT_DIR or download the
 * scan artifact from the triggering workflow_run, then create or update the sticky PR comment.
 */
export declare function runComment(options: CommentModeOptions): Promise<CommentModeResult>;
