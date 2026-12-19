export interface GitHubEventContext {
    pullRequestNumber: number | null;
    baseSha: string | null;
    baseRef: string | null;
    headSha: string | null;
    workflowRunId: number | null;
    workflowRunEvent: string | null;
}
export interface UpsertCommentOptions {
    repository: string;
    pullRequestNumber: number;
    body: string;
    marker: string;
    token: string;
    apiUrl?: string;
    fetchImpl?: typeof globalThis.fetch;
}
export interface UpsertCommentResult {
    action: 'created' | 'updated';
    commentId: number;
    url: string;
}
export interface DownloadArtifactOptions {
    repository: string;
    runId: number;
    artifactName: string;
    token: string;
    apiUrl?: string;
    fetchImpl?: typeof globalThis.fetch;
}
export interface ZipExtractOptions {
    maxTotalBytes?: number;
    maxEntries?: number;
}
/** Parse relevant pull_request and workflow_run metadata from GITHUB_EVENT_PATH. */
export declare function readGitHubEvent(eventPath: string | undefined): GitHubEventContext;
/** Write key/value outputs to GitHub Actions GITHUB_OUTPUT file safely. */
export declare function writeGitHubOutputs(outputFile: string | undefined, outputs: Record<string, string>): void;
/** Append Markdown content to GitHub Actions GITHUB_STEP_SUMMARY. */
export declare function writeGitHubSummary(summaryFile: string | undefined, markdown: string): void;
/** Validate and split a GitHub "owner/repo" slug. */
export declare function parseRepository(repository: string): {
    owner: string;
    repo: string;
};
/**
 * Pure-Node ZIP archive reader supporting STORE (0) and DEFLATE (8) entries,
 * with path-traversal and uncompressed-size protections.
 */
export declare function extractZipEntries(buffer: Buffer, options?: ZipExtractOptions): Map<string, Buffer>;
/** Download and extract a named workflow-run artifact via the GitHub REST API. */
export declare function downloadArtifactFiles(options: DownloadArtifactOptions): Promise<Map<string, Buffer>>;
/** Create or update a sticky pull request comment matched by its hidden HTML marker. */
export declare function upsertStickyComment(options: UpsertCommentOptions): Promise<UpsertCommentResult>;
