import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { transform } from 'sucrase';
import { DevModeStoreError } from './devModeStore.ts';
import { redactDetectedSecrets } from './devUploadManager.ts';

const execFileAsync = promisify(execFile);

const MAX_READ_FILE_BYTES = 512 * 1024; // 512 KB
const MAX_READ_CHARS = 20_000;
const MAX_WRITE_FILE_BYTES = 512 * 1024; // 512 KB

const FORBIDDEN_PATH_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.voicelab_persistent',
  'dist',
  '.next',
  '.cache'
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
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
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin'
]);

const WRITABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.json',
  '.css',
  '.html',
  '.md',
  '.txt',
  '.svg',
  '.yml',
  '.yaml'
]);

export interface TerminalExecutionOutputRecord {
  terminalRunId: string;
  command: string;
  executable: string;
  args: string[];
  exitCode: number;
  status: 'succeeded' | 'failed' | 'timed-out';
  stdout: string;
  stderr: string;
  durationMs: number;
  startedAt: string;
  completedAt: string;
}

const terminalOutputRegistry = new Map<string, TerminalExecutionOutputRecord>();
const terminalRunOrder: string[] = [];
const MAX_STORED_TERMINAL_RUNS = 60;

function recordTerminalRun(entry: TerminalExecutionOutputRecord): void {
  terminalOutputRegistry.set(entry.terminalRunId, entry);
  terminalRunOrder.unshift(entry.terminalRunId);
  while (terminalRunOrder.length > MAX_STORED_TERMINAL_RUNS) {
    const oldest = terminalRunOrder.pop();
    if (oldest) terminalOutputRegistry.delete(oldest);
  }
}

export function getWorkspaceRootDir(): string {
  return path.resolve(process.cwd());
}

function isSensitiveFileName(baseNameLower: string): boolean {
  if (
    (baseNameLower === '.env' || baseNameLower.startsWith('.env.')) &&
    baseNameLower !== '.env.example'
  ) {
    return true;
  }
  if (
    baseNameLower.endsWith('.pem') ||
    baseNameLower.endsWith('.key') ||
    baseNameLower.endsWith('.p12') ||
    baseNameLower.endsWith('.pfx') ||
    (baseNameLower.startsWith('service-account') && baseNameLower.endsWith('.json')) ||
    (baseNameLower.includes('credentials') && baseNameLower.endsWith('.json')) ||
    baseNameLower === 'master.key'
  ) {
    return true;
  }
  return false;
}

export function resolveSafeWorkspacePath(
  rawRelativePath: unknown,
  options: { allowEmptyForRoot?: boolean; forWrite?: boolean } = {}
): { absPath: string; relPath: string } {
  const root = getWorkspaceRootDir();
  const input =
    rawRelativePath === undefined || rawRelativePath === null
      ? ''
      : String(rawRelativePath).trim();

  if (!input || input === '.' || input === '/') {
    if (options.allowEmptyForRoot) {
      return { absPath: root, relPath: '' };
    }
    throw new DevModeStoreError(400, 'EMPTY_FILE_PATH', 'A relative workspace file path is required.');
  }

  if (
    input.length > 280 ||
    /[\x00-\x1f\x7f]/.test(input) ||
    input.includes('\\') ||
    input.includes('..') ||
    /^[a-zA-Z]+:\/\//.test(input)
  ) {
    throw new DevModeStoreError(
      403,
      'PATH_TRAVERSAL_BLOCKED',
      `Unsafe or invalid workspace path "${input}". Only clean relative paths inside the application workspace are allowed.`
    );
  }

  const normalizedRel = input.replace(/^\/+/, '').replace(/\/+$/, '');
  const absPath = path.resolve(root, normalizedRel);

  if (absPath !== root && !absPath.startsWith(root + path.sep)) {
    throw new DevModeStoreError(
      403,
      'PATH_TRAVERSAL_BLOCKED',
      `Path "${input}" escapes the workspace root directory.`
    );
  }

  const relPath = path.relative(root, absPath).split(path.sep).join('/');
  const segments = relPath ? relPath.split('/') : [];

  for (const seg of segments) {
    if ( seg === '..' || seg === '.') {
      throw new DevModeStoreError(403, 'PATH_TRAVERSAL_BLOCKED', `Path traversal blocked in "${input}".`);
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new DevModeStoreError(
        403,
        'RESTRICTED_DIRECTORY_BLOCKED',
        `Access to restricted directory "${seg}" is blocked by workspace security policy.`
      );
    }
  }

  const baseNameLower = (segments[segments.length - 1] || '').toLowerCase();
  if (isSensitiveFileName(baseNameLower)) {
    throw new DevModeStoreError(
      403,
      'SENSITIVE_FILE_BLOCKED',
      `Access to secret or credential file "${relPath}" is strictly prohibited.`
    );
  }

  if (options.forWrite) {
    const ext = path.extname(baseNameLower);
    if (!WRITABLE_EXTENSIONS.has(ext)) {
      throw new DevModeStoreError(
        403,
        'UNSUPPORTED_WRITE_EXTENSION',
        `Writing to file extension "${ext || 'none'}" is not permitted. Allowed extensions: ${Array.from(WRITABLE_EXTENSIONS).join(', ')}.`
      );
    }
    if (
      relPath === 'package-lock.json' ||
      relPath === 'firebase-applet-config.json' ||
      relPath.startsWith('.github/')
    ) {
      throw new DevModeStoreError(
        403,
        'PROTECTED_SYSTEM_FILE',
        `Modifying protected file "${relPath}" is restricted.`
      );
    }
    const allowedTopDirs = new Set(['src', 'public', 'server.ts', 'README.md', 'index.html', 'package.json']);
    const topSegment = segments[0];
    if (!allowedTopDirs.has(topSegment)) {
      throw new DevModeStoreError(
        403,
        'WRITE_OUTSIDE_ALLOWED_SCOPE',
        `File writes are restricted to src/, public/, server.ts, index.html, package.json, or README.md (target was "${relPath}").`
      );
    }
  }

  return { absPath, relPath };
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  sizeBytes: number;
  updatedAt: string;
}

export function listWorkspaceDirectory(params: {
  path?: string;
  recursive?: boolean;
  limit?: number;
}): {
  directory: string;
  recursive: boolean;
  totalEntries: number;
  entries: WorkspaceFileEntry[];
} {
  const { absPath, relPath } = resolveSafeWorkspacePath(params.path || '', {
    allowEmptyForRoot: true
  });
  if (!fs.existsSync(absPath)) {
    throw new DevModeStoreError(
      404,
      'DIRECTORY_NOT_FOUND',
      `Workspace path "${relPath || '/'}" does not exist.`
    );
  }
  const stat = fs.statSync(absPath);
  if (!stat.isDirectory()) {
    throw new DevModeStoreError(
      400,
      'NOT_A_DIRECTORY',
      `Workspace path "${relPath}" is a file, not a directory. Use filesystem.read instead.`
    );
  }

  const recursive = Boolean(params.recursive);
  const limit = Math.max(1, Math.min(400, Number(params.limit) || 150));
  const root = getWorkspaceRootDir();
  const collected: WorkspaceFileEntry[] = [];

  function walk(currentDir: string, depth: number) {
    if (depth > 8 || collected.length >= 1000) return;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const item of items) {
      const nameLower = item.name.toLowerCase();
      if (FORBIDDEN_PATH_SEGMENTS.has(item.name) || isSensitiveFileName(nameLower)) {
        continue;
      }
      const full = path.join(currentDir, item.name);
      const itemRel = path.relative(root, full).split(path.sep).join('/');
      let itemStat: fs.Stats;
      try {
        itemStat = fs.statSync(full);
      } catch {
        continue;
      }
      const isDir = item.isDirectory();
      collected.push({
        name: item.name,
        path: itemRel,
        type: isDir ? 'dir' : 'file',
        sizeBytes: isDir ? 0 : itemStat.size,
        updatedAt: itemStat.mtime.toISOString()
      });

      if (recursive && isDir && collected.length < 1000) {
        walk(full, depth + 1);
      }
    }
  }

  walk(absPath, 0);

  return {
    directory: relPath || '/',
    recursive,
    totalEntries: collected.length,
    entries: collected.slice(0, limit)
  };
}

export function readWorkspaceFile(params: {
  path: string;
  startLine?: number;
  endLine?: number;
}): {
  path: string;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  redactedSecrets: string[];
  content: string;
} {
  const { absPath, relPath } = resolveSafeWorkspacePath(params.path, {
    allowEmptyForRoot: false
  });

  if (!fs.existsSync(absPath)) {
    throw new DevModeStoreError(
      404,
      'FILE_NOT_FOUND',
      `Workspace file "${relPath}" was not found.`
    );
  }
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    throw new DevModeStoreError(
      400,
      'PATH_IS_DIRECTORY',
      `Workspace path "${relPath}" is a directory. Use filesystem.list instead.`
    );
  }

  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    throw new DevModeStoreError(
      415,
      'BINARY_FILE_NOT_READABLE_AS_TEXT',
      `File "${relPath}" (${ext}) is a binary file and cannot be read as source code text.`
    );
  }
  if (stat.size > MAX_READ_FILE_BYTES) {
    throw new DevModeStoreError(
      413,
      'FILE_TOO_LARGE',
      `File "${relPath}" (${stat.size} bytes) exceeds the ${MAX_READ_FILE_BYTES} byte safe read limit.`
    );
  }

  const rawText = fs.readFileSync(absPath, 'utf8');
  if (rawText.includes('\u0000')) {
    throw new DevModeStoreError(
      415,
      'BINARY_FILE_NOT_READABLE_AS_TEXT',
      `File "${relPath}" contains binary null bytes.`
    );
  }

  const { sanitizedText, redactedTypes } = redactDetectedSecrets(rawText);
  const allLines = sanitizedText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;

  const startLine =
    typeof params.startLine === 'number' && Number.isFinite(params.startLine)
      ? Math.max(1, Math.min(totalLines, Math.floor(params.startLine)))
      : 1;
  const requestedEnd =
    typeof params.endLine === 'number' && Number.isFinite(params.endLine)
      ? Math.max(startLine, Math.min(totalLines, Math.floor(params.endLine)))
      : totalLines;

  let endLine = requestedEnd;
  let truncated = startLine > 1 || endLine < totalLines;
  let content = allLines.slice(startLine - 1, endLine).join('\n');

  if (content.length > MAX_READ_CHARS) {
    content = content.slice(0, MAX_READ_CHARS);
    truncated = true;
  }

  return {
    path: relPath,
    sizeBytes: stat.size,
    totalLines,
    startLine,
    endLine,
    truncated,
    redactedSecrets: redactedTypes,
    content
  };
}

function buildCompactUnifiedDiffPreview(
  relPath: string,
  oldContent: string | null,
  newContent: string
): string {
  const oldLines = oldContent !== null ? oldContent.replace(/\r\n/g, '\n').split('\n') : [];
  const newLines = newContent.replace(/\r\n/g, '\n').split('\n');

  const header =
    oldContent === null
      ? `--- /dev/null\n+++ b/${relPath} (new file, ${newLines.length} lines)`
      : `--- a/${relPath} (${oldLines.length} lines)\n+++ b/${relPath} (${newLines.length} lines)`;

  const previewLines: string[] = [header];
  const maxCheck = Math.max(oldLines.length, newLines.length);
  let shownChanges = 0;

  for (let i = 0; i < maxCheck; i++) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) continue;
    if (shownChanges >= 36) {
      previewLines.push(`... [diff preview truncated; total lines: ${newLines.length}]`);
      break;
    }
    if (o !== undefined) {
      previewLines.push(`- [L${i + 1}] ${o.slice(0, 160)}`);
    }
    if (n !== undefined) {
      previewLines.push(`+ [L${i + 1}] ${n.slice(0, 160)}`);
    }
    shownChanges++;
  }

  if (shownChanges === 0) {
    previewLines.push('(No line differences)');
  }
  return previewLines.join('\n');
}

function validateCandidateCodeSyntax(relPath: string, content: string): {
  valid: boolean;
  error?: string;
} {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(content);
      return { valid: true };
    } catch (err: any) {
      return { valid: false, error: `Invalid JSON syntax in "${relPath}": ${err?.message}` };
    }
  }
  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
    try {
      transform(content, {
        transforms: ['typescript', 'jsx'],
        jsxRuntime: 'automatic',
        production: true
      });
      return { valid: true };
    } catch (err: any) {
      return {
        valid: false,
        error: `TypeScript/JSX syntax error in "${relPath}": ${err?.message || 'Compilation failed'}`
      };
    }
  }
  return { valid: true };
}

export function previewOrExecuteWorkspaceFileWrite(params: {
  path: string;
  content: string;
  mode: 'create' | 'write';
  overwrite?: boolean;
  executeNow: boolean;
}): {
  path: string;
  mode: 'create' | 'write';
  existedBefore: boolean;
  bytesWritten: number;
  lineCount: number;
  syntaxValidated: boolean;
  executed: boolean;
  diffPreview: string;
} {
  const { absPath, relPath } = resolveSafeWorkspacePath(params.path, {
    allowEmptyForRoot: false,
    forWrite: true
  });

  if (typeof params.content !== 'string') {
    throw new DevModeStoreError(400, 'CONTENT_REQUIRED', 'File content string is required.');
  }

  const byteLen = Buffer.byteLength(params.content, 'utf8');
  if (byteLen > MAX_WRITE_FILE_BYTES) {
    throw new DevModeStoreError(
      413,
      'WRITE_PAYLOAD_TOO_LARGE',
      `File content (${byteLen} bytes) exceeds maximum allowed write size (${MAX_WRITE_FILE_BYTES} bytes).`
    );
  }

  const exists = fs.existsSync(absPath);
  if (exists && fs.statSync(absPath).isDirectory()) {
    throw new DevModeStoreError(400, 'TARGET_IS_DIRECTORY', `Cannot write file to directory "${relPath}".`);
  }

  if (params.mode === 'create' && exists && !params.overwrite) {
    throw new DevModeStoreError(
      409,
      'FILE_ALREADY_EXISTS',
      `File "${relPath}" already exists. Use filesystem.write or pass overwrite: true.`
    );
  }

  const syntaxCheck = validateCandidateCodeSyntax(relPath, params.content);
  if (!syntaxCheck.valid) {
    throw new DevModeStoreError(400, 'SYNTAX_VALIDATION_FAILED', syntaxCheck.error!);
  }

  const oldContent = exists ? fs.readFileSync(absPath, 'utf8') : null;
  const { sanitizedText: safeOld } = redactDetectedSecrets(oldContent || '');
  const { sanitizedText: safeNew } = redactDetectedSecrets(params.content);
  const diffPreview = buildCompactUnifiedDiffPreview(
    relPath,
    exists ? safeOld : null,
    safeNew
  );

  const lineCount = params.content.replace(/\r\n/g, '\n').split('\n').length;

  if (params.executeNow) {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.tmp_${process.pid}_${Date.now()}`;
    fs.writeFileSync(tmpPath, params.content, 'utf8');
    fs.renameSync(tmpPath, absPath);
  }

  return {
    path: relPath,
    mode: params.mode,
    existedBefore: exists,
    bytesWritten: byteLen,
    lineCount,
    syntaxValidated: true,
    executed: params.executeNow,
    diffPreview
  };
}

// ============================================================================
// Restricted Sandbox Terminal Execution & Build / Test Runners
// ============================================================================

const FORBIDDEN_SHELL_PATTERNS = /[;&|`$><\n\r]/;

const BLOCKED_COMMAND_KEYWORDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'dd',
  'mkfs',
  'chmod',
  'chown',
  'sudo',
  'su',
  'curl',
  'wget',
  'nc',
  'netcat',
  'ssh',
  'scp',
  'sftp',
  'env',
  'printenv',
  'export',
  'set',
  'kill',
  'pkill',
  'killall',
  'shutdown',
  'reboot',
  'mount',
  'umount',
  'docker',
  'kubectl'
]);

function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: process.env.HOME || '/tmp',
    NODE_ENV: process.env.NODE_ENV || 'development',
    CI: 'true',
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  };
  return safeEnv;
}

function tokenizeCommandLine(rawCommand: string): string[] {
  const clean = String(rawCommand || '').trim();
  if (!clean) {
    throw new DevModeStoreError(400, 'EMPTY_COMMAND', 'Terminal command cannot be empty.');
  }
  if (clean.length > 320) {
    throw new DevModeStoreError(400, 'COMMAND_TOO_LONG', 'Terminal command exceeds maximum allowed length (320 chars).');
  }
  if (FORBIDDEN_SHELL_PATTERNS.test(clean)) {
    throw new DevModeStoreError(
      403,
      'SHELL_OPERATORS_BLOCKED',
      'Shell chaining, pipes, redirections, and subshell operators (; & | ` $ > <) are blocked in the restricted terminal sandbox. Execute one safe command at a time.'
    );
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new DevModeStoreError(400, 'UNCLOSED_QUOTE', 'Terminal command contains an unclosed quote.');
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

export function validateAndResolveSandboxCommand(rawCommand: string): {
  executable: string;
  args: string[];
  normalizedCommand: string;
} {
  const tokens = tokenizeCommandLine(rawCommand);
  if (tokens.length === 0) {
    throw new DevModeStoreError(400, 'EMPTY_COMMAND', 'Terminal command cannot be empty.');
  }

  const exe = tokens[0];
  const args = tokens.slice(1);

  if (BLOCKED_COMMAND_KEYWORDS.has(exe.toLowerCase())) {
    throw new DevModeStoreError(
      403,
      'COMMAND_NOT_PERMITTED',
      `Command "${exe}" is blocked by the Restricted Sandbox security policy.`
    );
  }

  for (const arg of args) {
    const lowerArg = arg.toLowerCase();
    if (
      lowerArg.includes('..') ||
      lowerArg === '.env' ||
      lowerArg.startsWith('.env.') ||
      lowerArg.includes('master.key') ||
      lowerArg.includes('.voicelab_persistent/dev_mode')
    ) {
      throw new DevModeStoreError(
        403,
        'SENSITIVE_ARGUMENT_BLOCKED',
        `Command argument "${arg}" references a restricted path or secret file.`
      );
    }
  }

  // Allowlist of safe development executables & subcommands
  if (exe === 'npm') {
    const sub = args[0] || '';
    const allowedNpm = new Set(['run', 'test', 'list', 'ls', 'outdated', '--version', '-v']);
    if (!allowedNpm.has(sub)) {
      throw new DevModeStoreError(
        403,
        'NPM_SUBCOMMAND_RESTRICTED',
        `Only safe npm commands (npm run lint, npm run build, npm test, npm list, npm --version) are allowed in the sandbox.`
      );
    }
    if (sub === 'run') {
      const scriptName = args[1] || '';
      const allowedScripts = new Set(['lint', 'build', 'test']);
      if (!allowedScripts.has(scriptName)) {
        throw new DevModeStoreError(
          403,
          'NPM_SCRIPT_RESTRICTED',
          `Only "npm run lint", "npm run build", or "npm run test" are permitted in the sandbox (requested: "${scriptName}").`
        );
      }
    }
    return { executable: 'npm', args, normalizedCommand: ['npm', ...args].join(' ') };
  }

  if (exe === 'npx') {
    const tool = args[0] || '';
    if (tool === 'tsc') {
      const safeTscArgs = args.slice(1).filter((a) => a.startsWith('--'));
      if (!safeTscArgs.includes('--noEmit')) {
        safeTscArgs.unshift('--noEmit');
      }
      return {
        executable: 'npx',
        args: ['tsc', ...safeTscArgs],
        normalizedCommand: ['npx', 'tsc', ...safeTscArgs].join(' ')
      };
    }
    if (tool === 'vite' && args[1] === 'build') {
      return {
        executable: 'npx',
        args: ['vite', 'build'],
        normalizedCommand: 'npx vite build'
      };
    }
    throw new DevModeStoreError(
      403,
      'NPX_TOOL_RESTRICTED',
      `Only "npx tsc --noEmit" and "npx vite build" are permitted via npx in the sandbox.`
    );
  }

  if (exe === 'tsc') {
    return {
      executable: 'npx',
      args: ['tsc', '--noEmit'],
      normalizedCommand: 'npx tsc --noEmit'
    };
  }

  if (exe === 'git') {
    const sub = args[0] || '';
    const allowedGit = new Set(['status', 'log', 'diff', 'branch', 'rev-parse', 'show']);
    if (!allowedGit.has(sub)) {
      throw new DevModeStoreError(
        403,
        'GIT_SUBCOMMAND_RESTRICTED',
        `Only read/diagnostic git commands (git status, git log, git diff, git branch) are allowed in the Level 2 sandbox.`
      );
    }
    return { executable: 'git', args, normalizedCommand: ['git', ...args].join(' ') };
  }

  if (exe === 'node' || exe === 'python3' || exe === 'ffmpeg' || exe === 'ffprobe') {
    if (args.length === 1 && (args[0] === '--version' || args[0] === '-v' || args[0] === '-version')) {
      return { executable: exe, args, normalizedCommand: [exe, ...args].join(' ') };
    }
    throw new DevModeStoreError(
      403,
      'RUNTIME_EXEC_RESTRICTED',
      `Direct arbitrary script execution via "${exe}" is restricted in the sandbox; use project.build, project.test, or version checks (${exe} --version).`
    );
  }

  if (exe === 'pwd') {
    return { executable: 'pwd', args: [], normalizedCommand: 'pwd' };
  }

  if (exe === 'ls' || exe === 'wc') {
    for (const a of args) {
      if (!a.startsWith('-')) {
        resolveSafeWorkspacePath(a, { allowEmptyForRoot: true });
      }
    }
    return { executable: exe, args, normalizedCommand: [exe, ...args].join(' ') };
  }

  throw new DevModeStoreError(
    403,
    'COMMAND_NOT_IN_SANDBOX_ALLOWLIST',
    `Command "${exe}" is not in the Restricted Sandbox allowlist. Permitted commands: npm run lint, npm run build, npx tsc --noEmit, npx vite build, git status, git diff, git log, ls, pwd, node --version, ffmpeg -version.`
  );
}

export async function executeSandboxTerminalCommand(params: {
  command: string;
  timeoutMs?: number;
}): Promise<TerminalExecutionOutputRecord> {
  const { executable, args, normalizedCommand } = validateAndResolveSandboxCommand(params.command);
  const timeoutMs = Math.max(2000, Math.min(60_000, Number(params.timeoutMs) || 35_000));
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const terminalRunId = `term_${startedAtMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      cwd: getWorkspaceRootDir(),
      env: buildSanitizedChildEnv(),
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024
    });

    const cleanStdout = redactDetectedSecrets(String(stdout || '')).sanitizedText.slice(0, 16_000);
    const cleanStderr = redactDetectedSecrets(String(stderr || '')).sanitizedText.slice(0, 16_000);

    const record: TerminalExecutionOutputRecord = {
      terminalRunId,
      command: normalizedCommand,
      executable,
      args,
      exitCode: 0,
      status: 'succeeded',
      stdout: cleanStdout,
      stderr: cleanStderr,
      durationMs: Math.max(1, Date.now() - startedAtMs),
      startedAt,
      completedAt: new Date().toISOString()
    };
    recordTerminalRun(record);
    return record;
  } catch (err: any) {
    const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM');
    const exitCode = typeof err?.code === 'number' ? err.code : 1;
    const cleanStdout = redactDetectedSecrets(String(err?.stdout || '')).sanitizedText.slice(0, 16_000);
    const cleanStderr = redactDetectedSecrets(
      String(err?.stderr || err?.message || 'Command execution failed.')
    ).sanitizedText.slice(0, 16_000);

    const record: TerminalExecutionOutputRecord = {
      terminalRunId,
      command: normalizedCommand,
      executable,
      args,
      exitCode,
      status: timedOut ? 'timed-out' : 'failed',
      stdout: cleanStdout,
      stderr: cleanStderr,
      durationMs: Math.max(1, Date.now() - startedAtMs),
      startedAt,
      completedAt: new Date().toISOString()
    };
    recordTerminalRun(record);
    return record;
  }
}

export function getSandboxTerminalOutput(params: {
  terminalRunId?: string;
  tailLines?: number;
}): {
  found: boolean;
  record?: TerminalExecutionOutputRecord;
  recentRuns: Array<{
    terminalRunId: string;
    command: string;
    status: string;
    exitCode: number;
    durationMs: number;
    completedAt: string;
  }>;
} {
  const recentRuns = terminalRunOrder.slice(0, 15).map((id) => {
    const r = terminalOutputRegistry.get(id)!;
    return {
      terminalRunId: r.terminalRunId,
      command: r.command,
      status: r.status,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      completedAt: r.completedAt
    };
  });

  const targetId = params.terminalRunId?.trim() || terminalRunOrder[0];
  if (!targetId || !terminalOutputRegistry.has(targetId)) {
    return {
      found: false,
      recentRuns
    };
  }

  const rawRecord = terminalOutputRegistry.get(targetId)!;
  const tailLines =
    typeof params.tailLines === 'number' && params.tailLines > 0
      ? Math.min(500, Math.floor(params.tailLines))
      : null;

  const record: TerminalExecutionOutputRecord = tailLines
    ? {
        ...rawRecord,
        stdout: rawRecord.stdout.split('\n').slice(-tailLines).join('\n'),
        stderr: rawRecord.stderr.split('\n').slice(-tailLines).join('\n')
      }
    : rawRecord;

  return {
    found: true,
    record,
    recentRuns
  };
}

export async function runWorkspaceProjectBuild(params: {
  mode?: 'typecheck' | 'full-build';
}): Promise<{
  mode: 'typecheck' | 'full-build';
  buildSucceeded: boolean;
  terminalRunId: string;
  durationMs: number;
  diagnostics: Array<{ file: string; line: number; column: number; message: string }>;
  stdout: string;
  stderr: string;
}> {
  const mode = params.mode === 'full-build' ? 'full-build' : 'typecheck';
  const cmd = mode === 'full-build' ? 'npm run build' : 'npx tsc --noEmit';
  const res = await executeSandboxTerminalCommand({
    command: cmd,
    timeoutMs: mode === 'full-build' ? 55_000 : 35_000
  });

  const combined = `${res.stdout}\n${res.stderr}`;
  const diagnostics: Array<{ file: string; line: number; column: number; message: string }> = [];
  for (const line of combined.split('\n')) {
    const m = line.match(/^([^\s(]+)\((\d+),(\d+)\):\s+error\s+TS\d+:\s+(.+)$/);
    if (m) {
      diagnostics.push({
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        message: m[4].trim()
      });
    }
  }

  return {
    mode,
    buildSucceeded: res.exitCode === 0,
    terminalRunId: res.terminalRunId,
    durationMs: res.durationMs,
    diagnostics,
    stdout: res.stdout,
    stderr: res.stderr
  };
}

export async function runWorkspaceProjectTest(params: {
  targetFile?: string;
}): Promise<{
  testSucceeded: boolean;
  terminalRunId: string;
  durationMs: number;
  targetFileVerified: string | null;
  typecheckPassed: boolean;
  diagnostics: Array<{ file: string; line: number; column: number; message: string }>;
  summary: string;
}> {
  let targetFileVerified: string | null = null;
  if (params.targetFile && String(params.targetFile).trim()) {
    const fileInfo = readWorkspaceFile({ path: String(params.targetFile).trim() });
    const syntax = validateCandidateCodeSyntax(fileInfo.path, fileInfo.content);
    if (!syntax.valid) {
      return {
        testSucceeded: false,
        terminalRunId: 'syntax_check_failed',
        durationMs: 5,
        targetFileVerified: fileInfo.path,
        typecheckPassed: false,
        diagnostics: [{ file: fileInfo.path, line: 1, column: 1, message: syntax.error || 'Syntax error' }],
        summary: syntax.error || `Syntax check failed for ${fileInfo.path}`
      };
    }
    targetFileVerified = fileInfo.path;
  }

  const buildCheck = await runWorkspaceProjectBuild({ mode: 'typecheck' });
  return {
    testSucceeded: buildCheck.buildSucceeded,
    terminalRunId: buildCheck.terminalRunId,
    durationMs: buildCheck.durationMs,
    targetFileVerified,
    typecheckPassed: buildCheck.buildSucceeded,
    diagnostics: buildCheck.diagnostics,
    summary: buildCheck.buildSucceeded
      ? `All TypeScript & workspace verification checks passed (${buildCheck.durationMs}ms)${targetFileVerified ? ` including ${targetFileVerified}` : ''}.`
      : `Verification found ${buildCheck.diagnostics.length} TypeScript error(s).`
  };
}
