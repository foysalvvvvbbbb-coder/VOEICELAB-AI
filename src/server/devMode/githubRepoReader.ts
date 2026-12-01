export const APPROVED_GITHUB_OWNER = 'foysalvvvvbbbb-coder';
export const APPROVED_GITHUB_REPO = 'VOEICELAB-AI';
export const APPROVED_GITHUB_REPO_SLUG = `${APPROVED_GITHUB_OWNER}/${APPROVED_GITHUB_REPO}`;
export const APPROVED_GITHUB_REPO_URL = `https://github.com/${APPROVED_GITHUB_REPO_SLUG}`;

const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_RAW_ORIGIN = 'https://raw.githubusercontent.com';
const GITHUB_USER_AGENT = 'VoiceLab-AI-DevAgent/1.0';
const DEFAULT_REF = 'main';
const REQUEST_TIMEOUT_MS = 12_000;
export const MAX_GITHUB_FILE_BYTES = 512 * 1024; // 512 KB hard cap per read
export const MAX_RETURNED_CHARS = 18_000; // Keep LLM tool responses bounded

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.aac',
  '.mp4',
  '.mov',
  '.webm',
  '.avi',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.onnx',
  '.pth',
  '.safetensors',
  '.bin',
  '.exe',
  '.dll',
  '.so',
  '.dylib'
]);

export class GitHubRepoReaderError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface GitHubTreeEntry {
  path: string;
  type: 'blob' | 'tree';
  size?: number;
  sha: string;
}

export interface GitHubDirectoryEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'submodule' | 'symlink';
  size: number;
  sha: string;
}

export interface GitHubFileReadResult {
  repository: string;
  ref: string;
  path: string;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  source: 'raw.githubusercontent.com' | 'api.github.com';
  content: string;
}

export function assertApprovedGitHubRepository(requestedRepo?: unknown): {
  owner: string;
  repo: string;
  slug: string;
} {
  if (requestedRepo !== undefined && requestedRepo !== null && String(requestedRepo).trim() !== '') {
    const raw = String(requestedRepo).trim();
    const cleaned = raw
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (cleaned.toLowerCase() !== APPROVED_GITHUB_REPO_SLUG.toLowerCase()) {
      throw new GitHubRepoReaderError(
        403,
        'REPO_NOT_ALLOWED',
        `Access denied: repository "${raw}" is not allowed. Read-only access is restricted exclusively to ${APPROVED_GITHUB_REPO_SLUG}.`
      );
    }
  }
  return {
    owner: APPROVED_GITHUB_OWNER,
    repo: APPROVED_GITHUB_REPO,
    slug: APPROVED_GITHUB_REPO_SLUG
  };
}

export function validateGitRef(rawRef?: unknown): string {
  if (rawRef === undefined || rawRef === null || String(rawRef).trim() === '') {
    return DEFAULT_REF;
  }
  const ref = String(rawRef).trim();
  if (
    ref.length > 80 ||
    ref.includes('..') ||
    ref.includes('\\') ||
    ref.includes('//') ||
    !/^[a-zA-Z0-9._/-]+$/.test(ref) ||
    ref.startsWith('/') ||
    ref.endsWith('/')
  ) {
    throw new GitHubRepoReaderError(
      400,
      'INVALID_REF',
      `Invalid Git branch/ref "${ref}".`
    );
  }
  return ref;
}

export function sanitizeRepoRelativePath(
  rawPath?: unknown,
  options: { allowEmpty?: boolean } = {}
): string {
  const input = rawPath === undefined || rawPath === null ? '' : String(rawPath).trim();
  if (!input) {
    if (options.allowEmpty) return '';
    throw new GitHubRepoReaderError(400, 'EMPTY_PATH', 'A repository file path is required.');
  }

  if (input.length > 300) {
    throw new GitHubRepoReaderError(400, 'PATH_TOO_LONG', 'Repository path exceeds maximum allowed length.');
  }

  if (
    /[\x00-\x1f\x7f]/.test(input) ||
    input.includes('\\') ||
    input.includes('?') ||
    input.includes('#') ||
    /^[a-zA-Z]+:\/\//.test(input)
  ) {
    throw new GitHubRepoReaderError(
      400,
      'INVALID_PATH',
      `Invalid or unsafe repository path "${input}". Only relative repository paths are permitted.`
    );
  }

  let decoded = input;
  if (input.includes('%')) {
    try {
      decoded = decodeURIComponent(input);
    } catch {
      throw new GitHubRepoReaderError(400, 'INVALID_PATH', `Malformed percent-encoding in path "${input}".`);
    }
  }

  if (
    decoded.includes('\\') ||
    decoded.includes('..') ||
    /[\x00-\x1f\x7f]/.test(decoded)
  ) {
    throw new GitHubRepoReaderError(
      400,
      'PATH_TRAVERSAL_BLOCKED',
      `Path traversal or unsafe characters blocked in "${input}".`
    );
  }

  const trimmed = decoded.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmed) {
    if (options.allowEmpty) return '';
    throw new GitHubRepoReaderError(400, 'EMPTY_PATH', 'A repository file path is required.');
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new GitHubRepoReaderError(
        400,
        'PATH_TRAVERSAL_BLOCKED',
        `Path traversal or empty path segment blocked in "${input}".`
      );
    }
  }

  const lowerSegments = segments.map((s) => s.toLowerCase());
  const basename = lowerSegments[lowerSegments.length - 1];
  if (lowerSegments.includes('.git')) {
    throw new GitHubRepoReaderError(403, 'SENSITIVE_FILE_BLOCKED', 'Access to .git metadata is blocked.');
  }
  if (
    (basename === '.env' || basename.startsWith('.env.')) &&
    basename !== '.env.example'
  ) {
    throw new GitHubRepoReaderError(403, 'SENSITIVE_FILE_BLOCKED', 'Access to .env secret files is blocked.');
  }
  if (
    basename.endsWith('.pem') ||
    basename.endsWith('.key') ||
    basename.endsWith('.p12') ||
    basename.endsWith('.pfx') ||
    (basename.startsWith('service-account') && basename.endsWith('.json')) ||
    (basename.includes('credentials') && basename.endsWith('.json'))
  ) {
    throw new GitHubRepoReaderError(
      403,
      'SENSITIVE_FILE_BLOCKED',
      `Access to sensitive credential file "${trimmed}" is blocked.`
    );
  }

  return segments.join('/');
}

function assertApprovedGitHubOriginUrl(rawUrl: string, expectedHost: 'api.github.com' | 'raw.githubusercontent.com'): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname !== expectedHost) {
    throw new GitHubRepoReaderError(
      403,
      'UNAPPROVED_HOST',
      `Blocked request to unapproved host "${parsed.hostname}".`
    );
  }
  return parsed.toString();
}

function encodeRepoPathSegments(cleanPath: string): string {
  if (!cleanPath) return '';
  return cleanPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function createCombinedAbortSignal(externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('GitHub request timed out.'));
  }, REQUEST_TIMEOUT_MS);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason || new Error('Request aborted.'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

function buildGitHubHeaders(accept: string, includeOptionalToken: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': GITHUB_USER_AGENT,
    Accept: accept
  };
  const optionalToken = includeOptionalToken ? process.env.GITHUB_TOKEN?.trim() : '';
  if (optionalToken) {
    headers.Authorization = `Bearer ${optionalToken}`;
  }
  return headers;
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<{
  text: string;
  byteLength: number;
}> {
  const contentLengthHeader = resp.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new GitHubRepoReaderError(
        413,
        'FILE_TOO_LARGE',
        `File exceeds maximum safe read limit (${declaredBytes} bytes > ${maxBytes} bytes).`
      );
    }
  }

  if (!resp.body) {
    const text = await resp.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new GitHubRepoReaderError(
        413,
        'FILE_TOO_LARGE',
        `File exceeds maximum safe read limit (${bytes} bytes > ${maxBytes} bytes).`
      );
    }
    return { text, byteLength: bytes };
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new GitHubRepoReaderError(
        413,
        'FILE_TOO_LARGE',
        `File exceeds maximum safe read limit (> ${maxBytes} bytes).`
      );
    }
    chunks.push(value);
  }

  const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return {
    text: combined.toString('utf8'),
    byteLength: totalBytes
  };
}

function sliceLinesForResponse(
  rawText: string,
  sizeBytes: number,
  options: {
    repository: string;
    ref: string;
    path: string;
    source: 'raw.githubusercontent.com' | 'api.github.com';
    startLine?: number;
    endLine?: number;
  }
): GitHubFileReadResult {
  const allLines = rawText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;

  const startLine =
    typeof options.startLine === 'number' && Number.isFinite(options.startLine)
      ? Math.max(1, Math.min(totalLines, Math.floor(options.startLine)))
      : 1;
  const requestedEnd =
    typeof options.endLine === 'number' && Number.isFinite(options.endLine)
      ? Math.max(startLine, Math.min(totalLines, Math.floor(options.endLine)))
      : totalLines;

  let endLine = requestedEnd;
  let truncated = startLine > 1 || endLine < totalLines;
  let content = allLines.slice(startLine - 1, endLine).join('\n');

  if (content.length > MAX_RETURNED_CHARS) {
    const boundedLines: string[] = [];
    let runningChars = 0;
    for (let idx = startLine - 1; idx < endLine; idx++) {
      const line = allLines[idx];
      const nextCost = runningChars + line.length + (boundedLines.length > 0 ? 1 : 0);
      if (nextCost > MAX_RETURNED_CHARS && boundedLines.length > 0) {
        endLine = idx;
        truncated = true;
        break;
      }
      boundedLines.push(line);
      runningChars = nextCost;
    }
    content = boundedLines.join('\n');
    if (content.length > MAX_RETURNED_CHARS) {
      content = content.slice(0, MAX_RETURNED_CHARS);
      truncated = true;
    }
  }

  return {
    repository: options.repository,
    ref: options.ref,
    path: options.path,
    sizeBytes,
    totalLines,
    startLine,
    endLine,
    truncated,
    source: options.source,
    content
  };
}

const TREE_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute TTL cache to protect unauthenticated GitHub API rate limits
const cachedRepoTrees = new Map<
  string,
  {
    sha: string;
    truncated: boolean;
    entries: GitHubTreeEntry[];
    cachedAtMs: number;
  }
>();

async function fetchOrGetCachedRepoTree(
  repo: { owner: string; repo: string; slug: string },
  ref: string,
  externalSignal?: AbortSignal
): Promise<{
  sha: string;
  truncated: boolean;
  entries: GitHubTreeEntry[];
  fromCache?: boolean;
}> {
  const cacheKey = `${repo.slug}@${ref}`;
  const now = Date.now();
  const cached = cachedRepoTrees.get(cacheKey);
  if (cached && now - cached.cachedAtMs < TREE_CACHE_TTL_MS) {
    return {
      sha: cached.sha,
      truncated: cached.truncated,
      entries: cached.entries,
      fromCache: true
    };
  }

  const apiUrl = assertApprovedGitHubOriginUrl(
    `${GITHUB_API_ORIGIN}/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    'api.github.com'
  );

  const { signal, cleanup } = createCombinedAbortSignal(externalSignal);
  try {
    const resp = await fetch(apiUrl, {
      method: 'GET',
      headers: buildGitHubHeaders('application/vnd.github+json', true),
      redirect: 'error',
      signal
    });

    if (!resp.ok) {
      if ((resp.status === 403 || resp.status === 429) && cached) {
        return {
          sha: cached.sha,
          truncated: cached.truncated,
          entries: cached.entries,
          fromCache: true
        };
      }
      const rateRemaining = resp.headers.get('x-ratelimit-remaining');
      if ((resp.status === 403 || resp.status === 429) && (rateRemaining === '0' || !rateRemaining)) {
        throw new GitHubRepoReaderError(
          429,
          'GITHUB_RATE_LIMIT',
          'GitHub REST API rate limit exceeded for tree listing. You can still read files directly via github.read_file / github_read_file (uses raw.githubusercontent.com) or inspect local project files via filesystem.list / filesystem.read.'
        );
      }
      if (resp.status === 404) {
        throw new GitHubRepoReaderError(
          404,
          'GITHUB_NOT_FOUND',
          `Branch/ref "${ref}" was not found in ${repo.slug}.`
        );
      }
      throw new GitHubRepoReaderError(
        resp.status,
        'GITHUB_API_ERROR',
        `GitHub tree API returned HTTP ${resp.status}.`
      );
    }

    const { text } = await readBoundedResponseText(resp, 4 * 1024 * 1024);
    const data = JSON.parse(text) as {
      sha?: string;
      truncated?: boolean;
      tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
    };

    const rawTree = Array.isArray(data.tree) ? data.tree : [];
    const entries: GitHubTreeEntry[] = [];
    for (const item of rawTree) {
      if (!item.path || (item.type !== 'blob' && item.type !== 'tree')) continue;
      entries.push({
        path: item.path,
        type: item.type,
        size: typeof item.size === 'number' ? item.size : undefined,
        sha: String(item.sha || '')
      });
    }

    const record = {
      sha: String(data.sha || ''),
      truncated: Boolean(data.truncated),
      entries,
      cachedAtMs: Date.now()
    };
    cachedRepoTrees.set(cacheKey, record);
    return record;
  } finally {
    cleanup();
  }
}

export async function getApprovedGitHubRepoTree(params: {
  repository?: string;
  ref?: string;
  pathPrefix?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<{
  repository: string;
  ref: string;
  sha: string;
  truncatedByGitHub: boolean;
  totalMatched: number;
  entries: GitHubTreeEntry[];
}> {
  const repo = assertApprovedGitHubRepository(params.repository);
  const ref = validateGitRef(params.ref);
  const prefix = sanitizeRepoRelativePath(params.pathPrefix || '', { allowEmpty: true });
  const limit = Math.max(1, Math.min(500, Number(params.limit) || 250));

  const treeData = await fetchOrGetCachedRepoTree(repo, ref, params.signal);
  const filtered = treeData.entries.filter((item) => {
    if (!prefix) return true;
    return item.path === prefix || item.path.startsWith(`${prefix}/`);
  });

  return {
    repository: repo.slug,
    ref,
    sha: treeData.sha,
    truncatedByGitHub: treeData.truncated,
    totalMatched: filtered.length,
    entries: filtered.slice(0, limit)
  };
}

export async function listApprovedGitHubDirectory(params: {
  repository?: string;
  ref?: string;
  path?: string;
  signal?: AbortSignal;
}): Promise<{
  repository: string;
  ref: string;
  path: string;
  entries: GitHubDirectoryEntry[];
}> {
  const repo = assertApprovedGitHubRepository(params.repository);
  const ref = validateGitRef(params.ref);
  const cleanPath = sanitizeRepoRelativePath(params.path || '', { allowEmpty: true });

  // Synthesize from cached recursive tree first if available to avoid extra GitHub API calls
  try {
    const treeData = await fetchOrGetCachedRepoTree(repo, ref, params.signal);
    const prefix = cleanPath ? `${cleanPath}/` : '';
    const seen = new Map<string, GitHubDirectoryEntry>();

    for (const item of treeData.entries) {
      if (prefix && !item.path.startsWith(prefix)) continue;
      const relative = prefix ? item.path.slice(prefix.length) : item.path;
      if (!relative || relative.includes('/')) continue;
      seen.set(relative, {
        name: relative,
        path: item.path,
        type: item.type === 'tree' ? 'dir' : 'file',
        size: item.size || 0,
        sha: item.sha
      });
    }

    if (seen.size > 0 || !cleanPath) {
      const entries = Array.from(seen.values()).sort((a, b) => {
        if (a.type === 'dir' && b.type !== 'dir') return -1;
        if (a.type !== 'dir' && b.type === 'dir') return 1;
        return a.name.localeCompare(b.name);
      });
      return {
        repository: repo.slug,
        ref,
        path: cleanPath || '/',
        entries
      };
    }
  } catch {
    // Fall back to direct /contents endpoint if tree fetch failed
  }

  const encodedPath = encodeRepoPathSegments(cleanPath);
  const suffix = encodedPath ? `/${encodedPath}` : '';

  const apiUrl = assertApprovedGitHubOriginUrl(
    `${GITHUB_API_ORIGIN}/repos/${repo.owner}/${repo.repo}/contents${suffix}?ref=${encodeURIComponent(ref)}`,
    'api.github.com'
  );

  const { signal, cleanup } = createCombinedAbortSignal(params.signal);
  try {
    const resp = await fetch(apiUrl, {
      method: 'GET',
      headers: buildGitHubHeaders('application/vnd.github+json', true),
      redirect: 'error',
      signal
    });

    if (!resp.ok) {
      if (resp.status === 404) {
        throw new GitHubRepoReaderError(
          404,
          'GITHUB_NOT_FOUND',
          `Directory "${cleanPath || '/'}" not found on ref "${ref}" in ${repo.slug}.`
        );
      }
      if (resp.status === 403 || resp.status === 429) {
        throw new GitHubRepoReaderError(
          resp.status,
          'GITHUB_RATE_LIMIT',
          `GitHub directory API returned HTTP ${resp.status} (rate limit). You can still read files directly via github.read_file (raw.githubusercontent.com) or inspect local project files via filesystem.list.`
        );
      }
      throw new GitHubRepoReaderError(
        resp.status,
        'GITHUB_API_ERROR',
        `GitHub directory API returned HTTP ${resp.status}.`
      );
    }

    const { text } = await readBoundedResponseText(resp, 1024 * 1024);
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new GitHubRepoReaderError(
        400,
        'PATH_IS_FILE',
        `Path "${cleanPath}" points to a file, not a directory. Use github_read_file instead.`
      );
    }

    const entries: GitHubDirectoryEntry[] = parsed
      .map((item: any) => ({
        name: String(item.name || ''),
        path: String(item.path || ''),
        type: (item.type === 'dir'
          ? 'dir'
          : item.type === 'symlink'
            ? 'symlink'
            : item.type === 'submodule'
              ? 'submodule'
              : 'file') as GitHubDirectoryEntry['type'],
        size: Number(item.size) || 0,
        sha: String(item.sha || '')
      }))
      .sort((a, b) => {
        if (a.type === 'dir' && b.type !== 'dir') return -1;
        if (a.type !== 'dir' && b.type === 'dir') return 1;
        return a.name.localeCompare(b.name);
      });

    return {
      repository: repo.slug,
      ref,
      path: cleanPath || '/',
      entries
    };
  } finally {
    cleanup();
  }
}

export async function readApprovedGitHubFile(params: {
  repository?: string;
  ref?: string;
  path: string;
  startLine?: number;
  endLine?: number;
  signal?: AbortSignal;
}): Promise<GitHubFileReadResult> {
  const repo = assertApprovedGitHubRepository(params.repository);
  const ref = validateGitRef(params.ref);
  const cleanPath = sanitizeRepoRelativePath(params.path, { allowEmpty: false });

  const dotIdx = cleanPath.lastIndexOf('.');
  if (dotIdx !== -1) {
    const ext = cleanPath.slice(dotIdx).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      throw new GitHubRepoReaderError(
        415,
        'BINARY_FILE_NOT_SUPPORTED',
        `Cannot read binary file "${cleanPath}" (${ext}). Only source code and text files are supported.`
      );
    }
  }

  const encodedPath = encodeRepoPathSegments(cleanPath);
  const rawUrl = assertApprovedGitHubOriginUrl(
    `${GITHUB_RAW_ORIGIN}/${repo.owner}/${repo.repo}/${encodeURIComponent(ref)}/${encodedPath}`,
    'raw.githubusercontent.com'
  );

  // 1. Primary path: raw.githubusercontent.com (direct text read, avoids REST API 60/hr limit)
  let rawFailureStatus: number | null = null;
  let rawFailureMessage = '';
  {
    const { signal, cleanup } = createCombinedAbortSignal(params.signal);
    try {
      const resp = await fetch(rawUrl, {
        method: 'GET',
        headers: { 'User-Agent': GITHUB_USER_AGENT },
        redirect: 'error',
        signal
      });
      if (resp.ok) {
        const { text, byteLength } = await readBoundedResponseText(resp, MAX_GITHUB_FILE_BYTES);
        if (text.includes('\u0000')) {
          throw new GitHubRepoReaderError(
            415,
            'BINARY_FILE_NOT_SUPPORTED',
            `File "${cleanPath}" appears to contain binary data.`
          );
        }
        return sliceLinesForResponse(text, byteLength, {
          repository: repo.slug,
          ref,
          path: cleanPath,
          source: 'raw.githubusercontent.com',
          startLine: params.startLine,
          endLine: params.endLine
        });
      }
      rawFailureStatus = resp.status;
      rawFailureMessage = `raw.githubusercontent.com returned HTTP ${resp.status}`;
    } catch (err) {
      if (
        err instanceof GitHubRepoReaderError &&
        (err.code === 'FILE_TOO_LARGE' || err.code === 'BINARY_FILE_NOT_SUPPORTED')
      ) {
        throw err;
      }
      rawFailureMessage = err instanceof Error ? err.message : 'raw.githubusercontent.com request failed';
    } finally {
      cleanup();
    }
  }

  // 2. Fallback path: api.github.com contents endpoint
  const apiUrl = assertApprovedGitHubOriginUrl(
    `${GITHUB_API_ORIGIN}/repos/${repo.owner}/${repo.repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    'api.github.com'
  );
  const { signal, cleanup } = createCombinedAbortSignal(params.signal);
  try {
    const resp = await fetch(apiUrl, {
      method: 'GET',
      headers: buildGitHubHeaders('application/vnd.github+json', true),
      redirect: 'error',
      signal
    });

    if (!resp.ok) {
      if (resp.status === 404 || rawFailureStatus === 404) {
        throw new GitHubRepoReaderError(
          404,
          'GITHUB_NOT_FOUND',
          `File "${cleanPath}" was not found on branch "${ref}" in ${repo.slug}.`
        );
      }
      throw new GitHubRepoReaderError(
        resp.status,
        'GITHUB_FETCH_FAILED',
        `Failed to read "${cleanPath}" from ${repo.slug}: ${rawFailureMessage}; GitHub API returned HTTP ${resp.status}.`
      );
    }

    const { text } = await readBoundedResponseText(resp, MAX_GITHUB_FILE_BYTES * 2);
    const data = JSON.parse(text) as {
      type?: string;
      size?: number;
      encoding?: string;
      content?: string;
    };

    if (Array.isArray(data) || data.type === 'dir') {
      throw new GitHubRepoReaderError(
        400,
        'PATH_IS_DIRECTORY',
        `Path "${cleanPath}" is a directory. Use github_list_directory instead.`
      );
    }

    if (typeof data.size === 'number' && data.size > MAX_GITHUB_FILE_BYTES) {
      throw new GitHubRepoReaderError(
        413,
        'FILE_TOO_LARGE',
        `File "${cleanPath}" is ${data.size} bytes, exceeding the ${MAX_GITHUB_FILE_BYTES} byte read limit.`
      );
    }

    if (data.encoding === 'base64' && typeof data.content === 'string') {
      const decodedBuf = Buffer.from(data.content, 'base64');
      if (decodedBuf.byteLength > MAX_GITHUB_FILE_BYTES) {
        throw new GitHubRepoReaderError(
          413,
          'FILE_TOO_LARGE',
          `File "${cleanPath}" exceeds the ${MAX_GITHUB_FILE_BYTES} byte read limit.`
        );
      }
      const decodedText = decodedBuf.toString('utf8');
      if (decodedText.includes('\u0000')) {
        throw new GitHubRepoReaderError(
          415,
          'BINARY_FILE_NOT_SUPPORTED',
          `File "${cleanPath}" appears to contain binary data.`
        );
      }
      return sliceLinesForResponse(decodedText, decodedBuf.byteLength, {
        repository: repo.slug,
        ref,
        path: cleanPath,
        source: 'api.github.com',
        startLine: params.startLine,
        endLine: params.endLine
      });
    }

    throw new GitHubRepoReaderError(
      502,
      'UNSUPPORTED_CONTENT_ENCODING',
      `Unable to decode file "${cleanPath}" from GitHub response.`
    );
  } finally {
    cleanup();
  }
}

export async function searchApprovedGitHubRepoPaths(params: {
  repository?: string;
  ref?: string;
  query: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<{
  repository: string;
  ref: string;
  query: string;
  totalMatched: number;
  matches: GitHubTreeEntry[];
}> {
  const cleanQuery = String(params.query || '').trim().toLowerCase();
  if (!cleanQuery) {
    throw new GitHubRepoReaderError(400, 'EMPTY_QUERY', 'Search query cannot be empty.');
  }
  const limit = Math.max(1, Math.min(100, Number(params.limit) || 40));

  const tree = await getApprovedGitHubRepoTree({
    repository: params.repository,
    ref: params.ref,
    limit: 500,
    signal: params.signal
  });

  const matched = tree.entries.filter((entry) =>
    entry.path.toLowerCase().includes(cleanQuery)
  );

  return {
    repository: tree.repository,
    ref: tree.ref,
    query: cleanQuery,
    totalMatched: matched.length,
    matches: matched.slice(0, limit)
  };
}
