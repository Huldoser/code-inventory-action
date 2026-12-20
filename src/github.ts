import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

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

const DEFAULT_API_URL = 'https://api.github.com';
const USER_AGENT = 'code-inventory-action';
const DEFAULT_MAX_ZIP_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_ZIP_ENTRIES = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Parse relevant pull_request and workflow_run metadata from GITHUB_EVENT_PATH. */
export function readGitHubEvent(eventPath: string | undefined): GitHubEventContext {
  const empty: GitHubEventContext = {
    pullRequestNumber: null,
    baseSha: null,
    baseRef: null,
    headSha: null,
    workflowRunId: null,
    workflowRunEvent: null,
  };
  if (!eventPath || !existsSync(eventPath)) return empty;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(eventPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not parse GITHUB_EVENT_PATH (${eventPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(data)) return empty;

  let pullRequestNumber: number | null = null;
  let baseSha: string | null = null;
  let baseRef: string | null = null;
  let headSha: string | null = null;
  let workflowRunId: number | null = null;
  let workflowRunEvent: string | null = null;

  if (isRecord(data.pull_request)) {
    pullRequestNumber = positiveInteger(data.pull_request.number) ?? positiveInteger(data.number);
    if (isRecord(data.pull_request.base)) {
      baseSha = nonEmptyString(data.pull_request.base.sha);
      baseRef = nonEmptyString(data.pull_request.base.ref);
    }
    if (isRecord(data.pull_request.head)) {
      headSha = nonEmptyString(data.pull_request.head.sha);
    }
  }

  if (isRecord(data.workflow_run)) {
    workflowRunId = positiveInteger(data.workflow_run.id);
    workflowRunEvent = nonEmptyString(data.workflow_run.event);
    if (headSha === null) {
      headSha = nonEmptyString(data.workflow_run.head_sha);
    }
    if (pullRequestNumber === null && Array.isArray(data.workflow_run.pull_requests)) {
      const firstPr = data.workflow_run.pull_requests[0];
      if (isRecord(firstPr)) {
        pullRequestNumber = positiveInteger(firstPr.number);
      }
    }
  }

  return {
    pullRequestNumber,
    baseSha,
    baseRef,
    headSha,
    workflowRunId,
    workflowRunEvent,
  };
}

/** Write key/value outputs to GitHub Actions GITHUB_OUTPUT file safely. */
export function writeGitHubOutputs(outputFile: string | undefined, outputs: Record<string, string>): void {
  if (!outputFile) return;
  const lines: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (value.includes('\n') || value.includes('\r')) {
      let delimiter = 'EOF_CODE_INVENTORY_ACTION';
      let counter = 0;
      while (value.includes(delimiter)) {
        counter++;
        delimiter = `EOF_CODE_INVENTORY_ACTION_${counter}`;
      }
      lines.push(`${key}<<${delimiter}`, value, delimiter);
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  appendFileSync(outputFile, lines.join('\n') + '\n', 'utf8');
}

/** Append Markdown content to GitHub Actions GITHUB_STEP_SUMMARY. */
export function writeGitHubSummary(summaryFile: string | undefined, markdown: string): void {
  if (!summaryFile) return;
  const content = markdown.endsWith('\n') ? markdown : markdown + '\n';
  appendFileSync(summaryFile, content, 'utf8');
}

/** Validate and split a GitHub "owner/repo" slug. */
export function parseRepository(repository: string): { owner: string; repo: string } {
  const trimmed = repository.trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid GITHUB_REPOSITORY "${repository}": expected "owner/repo".`);
  }
  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error(`Invalid GITHUB_REPOSITORY "${repository}": contains unsafe characters.`);
  }
  return { owner, repo };
}

function normalizeZipEntryName(rawName: string): string {
  const normalized = rawName.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').some((segment) => segment === '..')
  ) {
    throw new Error(`Refusing unsafe ZIP entry path: "${rawName}".`);
  }
  return normalized;
}

/**
 * Pure-Node ZIP archive reader supporting STORE (0) and DEFLATE (8) entries,
 * with path-traversal and uncompressed-size protections.
 */
export function extractZipEntries(buffer: Buffer, options: ZipExtractOptions = {}): Map<string, Buffer> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;

  if (buffer.length < 22) {
    throw new Error('Invalid ZIP archive: file too short.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50.
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: missing end-of-central-directory record.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Unsupported ZIP64 archive.');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive contains ${totalEntries} entries, exceeding limit of ${maxEntries}.`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('Invalid ZIP archive: central directory exceeds buffer bounds.');
  }

  const entries = new Map<string, Buffer>();
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: malformed central directory entry.');
    }
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + fileNameLength;
    if (nameEnd > buffer.length) {
      throw new Error('Invalid ZIP archive: entry filename exceeds buffer bounds.');
    }
    const rawName = buffer.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLength + commentLength;

    const normalizedName = normalizeZipEntryName(rawName);
    if (!normalizedName || normalizedName.endsWith('/')) continue;

    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum allowed uncompressed size (${maxTotalBytes} bytes).`);
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: missing local file header for "${normalizedName}".`);
    }
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`Invalid ZIP archive: compressed data for "${normalizedName}" exceeds buffer bounds.`);
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (compressionMethod === 0) {
      content = Buffer.from(compressed);
    } else if (compressionMethod === 8) {
      content = inflateRawSync(compressed, { maxOutputLength: maxTotalBytes - totalUncompressed });
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${normalizedName}".`);
    }
    totalUncompressed += content.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum allowed uncompressed size (${maxTotalBytes} bytes).`);
    }
    entries.set(normalizedName, content);
  }

  return entries;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

function githubHeaders(token: string, contentType?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    ...(contentType ? { 'Content-Type': contentType } : {}),
  };
}

async function readErrorSnippet(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text.length > 300 ? text.slice(0, 300) + '...' : text;
  } catch {
    return '';
  }
}

interface ArtifactSummary {
  id: number;
  name: string;
  expired: boolean;
}

/** Download and extract a named workflow-run artifact via the GitHub REST API. */
export async function downloadArtifactFiles(options: DownloadArtifactOptions): Promise<Map<string, Buffer>> {
  const { owner, repo } = parseRepository(options.repository);
  const apiUrl = stripTrailingSlashes(options.apiUrl ?? DEFAULT_API_URL);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let matched: ArtifactSummary | null = null;
  for (let page = 1; page <= 10; page++) {
    const listUrl = `${apiUrl}/repos/${owner}/${repo}/actions/runs/${options.runId}/artifacts?per_page=100&page=${page}`;
    const listResponse = await fetchImpl(listUrl, {
      method: 'GET',
      headers: githubHeaders(options.token),
    });
    if (!listResponse.ok) {
      const detail = await readErrorSnippet(listResponse);
      throw new Error(
        `GitHub API failed to list artifacts for run ${options.runId} (HTTP ${listResponse.status}): ${detail}`,
      );
    }
    const payload = (await listResponse.json()) as { artifacts?: ArtifactSummary[] };
    const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
    for (const artifact of artifacts) {
      if (artifact.name === options.artifactName && !artifact.expired) {
        matched = artifact;
        break;
      }
    }
    if (matched || artifacts.length < 100) break;
  }

  if (!matched) {
    throw new Error(`Artifact "${options.artifactName}" was not found (or expired) on workflow run ${options.runId}.`);
  }

  const zipUrl = `${apiUrl}/repos/${owner}/${repo}/actions/artifacts/${matched.id}/zip`;
  const initialResponse = await fetchImpl(zipUrl, {
    method: 'GET',
    headers: githubHeaders(options.token),
    redirect: 'manual',
  });

  let archiveResponse = initialResponse;
  if (
    initialResponse.status === 301 ||
    initialResponse.status === 302 ||
    initialResponse.status === 303 ||
    initialResponse.status === 307 ||
    initialResponse.status === 308
  ) {
    const redirectLocation = initialResponse.headers.get('location');
    if (!redirectLocation) {
      throw new Error(`GitHub artifact download returned HTTP ${initialResponse.status} without a Location header.`);
    }
    // Follow redirect without sending the GitHub Authorization token to external blob storage.
    archiveResponse = await fetchImpl(redirectLocation, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
    });
  }

  if (!archiveResponse.ok) {
    const detail = await readErrorSnippet(archiveResponse);
    throw new Error(
      `Failed to download artifact "${options.artifactName}" (HTTP ${archiveResponse.status}): ${detail}`,
    );
  }

  const arrayBuffer = await archiveResponse.arrayBuffer();
  return extractZipEntries(Buffer.from(arrayBuffer));
}

interface IssueComment {
  id: number;
  body?: string;
  html_url?: string;
}

/** Create or update a sticky pull request comment matched by its hidden HTML marker. */
export async function upsertStickyComment(options: UpsertCommentOptions): Promise<UpsertCommentResult> {
  const { owner, repo } = parseRepository(options.repository);
  const apiUrl = stripTrailingSlashes(options.apiUrl ?? DEFAULT_API_URL);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let existing: IssueComment | null = null;
  for (let page = 1; page <= 20; page++) {
    const listUrl = `${apiUrl}/repos/${owner}/${repo}/issues/${options.pullRequestNumber}/comments?per_page=100&page=${page}`;
    const listResponse = await fetchImpl(listUrl, {
      method: 'GET',
      headers: githubHeaders(options.token),
    });
    if (!listResponse.ok) {
      const detail = await readErrorSnippet(listResponse);
      throw new Error(
        `GitHub API failed to list comments on PR #${options.pullRequestNumber} (HTTP ${listResponse.status}): ${detail}`,
      );
    }
    const comments = (await listResponse.json()) as IssueComment[];
    if (!Array.isArray(comments)) break;
    for (const comment of comments) {
      if (typeof comment.body === 'string' && comment.body.includes(options.marker)) {
        existing = comment;
        break;
      }
    }
    if (existing || comments.length < 100) break;
  }

  if (existing) {
    const updateUrl = `${apiUrl}/repos/${owner}/${repo}/issues/comments/${existing.id}`;
    const updateResponse = await fetchImpl(updateUrl, {
      method: 'PATCH',
      headers: githubHeaders(options.token, 'application/json'),
      body: JSON.stringify({ body: options.body }),
    });
    if (!updateResponse.ok) {
      const detail = await readErrorSnippet(updateResponse);
      throw new Error(
        `GitHub API failed to update comment ${existing.id} on PR #${options.pullRequestNumber} (HTTP ${updateResponse.status}): ${detail}`,
      );
    }
    const updated = (await updateResponse.json()) as IssueComment;
    return {
      action: 'updated',
      commentId: updated.id ?? existing.id,
      url: updated.html_url ?? existing.html_url ?? '',
    };
  }

  const createUrl = `${apiUrl}/repos/${owner}/${repo}/issues/${options.pullRequestNumber}/comments`;
  const createResponse = await fetchImpl(createUrl, {
    method: 'POST',
    headers: githubHeaders(options.token, 'application/json'),
    body: JSON.stringify({ body: options.body }),
  });
  if (!createResponse.ok) {
    const detail = await readErrorSnippet(createResponse);
    throw new Error(
      `GitHub API failed to create comment on PR #${options.pullRequestNumber} (HTTP ${createResponse.status}): ${detail}`,
    );
  }
  const created = (await createResponse.json()) as IssueComment;
  return {
    action: 'created',
    commentId: created.id,
    url: created.html_url ?? '',
  };
}
