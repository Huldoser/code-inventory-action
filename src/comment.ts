import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  downloadArtifactFiles,
  readGitHubEvent,
  upsertStickyComment,
  writeGitHubSummary,
  type UpsertCommentResult,
} from './github.ts';

export const STICKY_MARKER = '<!-- code-inventory-action -->';
export const MAX_COMMENT_LENGTH = 65_536;

export const VALID_FAIL_GATES = [
  'partial',
  'boundaries',
  'cycles',
  'unlisted-deps',
  'dev-in-production',
  'any',
] as const;

export type FailGate = (typeof VALID_FAIL_GATES)[number];

export interface ReportSummary {
  completeness: 'complete' | 'partial';
  diagnostics: number;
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

export type CommentModeResult =
  { skipped: true; reason: string } | { skipped: false; pullRequestNumber: number; result: UpsertCommentResult };

const VALID_GATE_SET = new Set<string>(VALID_FAIL_GATES);

/** Parse a comma-separated fail-on input string into validated unique gates. */
export function parseFailOn(raw: string | undefined): FailGate[] {
  if (!raw || !raw.trim()) return [];
  const gates: FailGate[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (!VALID_GATE_SET.has(token)) {
      throw new Error(`Invalid fail-on gate "${token}". Valid values: ${VALID_FAIL_GATES.join(', ')}.`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      gates.push(token as FailGate);
    }
  }
  return gates;
}

/** Evaluate configured fail-on gates against scan summary counts. */
export function evaluateFailOn(gates: readonly FailGate[], summary: ReportSummary): FailEvaluation {
  if (gates.length === 0) {
    return { gates: [], failed: false, triggered: [], reasons: [] };
  }
  const has = (gate: FailGate) => gates.includes('any') || gates.includes(gate);
  const triggered: FailGate[] = [];
  const reasons: string[] = [];

  if (has('partial') && summary.completeness === 'partial') {
    triggered.push('partial');
    reasons.push(`analysis completeness is partial (${summary.diagnostics} diagnostics)`);
  }
  if (has('boundaries') && summary.boundaryViolations > 0) {
    triggered.push('boundaries');
    reasons.push(
      `${summary.boundaryViolations} boundary ${summary.boundaryViolations === 1 ? 'violation' : 'violations'} found`,
    );
  }
  if (has('cycles') && summary.cycles > 0) {
    triggered.push('cycles');
    reasons.push(`${summary.cycles} module ${summary.cycles === 1 ? 'cycle' : 'cycles'} found`);
  }
  if (has('unlisted-deps') && summary.unlistedDeps > 0) {
    triggered.push('unlisted-deps');
    reasons.push(
      `${summary.unlistedDeps} unlisted ${summary.unlistedDeps === 1 ? 'dependency' : 'dependencies'} found`,
    );
  }
  if (has('dev-in-production') && summary.devInProduction > 0) {
    triggered.push('dev-in-production');
    reasons.push(
      `${summary.devInProduction} devDependency-in-production ${summary.devInProduction === 1 ? 'import' : 'imports'} found`,
    );
  }

  return {
    gates: [...gates],
    failed: triggered.length > 0,
    triggered,
    reasons,
  };
}

/** Escape untrusted source strings for safe rendering inside GitHub Flavored Markdown. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/([\\`*_[\]|~])/g, '\\$1')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Ensure the comment body starts with the sticky HTML marker. */
export function ensureStickyMarker(body: string): string {
  if (body.startsWith(STICKY_MARKER)) return body;
  return `${STICKY_MARKER}\n${body}`;
}

const TRUNCATION_NOTICE =
  "\n\n> _Output truncated to fit GitHub's 65,536-character comment limit. Download the full report artifact for complete details._\n";

/** Enforce GitHub's 65,536-character comment size limit with a clean truncation notice. */
export function truncateComment(body: string, maxLength = MAX_COMMENT_LENGTH): string {
  if (body.length <= maxLength) return body;
  const closingDetails = '\n</details>';
  const reserve = TRUNCATION_NOTICE.length + closingDetails.length;
  const budget = Math.max(0, maxLength - reserve);
  let slice = body.slice(0, budget);
  const lastNewline = slice.lastIndexOf('\n');
  if (lastNewline > Math.floor(budget * 0.5)) {
    slice = slice.slice(0, lastNewline);
  }
  const openDetails = (slice.match(/<details>/g) ?? []).length;
  const closedDetails = (slice.match(/<\/details>/g) ?? []).length;
  const needsClose = openDetails > closedDetails ? closingDetails : '';
  const result = slice + needsClose + TRUNCATION_NOTICE;
  return result.length <= maxLength ? result : result.slice(0, maxLength);
}

const MAX_SYMBOLS_SHOWN = 50;
const MAX_ITEMS_SHOWN = 50;

/** Render a unified sticky pull request comment in GitHub Flavored Markdown. */
export function renderCommentMarkdown(input: RenderCommentInput): string {
  const lines: string[] = [STICKY_MARKER, '## Code changes by code-inventory', ''];

  const rows: [string, string][] = [
    [
      'Analysis',
      input.summary.completeness === 'complete'
        ? 'complete (0 diagnostics)'
        : `partial (${input.summary.diagnostics} ${input.summary.diagnostics === 1 ? 'diagnostic' : 'diagnostics'})`,
    ],
  ];

  if (input.checks.changeImpact) {
    rows.push(['Changed declarations', String(input.summary.changedSymbols)]);
    rows.push(['Candidate test files', String(input.summary.candidateTests)]);
  }
  if (input.checks.boundaries) {
    const sup = input.baselines?.boundariesSuppressed;
    const suffix = sup ? ` (${sup} suppressed by baseline)` : '';
    rows.push(['Boundary violations', `${input.summary.boundaryViolations}${suffix}`]);
  }
  if (input.checks.cycles) {
    const sup = input.baselines?.cyclesSuppressed;
    const suffix = sup ? ` (${sup} suppressed by baseline)` : '';
    rows.push(['Module cycles', `${input.summary.cycles}${suffix}`]);
  }
  if (input.checks.deps) {
    const sup = input.baselines?.depsSuppressed;
    const suffix = sup ? ` (${sup} suppressed by baseline)` : '';
    rows.push([
      'Dependency audit',
      `${input.summary.unlistedDeps} unlisted, ${input.summary.devInProduction} dev-in-production${suffix}`,
    ]);
  }
  if (input.failOn.gates.length > 0) {
    rows.push([
      'Fail-on gates',
      input.failOn.failed
        ? `failed (${input.failOn.triggered.join(', ')})`
        : `passed (${input.failOn.gates.join(', ')})`,
    ]);
  }

  lines.push('| Check | Result |', '| --- | --- |');
  for (const [label, value] of rows) {
    lines.push(`| ${label} | ${escapeMarkdown(value)} |`);
  }

  if (input.checks.changeImpact) {
    lines.push('', '### Changed declarations', '');
    if (input.changedSymbols.length === 0) {
      lines.push(
        input.diffNotes.length > 0
          ? 'No changed declarations detected in analyzed files.'
          : 'No tracked source changes.',
      );
    } else {
      const shown = input.changedSymbols.slice(0, MAX_SYMBOLS_SHOWN);
      for (const sym of shown) {
        const exportsPart = sym.exportedAs.length ? ` — exports: ${sym.exportedAs.map(escapeMarkdown).join(', ')}` : '';
        const refsPart = `${sym.referenceCount} ${sym.referenceCount === 1 ? 'ref' : 'refs'}`;
        const testsPart =
          sym.candidateTests.length > 0
            ? `; candidate tests: ${sym.candidateTests.slice(0, 5).map(escapeMarkdown).join(', ')}${sym.candidateTests.length > 5 ? ` (+${sym.candidateTests.length - 5} more)` : ''}`
            : '';
        lines.push(
          `- **${escapeMarkdown(sym.kind)} ${escapeMarkdown(sym.name)}** (${escapeMarkdown(sym.file)}:${sym.line})${exportsPart} — ${refsPart}${testsPart}`,
        );
      }
      if (input.changedSymbols.length > shown.length) {
        lines.push(`- _...and ${input.changedSymbols.length - shown.length} more changed declarations._`);
      }
    }
    if (input.diffNotes.length > 0) {
      lines.push('', '<details>', `<summary>Diff notes (${input.diffNotes.length})</summary>`, '');
      for (const note of input.diffNotes.slice(0, MAX_ITEMS_SHOWN)) {
        lines.push(`- ${escapeMarkdown(note)}`);
      }
      if (input.diffNotes.length > MAX_ITEMS_SHOWN) {
        lines.push(`- _...and ${input.diffNotes.length - MAX_ITEMS_SHOWN} more diff notes._`);
      }
      lines.push('', '</details>');
    }
  }

  if (input.checks.boundaries && input.boundaryViolations.length > 0) {
    lines.push('', '<details>', `<summary>Boundary violations (${input.boundaryViolations.length})</summary>`, '');
    for (const violation of input.boundaryViolations.slice(0, MAX_ITEMS_SHOWN)) {
      lines.push(
        `- **${escapeMarkdown(violation.rule)}** (${escapeMarkdown(violation.file)}:${violation.line}:${violation.column}): ${escapeMarkdown(violation.message)}`,
      );
    }
    if (input.boundaryViolations.length > MAX_ITEMS_SHOWN) {
      lines.push(`- _...and ${input.boundaryViolations.length - MAX_ITEMS_SHOWN} more boundary violations._`);
    }
    lines.push('', '</details>');
  }

  if (input.checks.cycles && input.cycles.length > 0) {
    lines.push('', '<details>', `<summary>Module cycles (${input.cycles.length})</summary>`, '');
    for (const cycle of input.cycles.slice(0, MAX_ITEMS_SHOWN)) {
      lines.push(`- ${cycle.path.map(escapeMarkdown).join(' → ')}`);
    }
    if (input.cycles.length > MAX_ITEMS_SHOWN) {
      lines.push(`- _...and ${input.cycles.length - MAX_ITEMS_SHOWN} more module cycles._`);
    }
    lines.push('', '</details>');
  }

  if (input.checks.deps && input.dependencyIssues.length > 0) {
    lines.push('', '<details>', `<summary>Dependency audit findings (${input.dependencyIssues.length})</summary>`, '');
    for (const issue of input.dependencyIssues.slice(0, MAX_ITEMS_SHOWN)) {
      const label = issue.kind === 'unlisted' ? 'unlisted' : 'dev-in-production';
      const sites = issue.sites.slice(0, 5).map(escapeMarkdown).join(', ');
      const extra = issue.sites.length > 5 ? ` (+${issue.sites.length - 5} more)` : '';
      lines.push(`- **${label}** ${escapeMarkdown(issue.name)} (${escapeMarkdown(issue.manifest)}): ${sites}${extra}`);
    }
    if (input.dependencyIssues.length > MAX_ITEMS_SHOWN) {
      lines.push(`- _...and ${input.dependencyIssues.length - MAX_ITEMS_SHOWN} more dependency findings._`);
    }
    lines.push('', '</details>');
  }

  if (input.diagnostics.length > 0) {
    lines.push('', '<details>', `<summary>Diagnostics (${input.diagnostics.length})</summary>`, '');
    for (const diag of input.diagnostics.slice(0, MAX_ITEMS_SHOWN)) {
      const at = diag.file ? ` at ${escapeMarkdown(diag.file)}${diag.line ? `:${diag.line}` : ''}` : '';
      lines.push(`- ${escapeMarkdown(diag.code)}${at}: ${escapeMarkdown(diag.message)}`);
    }
    if (input.diagnostics.length > MAX_ITEMS_SHOWN) {
      lines.push(`- _...and ${input.diagnostics.length - MAX_ITEMS_SHOWN} more diagnostics._`);
    }
    lines.push('', '</details>');
  }

  const metaParts = [`Snapshot: ${escapeMarkdown(input.snapshotId)}`];
  if (input.directory && input.directory !== '.') {
    metaParts.push(`Directory: ${escapeMarkdown(input.directory)}`);
  }
  if (input.changeRange) {
    metaParts.push(`Range: ${escapeMarkdown(input.changeRange)}`);
  }
  lines.push('', `_${metaParts.join(' · ')}_`, '');

  return truncateComment(lines.join('\n'));
}

function findEntry(entries: Map<string, Buffer>, filename: string): Buffer | undefined {
  const exact = entries.get(filename);
  if (exact) return exact;
  for (const [key, value] of entries) {
    if (key === filename || key.endsWith(`/${filename}`)) return value;
  }
  return undefined;
}

/**
 * Execute `comment` mode: load report.json / comment.md from REPORT_DIR or download the
 * scan artifact from the triggering workflow_run, then create or update the sticky PR comment.
 */
export async function runComment(options: CommentModeOptions): Promise<CommentModeResult> {
  if (!options.githubToken) {
    throw new Error('comment mode requires a github-token.');
  }
  if (!options.repository) {
    throw new Error('comment mode requires GITHUB_REPOSITORY to be set.');
  }

  const event = readGitHubEvent(options.eventPath);
  let report: Partial<ActionReport> | null = null;
  let commentMarkdown: string | null = null;

  const localReportPath = options.reportDir ? join(options.reportDir, 'report.json') : null;
  const localCommentPath = options.reportDir ? join(options.reportDir, 'comment.md') : null;
  const hasLocalReport =
    (localReportPath !== null && existsSync(localReportPath)) ||
    (localCommentPath !== null && existsSync(localCommentPath));

  if (hasLocalReport) {
    if (localReportPath && existsSync(localReportPath)) {
      report = JSON.parse(readFileSync(localReportPath, 'utf8')) as Partial<ActionReport>;
      if (typeof report.commentMarkdown === 'string') {
        commentMarkdown = report.commentMarkdown;
      }
    }
    if (localCommentPath && existsSync(localCommentPath)) {
      commentMarkdown = readFileSync(localCommentPath, 'utf8');
    }
  } else {
    const runId = options.runId ?? event.workflowRunId;
    if (!runId) {
      throw new Error(
        'comment mode could not determine the workflow run ID (no local report in REPORT_DIR and no workflow_run.id in GITHUB_EVENT_PATH).',
      );
    }
    const entries = await downloadArtifactFiles({
      repository: options.repository,
      runId,
      artifactName: options.artifactName,
      token: options.githubToken,
      ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
    const reportBuf = findEntry(entries, 'report.json');
    const commentBuf = findEntry(entries, 'comment.md');
    if (reportBuf) {
      report = JSON.parse(reportBuf.toString('utf8')) as Partial<ActionReport>;
      if (typeof report.commentMarkdown === 'string') {
        commentMarkdown = report.commentMarkdown;
      }
    }
    if (commentBuf) {
      commentMarkdown = commentBuf.toString('utf8');
    }
  }

  if (!commentMarkdown) {
    throw new Error(`No comment.md or report.json found for artifact "${options.artifactName}".`);
  }

  const pullRequestNumber =
    (typeof report?.pullRequestNumber === 'number' && report.pullRequestNumber > 0 ? report.pullRequestNumber : null) ??
    options.pullRequestNumber ??
    event.pullRequestNumber;

  if (!pullRequestNumber) {
    return {
      skipped: true,
      reason: 'No pull request number found in report.json or GitHub event payload; skipping PR comment.',
    };
  }

  const body = truncateComment(ensureStickyMarker(commentMarkdown));
  const result = await upsertStickyComment({
    repository: options.repository,
    pullRequestNumber,
    body,
    marker: STICKY_MARKER,
    token: options.githubToken,
    ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  writeGitHubSummary(options.summaryFile, body);

  return {
    skipped: false,
    pullRequestNumber,
    result,
  };
}
