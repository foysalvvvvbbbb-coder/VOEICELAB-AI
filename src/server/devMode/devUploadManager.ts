import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import zlib from 'zlib';
import { unzipSync } from 'fflate';
import { transform } from 'sucrase';
import type {
  DevUploadedAttachmentSummary,
  DevUploadedFileCategory
} from '../../types/productionDevMode.ts';
import { validateProductionCodeBundle } from '../../utils/productionAiInterpreter.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import { probePersonalCloudHealth } from '../personalCloudStorage.ts';
import { resolveVoiceLabStoragePaths } from '../storagePaths.ts';
import { DevModeStoreError, resolveDevActorKey } from './devModeStore.ts';

const execFileAsync = promisify(execFile);

export const MAX_AGENT_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB per uploaded file
const UPLOAD_RETENTION_TTL_MS = 24 * 60 * 60 * 1000; // 24h automatic cleanup for orphan temp uploads
const SAFE_UPLOAD_ID_REGEX = /^upl_[a-zA-Z0-9_-]{6,64}$/;

export interface StoredDevUploadRecord extends DevUploadedAttachmentSummary {
  actorKey: string;
  relativeDiskPath: string;
}

interface ActorUploadsIndexFile {
  schemaVersion: 1;
  actorKey: string;
  uploads: StoredDevUploadRecord[];
}

const EXTENSION_CATEGORY_MAP: Record<
  string,
  { category: DevUploadedFileCategory; defaultMime: string; maxBytes: number }
> = {
  // 1. Screenshots / Images
  '.png': { category: 'image', defaultMime: 'image/png', maxBytes: 15 * 1024 * 1024 },
  '.jpg': { category: 'image', defaultMime: 'image/jpeg', maxBytes: 15 * 1024 * 1024 },
  '.jpeg': { category: 'image', defaultMime: 'image/jpeg', maxBytes: 15 * 1024 * 1024 },
  '.webp': { category: 'image', defaultMime: 'image/webp', maxBytes: 15 * 1024 * 1024 },
  // 2. Documents & Logs
  '.pdf': { category: 'document', defaultMime: 'application/pdf', maxBytes: 25 * 1024 * 1024 },
  '.txt': { category: 'document', defaultMime: 'text/plain', maxBytes: 10 * 1024 * 1024 },
  '.md': { category: 'document', defaultMime: 'text/markdown', maxBytes: 10 * 1024 * 1024 },
  '.docx': {
    category: 'document',
    defaultMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    maxBytes: 25 * 1024 * 1024
  },
  '.log': { category: 'log', defaultMime: 'text/plain', maxBytes: 15 * 1024 * 1024 },
  // 3. Source Code Files
  '.ts': { category: 'code', defaultMime: 'text/typescript', maxBytes: 5 * 1024 * 1024 },
  '.tsx': { category: 'code', defaultMime: 'text/tsx', maxBytes: 5 * 1024 * 1024 },
  '.js': { category: 'code', defaultMime: 'text/javascript', maxBytes: 5 * 1024 * 1024 },
  '.jsx': { category: 'code', defaultMime: 'text/jsx', maxBytes: 5 * 1024 * 1024 },
  '.json': { category: 'code', defaultMime: 'application/json', maxBytes: 10 * 1024 * 1024 },
  '.css': { category: 'code', defaultMime: 'text/css', maxBytes: 5 * 1024 * 1024 },
  '.html': { category: 'code', defaultMime: 'text/html', maxBytes: 5 * 1024 * 1024 },
  '.py': { category: 'code', defaultMime: 'text/x-python', maxBytes: 5 * 1024 * 1024 },
  // 4. Archives / Project Bundles
  '.zip': { category: 'archive', defaultMime: 'application/zip', maxBytes: 35 * 1024 * 1024 },
  // 5. Audio Files
  '.mp3': { category: 'audio', defaultMime: 'audio/mpeg', maxBytes: 35 * 1024 * 1024 },
  '.wav': { category: 'audio', defaultMime: 'audio/wav', maxBytes: 50 * 1024 * 1024 },
  '.m4a': { category: 'audio', defaultMime: 'audio/mp4', maxBytes: 35 * 1024 * 1024 },
  '.aac': { category: 'audio', defaultMime: 'audio/aac', maxBytes: 35 * 1024 * 1024 },
  '.ogg': { category: 'audio', defaultMime: 'audio/ogg', maxBytes: 35 * 1024 * 1024 },
  '.flac': { category: 'audio', defaultMime: 'audio/flac', maxBytes: 50 * 1024 * 1024 },
  // 6. Short Videos (Note: .webm can be audio or video; refined via ffprobe)
  '.mp4': { category: 'video', defaultMime: 'video/mp4', maxBytes: 50 * 1024 * 1024 },
  '.webm': { category: 'video', defaultMime: 'video/webm', maxBytes: 50 * 1024 * 1024 },
  '.mov': { category: 'video', defaultMime: 'video/quicktime', maxBytes: 50 * 1024 * 1024 }
};

const FORBIDDEN_EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.msi',
  '.apk',
  '.jar',
  '.com',
  '.scr',
  '.pif',
  '.vbs',
  '.ps1',
  '.sh',
  '.elf',
  '.bin'
]);

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Google API Key', regex: /AIzaSy[0-9A-Za-z_-]{33}/g },
  { label: 'OpenAI/Anthropic Key', regex: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}/g },
  { label: 'GitHub PAT', regex: /gh[pousr]_[A-Za-z0-9_]{24,}/g },
  { label: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g }
];

export function redactDetectedSecrets(rawText: string): {
  sanitizedText: string;
  redactedTypes: string[];
} {
  let sanitizedText = rawText;
  const redactedTypes: string[] = [];
  for (const item of SECRET_PATTERNS) {
    if (item.regex.test(sanitizedText)) {
      redactedTypes.push(item.label);
      sanitizedText = sanitizedText.replace(item.regex, `[REDACTED_${item.label.toUpperCase().replace(/[^A-Z0-9]/g, '_')}]`);
    }
    item.regex.lastIndex = 0;
  }
  return { sanitizedText, redactedTypes };
}

export function getAgentUploadsRootDir(): string {
  const paths = resolveVoiceLabStoragePaths();
  const dir = path.join(paths.uploadDir, 'dev_agent_uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getActorUploadDir(actorKey: string): string {
  const root = getAgentUploadsRootDir();
  const actorDir = path.resolve(root, actorKey);
  if (!actorDir.startsWith(path.resolve(root) + path.sep)) {
    throw new DevModeStoreError(400, 'INVALID_ACTOR_DIR', 'Invalid actor upload directory.');
  }
  fs.mkdirSync(actorDir, { recursive: true });
  return actorDir;
}

function getActorIndexFilePath(actorKey: string): string {
  const actorDir = getActorUploadDir(actorKey);
  return path.join(actorDir, 'uploads_index.json');
}

function readActorUploadsIndex(actorKey: string): ActorUploadsIndexFile {
  const file = getActorIndexFilePath(actorKey);
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, actorKey, uploads: [] };
  }
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as ActorUploadsIndexFile;
    if (!parsed || !Array.isArray(parsed.uploads)) {
      return { schemaVersion: 1, actorKey, uploads: [] };
    }
    return parsed;
  } catch {
    return { schemaVersion: 1, actorKey, uploads: [] };
  }
}

function writeActorUploadsIndex(actorKey: string, data: ActorUploadsIndexFile): void {
  const file = getActorIndexFilePath(actorKey);
  const tmpFile = `${file}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, file);
}

function resolveSafeDiskPathForRecord(record: StoredDevUploadRecord): string {
  const actorDir = getActorUploadDir(record.actorKey);
  const fullPath = path.resolve(actorDir, record.relativeDiskPath);
  if (!fullPath.startsWith(path.resolve(actorDir) + path.sep)) {
    throw new DevModeStoreError(403, 'PATH_TRAVERSAL_BLOCKED', 'Upload file path escapes actor directory.');
  }
  return fullPath;
}

function toPublicSummary(record: StoredDevUploadRecord): DevUploadedAttachmentSummary {
  const { actorKey: _a, relativeDiskPath: _r, ...pub } = record;
  return {
    ...pub,
    previewUrl:
      record.category === 'image' || record.category === 'audio' || record.category === 'video'
        ? `/api/production-studio/dev/uploads/${encodeURIComponent(record.uploadId)}/content`
        : undefined
  };
}

export function pruneExpiredAgentUploadsForActor(actorKey: string, nowMs = Date.now()): void {
  const idx = readActorUploadsIndex(actorKey);
  let changed = false;
  const retained: StoredDevUploadRecord[] = [];
  for (const item of idx.uploads) {
    const createdMs = Date.parse(item.createdAt) || nowMs;
    const diskPath = resolveSafeDiskPathForRecord(item);
    const expired = !item.conversationId && nowMs - createdMs > UPLOAD_RETENTION_TTL_MS;
    if (expired || !fs.existsSync(diskPath)) {
      changed = true;
      try {
        if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
      } catch {
        // Ignore cleanup errors
      }
      continue;
    }
    retained.push(item);
  }
  if (changed) {
    writeActorUploadsIndex(actorKey, {
      schemaVersion: 1,
      actorKey,
      uploads: retained
    });
  }
}

async function computeFileSha256AndHeader(filePath: string): Promise<{
  sha256: string;
  header: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const headerChunks: Buffer[] = [];
    let headerBytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      hash.update(buf);
      if (headerBytes < 64) {
        const slice = buf.subarray(0, Math.min(buf.length, 64 - headerBytes));
        headerChunks.push(slice);
        headerBytes += slice.length;
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      resolve({
        sha256: hash.digest('hex'),
        header: Buffer.concat(headerChunks)
      });
    });
  });
}

function assertNotExecutableOrMalwareBinary(header: Buffer, originalName: string, ext: string): void {
  const lowerName = originalName.toLowerCase().trim();
  if (
    FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext) ||
    lowerName === '.env' ||
    (lowerName.startsWith('.env.') && lowerName !== '.env.example') ||
    lowerName.endsWith('.pem') ||
    lowerName.endsWith('.key')
  ) {
    throw new DevModeStoreError(
      400,
      'UNSAFE_FILE_BLOCKED',
      `Security policy blocked "${originalName}": executable binaries and private key/.env files cannot be uploaded.`
    );
  }

  // Check PE/MZ (Windows executable), ELF (Linux binary), Mach-O
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) {
    throw new DevModeStoreError(
      400,
      'EXECUTABLE_BINARY_BLOCKED',
      `Blocked "${originalName}": file header matches a Windows PE/MZ executable binary.`
    );
  }
  if (
    header.length >= 4 &&
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    throw new DevModeStoreError(
      400,
      'EXECUTABLE_BINARY_BLOCKED',
      `Blocked "${originalName}": file header matches an ELF executable binary.`
    );
  }
}

function verifyMagicSignatureForExtension(header: Buffer, ext: string, originalName: string): void {
  if (ext === '.png') {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (header.length < 8 || !header.subarray(0, 8).equals(pngSig)) {
      throw new DevModeStoreError(400, 'INVALID_IMAGE_HEADER', `"${originalName}" is not a valid PNG image.`);
    }
  } else if (ext === '.jpg' || ext === '.jpeg') {
    if (header.length < 3 || header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff) {
      throw new DevModeStoreError(400, 'INVALID_IMAGE_HEADER', `"${originalName}" is not a valid JPEG image.`);
    }
  } else if (ext === '.webp') {
    if (
      header.length < 12 ||
      header.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      header.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new DevModeStoreError(400, 'INVALID_IMAGE_HEADER', `"${originalName}" is not a valid WEBP image.`);
    }
  } else if (ext === '.pdf') {
    if (header.length < 5 || header.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new DevModeStoreError(400, 'INVALID_PDF_HEADER', `"${originalName}" does not have a valid %PDF- header.`);
    }
  } else if (ext === '.zip' || ext === '.docx') {
    if (header.length < 4 || header[0] !== 0x50 || header[1] !== 0x4b) {
      throw new DevModeStoreError(
        400,
        'INVALID_ARCHIVE_HEADER',
        `"${originalName}" is not a valid PKZIP/${ext.toUpperCase()} archive.`
      );
    }
  }
}

function parseImageDimensionsFromBuffer(buf: Buffer, ext: string): { width?: number; height?: number } {
  try {
    if (ext === '.png' && buf.length >= 24) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20)
      };
    }
    if ((ext === '.jpg' || ext === '.jpeg') && buf.length > 4) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buf[offset + 1];
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3
        ) {
          return {
            height: buf.readUInt16BE(offset + 5),
            width: buf.readUInt16BE(offset + 7)
          };
        }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
    if (ext === '.webp' && buf.length >= 30) {
      const chunkType = buf.subarray(12, 16).toString('ascii');
      if (chunkType === 'VP8 ' && buf.length >= 30) {
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff
        };
      }
      if (chunkType === 'VP8L' && buf.length >= 25) {
        const b0 = buf[21];
        const b1 = buf[22];
        const b2 = buf[23];
        const b3 = buf[24];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
    }
  } catch {
    // Ignore header parse error
  }
  return {};
}

async function runFfprobeMediaInspection(filePath: string): Promise<{
  formatName?: string;
  durationSec?: number;
  bitRate?: number;
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  videoCodec?: string;
  width?: number;
  height?: number;
  fps?: number;
}> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 12_000 }
  );
  const parsed = JSON.parse(stdout || '{}');
  const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
  );

  let fps: number | undefined;
  if (videoStream?.r_frame_rate && typeof videoStream.r_frame_rate === 'string') {
    const parts = videoStream.r_frame_rate.split('/');
    if (parts.length === 2 && Number(parts[1]) > 0) {
      fps = Math.round((Number(parts[0]) / Number(parts[1])) * 100) / 100;
    }
  }

  return {
    formatName: parsed.format?.format_name,
    durationSec: parsed.format?.duration ? Number(Number(parsed.format.duration).toFixed(2)) : undefined,
    bitRate: parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : undefined,
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
    audioCodec: audioStream?.codec_name,
    sampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : undefined,
    channels: audioStream?.channels ? Number(audioStream.channels) : undefined,
    videoCodec: videoStream?.codec_name,
    width: videoStream?.width ? Number(videoStream.width) : undefined,
    height: videoStream?.height ? Number(videoStream.height) : undefined,
    fps
  };
}

async function runFfmpegAudioSignalStats(filePath: string): Promise<{
  meanVolumeDb?: number;
  maxVolumeDb?: number;
  silencePeriodsCount: number;
}> {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        filePath,
        '-af',
        'volumedetect,silencedetect=noise=-35dB:d=0.4',
        '-f',
        'null',
        '-'
      ],
      { timeout: 15_000 }
    );
    const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
    const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
    const silenceMatches = stderr.match(/silence_start:/g);
    return {
      meanVolumeDb: meanMatch ? Number(meanMatch[1]) : undefined,
      maxVolumeDb: maxMatch ? Number(maxMatch[1]) : undefined,
      silencePeriodsCount: silenceMatches ? silenceMatches.length : 0
    };
  } catch {
    return { silencePeriodsCount: 0 };
  }
}

function extractTextFromDocxBuffer(buf: Buffer): {
  text: string;
  paragraphCount: number;
} {
  const entries = unzipSync(new Uint8Array(buf));
  const docXmlBytes = entries['word/document.xml'];
  if (!docXmlBytes) {
    throw new Error('DOCX archive is missing word/document.xml.');
  }
  const xml = Buffer.from(docXmlBytes).toString('utf8');
  const paragraphs = xml
    .split(/<\/w:p>/i)
    .map((p) =>
      p
        .replace(/<w:tab[^>]*\/>/gi, '\t')
        .replace(/<w:br[^>]*\/>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .trim()
    )
    .filter(Boolean);
  return {
    text: paragraphs.join('\n\n'),
    paragraphCount: paragraphs.length
  };
}

function extractTextFromPdfBuffer(buf: Buffer): {
  text: string;
  pageCount: number;
  note?: string;
} {
  const rawLatin = buf.toString('latin1');
  const pageMatches = rawLatin.match(/\/Type\s*\/Page\b/g);
  const pageCount = pageMatches ? pageMatches.length : 1;

  const extractedFragments: string[] = [];

  const collectTextOperators = (content: string) => {
    const literalRegex = /\((?:\\.|[^\\()])*\)\s*(?:Tj|')/g;
    let m: RegExpExecArray | null;
    while ((m = literalRegex.exec(content)) !== null) {
      const inner = m[0]
        .replace(/\)\s*(?:Tj|')$/, '')
        .slice(1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\');
      if (inner.trim()) extractedFragments.push(inner.trim());
    }

    const tjArrayRegex = /\[((?:\\.|[^[\]])*)\]\s*TJ/g;
    while ((m = tjArrayRegex.exec(content)) !== null) {
      const arrBody = m[1];
      const strParts = arrBody.match(/\((?:\\.|[^\\()])*\)/g);
      if (strParts) {
        const joined = strParts
          .map((s) =>
            s
              .slice(1, -1)
              .replace(/\\\(/g, '(')
              .replace(/\\\)/g, ')')
              .replace(/\\\\/g, '\\')
          )
          .join('');
        if (joined.trim()) extractedFragments.push(joined.trim());
      }
    }
  };

  collectTextOperators(rawLatin);

  // Also decompress FlateDecode streams
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamRegex.exec(rawLatin)) !== null) {
    try {
      const compressed = Buffer.from(sm[1], 'latin1');
      const inflated = zlib.inflateSync(compressed).toString('latin1');
      collectTextOperators(inflated);
    } catch {
      // Non-Flate or image stream
    }
  }

  const uniqueText = extractedFragments.join(' ').replace(/\s+/g, ' ').trim();
  if (!uniqueText) {
    return {
      text: '',
      pageCount,
      note: 'PDF contains scanned images or custom font glyph streams without embedded plain-text operators.'
    };
  }
  return {
    text: uniqueText,
    pageCount
  };
}

function inspectZipArchiveSafely(buf: Buffer): {
  totalEntries: number;
  totalUncompressedBytes: number;
  hasPathTraversalAttempt: boolean;
  blockedEntries: string[];
  files: Array<{ path: string; sizeBytes: number; isTextSampleAvailable: boolean }>;
  extractedTextSamples: Record<string, string>;
} {
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(new Uint8Array(buf));
  } catch (err: any) {
    throw new DevModeStoreError(
      400,
      'CORRUPT_ZIP_ARCHIVE',
      `Failed to read ZIP archive: ${err?.message || 'corrupt archive'}`
    );
  }

  const entries = Object.entries(unzipped);
  if (entries.length > 400) {
    throw new DevModeStoreError(
      400,
      'ZIP_TOO_MANY_ENTRIES',
      `ZIP archive contains ${entries.length} entries (maximum allowed is 400).`
    );
  }

  let totalUncompressedBytes = 0;
  let hasPathTraversalAttempt = false;
  const blockedEntries: string[] = [];
  const files: Array<{ path: string; sizeBytes: number; isTextSampleAvailable: boolean }> = [];
  const extractedTextSamples: Record<string, string> = {};

  for (const [entryPath, bytes] of entries) {
    totalUncompressedBytes += bytes.byteLength;
    if (totalUncompressedBytes > 80 * 1024 * 1024) {
      throw new DevModeStoreError(
        413,
        'ZIP_BOMB_DETECTED',
        'ZIP archive uncompressed size exceeds the 80 MB safety threshold.'
      );
    }

    const normalized = entryPath.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      normalized.includes('../') ||
      normalized.includes('/..') ||
      normalized === '..'
    ) {
      hasPathTraversalAttempt = true;
      blockedEntries.push(entryPath);
      continue;
    }

    if (normalized.endsWith('/')) continue;

    const ext = path.extname(normalized).toLowerCase();
    if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext)) {
      blockedEntries.push(entryPath);
      continue;
    }

    const isReadableText = [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.json',
      '.css',
      '.html',
      '.md',
      '.txt',
      '.py',
      '.yml',
      '.yaml',
      '.srt'
    ].includes(ext);

    const canSample =
      isReadableText &&
      bytes.byteLength <= 128 * 1024 &&
      Object.keys(extractedTextSamples).length < 15;

    if (canSample) {
      const rawStr = Buffer.from(bytes).toString('utf8');
      const { sanitizedText } = redactDetectedSecrets(rawStr);
      extractedTextSamples[normalized] = sanitizedText.slice(0, 6000);
    }

    files.push({
      path: normalized,
      sizeBytes: bytes.byteLength,
      isTextSampleAvailable: canSample
    });
  }

  if (hasPathTraversalAttempt) {
    throw new DevModeStoreError(
      400,
      'ZIP_PATH_TRAVERSAL_BLOCKED',
      `Blocked ZIP archive containing path traversal entries (${blockedEntries.join(', ')}).`
    );
  }

  return {
    totalEntries: files.length,
    totalUncompressedBytes,
    hasPathTraversalAttempt,
    blockedEntries,
    files,
    extractedTextSamples
  };
}

export async function registerStreamedAgentUploadForActor(params: {
  actor: CallerActorContext;
  tempDiskPath: string;
  originalName: string;
  declaredMimeType: string;
  sizeBytes: number;
  conversationId?: string | null;
}): Promise<DevUploadedAttachmentSummary> {
  const actorKey = resolveDevActorKey(params.actor);
  pruneExpiredAgentUploadsForActor(actorKey);

  const rawOriginalName = String(params.originalName || 'upload').trim();
  const safeBaseName = path
    .basename(rawOriginalName)
    .replace(/[^\w.\-() ]+/g, '_')
    .slice(0, 120);
  const ext = path.extname(safeBaseName).toLowerCase();

  try {
    const { sha256, header } = await computeFileSha256AndHeader(params.tempDiskPath);
    assertNotExecutableOrMalwareBinary(header, rawOriginalName, ext);

    const spec = EXTENSION_CATEGORY_MAP[ext];
    if (!spec) {
      throw new DevModeStoreError(
        400,
        'UNSUPPORTED_FILE_FORMAT',
        `Unsupported file format "${ext || rawOriginalName}". Supported formats: PNG, JPG, JPEG, WEBP, PDF, TXT, MD, DOCX, LOG, TS, TSX, JS, JSX, JSON, CSS, HTML, PY, ZIP, MP3, WAV, M4A, AAC, OGG, FLAC, WEBM, MP4, MOV.`
      );
    }

    if (params.sizeBytes <= 0) {
      throw new DevModeStoreError(400, 'EMPTY_FILE', `Uploaded file "${rawOriginalName}" is empty (0 bytes).`);
    }
    if (params.sizeBytes > spec.maxBytes) {
      throw new DevModeStoreError(
        413,
        'FILE_SIZE_LIMIT_EXCEEDED',
        `File "${rawOriginalName}" (${(params.sizeBytes / (1024 * 1024)).toFixed(2)} MB) exceeds the ${(spec.maxBytes / (1024 * 1024)).toFixed(0)} MB limit for ${spec.category} files.`
      );
    }

    verifyMagicSignatureForExtension(header, ext, rawOriginalName);

    let category: DevUploadedFileCategory = spec.category;
    if (
      (ext === '.txt' || ext === '.md') &&
      /(error|log|trace|crash|diagnostic)/i.test(safeBaseName)
    ) {
      category = 'log';
    }

    let metadata: Record<string, unknown> = {};
    let analysisSummary = '';

    if (category === 'image') {
      const headBuf = fs.readFileSync(params.tempDiskPath, {
        flag: 'r'
      }).subarray(0, 65536);
      const dims = parseImageDimensionsFromBuffer(headBuf, ext);
      metadata = {
        width: dims.width || null,
        height: dims.height || null,
        format: ext.slice(1).toUpperCase()
      };
      analysisSummary = `Screenshot/Image (${metadata.format}${dims.width && dims.height ? `, ${dims.width}×${dims.height}px` : ''}, ${(params.sizeBytes / 1024).toFixed(1)} KB) ready for visual inspection.`;
    } else if (category === 'code' || category === 'log' || (category === 'document' && (ext === '.txt' || ext === '.md'))) {
      const rawText = fs.readFileSync(params.tempDiskPath, 'utf8');
      const { sanitizedText, redactedTypes } = redactDetectedSecrets(rawText);
      const lines = sanitizedText.replace(/\r\n/g, '\n').split('\n');
      metadata = {
        lineCount: lines.length,
        charCount: sanitizedText.length,
        redactedSecrets: redactedTypes
      };
      analysisSummary = `${category.toUpperCase()} file (${lines.length} lines, ${sanitizedText.length} chars${redactedTypes.length ? `, auto-redacted: ${redactedTypes.join(', ')}` : ''}).`;
    } else if (category === 'document' && ext === '.docx') {
      const buf = fs.readFileSync(params.tempDiskPath);
      const docxInfo = extractTextFromDocxBuffer(buf);
      metadata = {
        paragraphCount: docxInfo.paragraphCount,
        charCount: docxInfo.text.length
      };
      analysisSummary = `DOCX document (${docxInfo.paragraphCount} paragraphs, ${docxInfo.text.length} extracted chars).`;
    } else if (category === 'document' && ext === '.pdf') {
      const buf = fs.readFileSync(params.tempDiskPath);
      const pdfInfo = extractTextFromPdfBuffer(buf);
      metadata = {
        pageCount: pdfInfo.pageCount,
        extractedCharCount: pdfInfo.text.length,
        note: pdfInfo.note || null
      };
      analysisSummary = `PDF document (${pdfInfo.pageCount} page(s), ${pdfInfo.text.length} extracted text chars).`;
    } else if (category === 'archive') {
      const buf = fs.readFileSync(params.tempDiskPath);
      const zipInfo = inspectZipArchiveSafely(buf);
      metadata = {
        totalEntries: zipInfo.totalEntries,
        totalUncompressedBytes: zipInfo.totalUncompressedBytes,
        sampleFiles: zipInfo.files.slice(0, 25).map((f) => f.path)
      };
      analysisSummary = `ZIP archive verified (0 path traversal issues, ${zipInfo.totalEntries} files, ${(zipInfo.totalUncompressedBytes / 1024).toFixed(1)} KB uncompressed).`;
    } else if (category === 'audio' || category === 'video') {
      const mediaInfo = await runFfprobeMediaInspection(params.tempDiskPath);
      if (!mediaInfo.hasAudio && !mediaInfo.hasVideo) {
        throw new DevModeStoreError(
          400,
          'INVALID_MEDIA_FILE',
          `FFprobe could not detect any valid audio or video streams in "${rawOriginalName}".`
        );
      }
      if (ext === '.webm' && !mediaInfo.hasVideo && mediaInfo.hasAudio) {
        category = 'audio';
      }
      metadata = { ...mediaInfo };
      analysisSummary =
        category === 'video'
          ? `Video (${mediaInfo.width || '?'}×${mediaInfo.height || '?'}px, ${mediaInfo.durationSec ?? '?'}s, codec: ${mediaInfo.videoCodec || 'unknown'}${mediaInfo.hasAudio ? ` + audio: ${mediaInfo.audioCodec}` : ', no audio track'}).`
          : `Audio (${mediaInfo.durationSec ?? '?'}s, codec: ${mediaInfo.audioCodec || 'unknown'}, ${mediaInfo.sampleRate || '?'} Hz, ${mediaInfo.channels || '?'} ch).`;
    }

    const uploadId = `upl_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const actorDir = getActorUploadDir(actorKey);
    const storedFileName = `${uploadId}${ext}`;
    const finalDiskPath = path.join(actorDir, storedFileName);
    try {
      fs.renameSync(params.tempDiskPath, finalDiskPath);
    } catch (renameErr: any) {
      if (renameErr?.code === 'EXDEV') {
        fs.copyFileSync(params.tempDiskPath, finalDiskPath);
        fs.unlinkSync(params.tempDiskPath);
      } else {
        throw renameErr;
      }
    }

    const cloudStatus = await probePersonalCloudHealth().catch(() => null);
    const storageBackend: DevUploadedAttachmentSummary['storageBackend'] =
      cloudStatus?.configured && cloudStatus?.reachable
        ? 'local-with-personal-cloud'
        : 'local-persistent';

    const record: StoredDevUploadRecord = {
      uploadId,
      actorKey,
      conversationId: params.conversationId || null,
      originalName: rawOriginalName,
      safeName: safeBaseName,
      extension: ext,
      mimeType: spec.defaultMime,
      category,
      sizeBytes: params.sizeBytes,
      sha256,
      status: 'ready',
      analysisSummary,
      metadata,
      storageBackend,
      relativeDiskPath: storedFileName,
      createdAt: new Date().toISOString()
    };

    const idx = readActorUploadsIndex(actorKey);
    idx.uploads.unshift(record);
    writeActorUploadsIndex(actorKey, idx);

    return toPublicSummary(record);
  } catch (err) {
    try {
      if (fs.existsSync(params.tempDiskPath)) {
        fs.unlinkSync(params.tempDiskPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function listAgentUploadsForActor(
  actor: CallerActorContext,
  conversationId?: string | null
): DevUploadedAttachmentSummary[] {
  const actorKey = resolveDevActorKey(actor);
  pruneExpiredAgentUploadsForActor(actorKey);
  const idx = readActorUploadsIndex(actorKey);
  return idx.uploads
    .filter((u) => !conversationId || !u.conversationId || u.conversationId === conversationId)
    .map(toPublicSummary);
}

export function getStoredAgentUploadForActor(
  actor: CallerActorContext,
  uploadId: string
): { record: StoredDevUploadRecord; diskPath: string } {
  const cleanId = String(uploadId || '').trim();
  if (!SAFE_UPLOAD_ID_REGEX.test(cleanId)) {
    throw new DevModeStoreError(400, 'INVALID_UPLOAD_ID', `Invalid uploadId "${cleanId}".`);
  }
  const actorKey = resolveDevActorKey(actor);
  const idx = readActorUploadsIndex(actorKey);
  const record = idx.uploads.find((u) => u.uploadId === cleanId);
  if (!record) {
    throw new DevModeStoreError(
      404,
      'UPLOAD_NOT_FOUND',
      `Uploaded attachment "${cleanId}" was not found or belongs to another user.`
    );
  }
  const diskPath = resolveSafeDiskPathForRecord(record);
  if (!fs.existsSync(diskPath)) {
    throw new DevModeStoreError(
      404,
      'UPLOAD_FILE_MISSING',
      `Uploaded attachment "${cleanId}" is no longer available on disk.`
    );
  }
  return { record, diskPath };
}

export function bindUploadsToConversationForActor(
  actor: CallerActorContext,
  uploadIds: string[],
  conversationId: string
): DevUploadedAttachmentSummary[] {
  if (!Array.isArray(uploadIds) || uploadIds.length === 0) return [];
  const actorKey = resolveDevActorKey(actor);
  const idx = readActorUploadsIndex(actorKey);
  const bound: DevUploadedAttachmentSummary[] = [];
  let changed = false;

  for (const rawId of uploadIds) {
    const cleanId = String(rawId || '').trim();
    const found = idx.uploads.find((u) => u.uploadId === cleanId);
    if (found) {
      if (found.conversationId !== conversationId) {
        found.conversationId = conversationId;
        changed = true;
      }
      bound.push(toPublicSummary(found));
    }
  }
  if (changed) {
    writeActorUploadsIndex(actorKey, idx);
  }
  return bound;
}

export function deleteAgentUploadForActor(
  actor: CallerActorContext,
  uploadId: string
): { deleted: boolean; uploadId: string } {
  const cleanId = String(uploadId || '').trim();
  if (!SAFE_UPLOAD_ID_REGEX.test(cleanId)) {
    throw new DevModeStoreError(400, 'INVALID_UPLOAD_ID', `Invalid uploadId "${cleanId}".`);
  }
  const actorKey = resolveDevActorKey(actor);
  const idx = readActorUploadsIndex(actorKey);
  const targetIdx = idx.uploads.findIndex((u) => u.uploadId === cleanId);
  if (targetIdx === -1) {
    throw new DevModeStoreError(404, 'UPLOAD_NOT_FOUND', `Upload "${cleanId}" not found.`);
  }
  const [removed] = idx.uploads.splice(targetIdx, 1);
  writeActorUploadsIndex(actorKey, idx);
  try {
    const diskPath = resolveSafeDiskPathForRecord(removed);
    if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
  } catch {
    // Ignore file unlink error
  }
  return { deleted: true, uploadId: cleanId };
}

// ============================================================================
// Deep Real Analysis Functions Invoked by the 7 Agent Upload Tools
// ============================================================================

export async function inspectUploadedImageForActor(
  actor: CallerActorContext,
  uploadId: string
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  if (record.category !== 'image') {
    throw new DevModeStoreError(
      400,
      'WRONG_UPLOAD_CATEGORY',
      `File "${record.originalName}" is a ${record.category}, not an image.`
    );
  }
  const buf = fs.readFileSync(diskPath);
  const dims = parseImageDimensionsFromBuffer(buf.subarray(0, 65536), record.extension);
  let meanLuminance: number | null = null;
  let aspectRatioLabel = 'unknown';

  if (dims.width && dims.height && dims.height > 0) {
    const ratio = dims.width / dims.height;
    aspectRatioLabel =
      Math.abs(ratio - 16 / 9) < 0.08
        ? '16:9 (Landscape/Desktop)'
        : Math.abs(ratio - 9 / 16) < 0.08
          ? '9:16 (Mobile Portrait)'
          : Math.abs(ratio - 1) < 0.05
            ? '1:1 (Square)'
            : `${dims.width}:${dims.height} (${ratio.toFixed(2)})`;
  }

  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-i', diskPath, '-vf', 'signalstats', '-f', 'null', '-'],
      { timeout: 8000 }
    );
    const yavgMatch = stderr.match(/YAVG:\s*([\d.]+)/);
    if (yavgMatch) {
      meanLuminance = Number(yavgMatch[1]);
    }
  } catch {
    // Optional signalstats
  }

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    fileReceived: true,
    analysisSucceeded: true,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    dimensions: {
      width: dims.width || null,
      height: dims.height || null,
      aspectRatio: aspectRatioLabel
    },
    meanLuminance,
    multimodalAttachedToVisionModel: true,
    note: 'Full screenshot image is also attached as a multimodal image part to the LLM request when the active provider/model supports vision.'
  };
}

export async function analyzeUploadedDocumentForActor(
  actor: CallerActorContext,
  uploadId: string,
  options: { maxChars?: number } = {}
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  const maxChars = Math.max(500, Math.min(24_000, Number(options.maxChars) || 14_000));
  const buf = fs.readFileSync(diskPath);

  if (record.extension === '.pdf') {
    const pdfRes = extractTextFromPdfBuffer(buf);
    const { sanitizedText, redactedTypes } = redactDetectedSecrets(pdfRes.text);
    return {
      uploadId: record.uploadId,
      fileName: record.originalName,
      fileType: record.mimeType,
      fileReceived: true,
      analysisSucceeded: sanitizedText.length > 0,
      pageCount: pdfRes.pageCount,
      extractedChars: sanitizedText.length,
      redactedSecrets: redactedTypes,
      note: pdfRes.note || null,
      contentSlice: sanitizedText.slice(0, maxChars),
      truncated: sanitizedText.length > maxChars
    };
  }

  if (record.extension === '.docx') {
    const docxRes = extractTextFromDocxBuffer(buf);
    const { sanitizedText, redactedTypes } = redactDetectedSecrets(docxRes.text);
    return {
      uploadId: record.uploadId,
      fileName: record.originalName,
      fileType: record.mimeType,
      fileReceived: true,
      analysisSucceeded: true,
      paragraphCount: docxRes.paragraphCount,
      extractedChars: sanitizedText.length,
      redactedSecrets: redactedTypes,
      contentSlice: sanitizedText.slice(0, maxChars),
      truncated: sanitizedText.length > maxChars
    };
  }

  const rawText = buf.toString('utf8');
  const { sanitizedText, redactedTypes } = redactDetectedSecrets(rawText);
  const lines = sanitizedText.replace(/\r\n/g, '\n').split('\n');
  const headings = lines.filter((l) => /^#{1,4}\s+\S/.test(l.trim())).slice(0, 30);

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    fileReceived: true,
    analysisSucceeded: true,
    lineCount: lines.length,
    charCount: sanitizedText.length,
    headings,
    redactedSecrets: redactedTypes,
    contentSlice: sanitizedText.slice(0, maxChars),
    truncated: sanitizedText.length > maxChars
  };
}

export async function inspectUploadedCodeForActor(
  actor: CallerActorContext,
  uploadId: string,
  options: { startLine?: number; endLine?: number } = {}
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  const rawText = fs.readFileSync(diskPath, 'utf8');
  const { sanitizedText, redactedTypes } = redactDetectedSecrets(rawText);
  const allLines = sanitizedText.replace(/\r\n/g, '\n').split('\n');

  const startLine = Math.max(1, Math.min(allLines.length, Number(options.startLine) || 1));
  const endLine = Math.max(
    startLine,
    Math.min(allLines.length, Number(options.endLine) || Math.min(allLines.length, startLine + 350))
  );

  const diagnostics: Array<{ line?: number; severity: 'error' | 'warning'; message: string }> = [];
  const ext = record.extension;

  if (ext === '.json') {
    try {
      JSON.parse(rawText);
    } catch (err: any) {
      diagnostics.push({
        severity: 'error',
        message: `JSON syntax error: ${err?.message || 'Invalid JSON'}`
      });
    }
  } else if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
    try {
      transform(rawText, {
        transforms: ['typescript', 'jsx'],
        jsxRuntime: 'automatic',
        production: true
      });
    } catch (err: any) {
      diagnostics.push({
        line: err?.loc?.line,
        severity: 'error',
        message: `TypeScript/JSX compiler syntax error: ${err?.message || 'Transform failed'}`
      });
    }
    const studioReport = validateProductionCodeBundle({
      entryMode: 'react',
      reactCode: rawText,
      htmlCode: '',
      cssCode: '',
      jsCode: ''
    });
    for (const issue of studioReport.issues) {
      diagnostics.push({
        line: issue.line,
        severity: issue.severity === 'error' ? 'error' : 'warning',
        message: `[${issue.code}] ${issue.message}`
      });
    }
  } else if (ext === '.py') {
    try {
      await execFileAsync(
        'python3',
        ['-m', 'py_compile', diskPath],
        { timeout: 6000 }
      );
    } catch (err: any) {
      diagnostics.push({
        severity: 'error',
        message: `Python syntax error: ${String(err?.stderr || err?.message || '').trim()}`
      });
    }
  }

  const imports = allLines
    .filter((l) => /^\s*(import\s+|from\s+\S+\s+import\s+|const\s+\S+\s*=\s*require\()/.test(l))
    .slice(0, 40);

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    extension: ext,
    fileReceived: true,
    analysisSucceeded: true,
    totalLines: allLines.length,
    startLine,
    endLine,
    imports,
    redactedSecrets: redactedTypes,
    diagnosticsCount: diagnostics.length,
    diagnostics,
    codeSlice: allLines.slice(startLine - 1, endLine).join('\n')
  };
}

export async function analyzeUploadedAudioForActor(
  actor: CallerActorContext,
  uploadId: string
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  if (record.category !== 'audio' && record.category !== 'video') {
    throw new DevModeStoreError(
      400,
      'WRONG_UPLOAD_CATEGORY',
      `File "${record.originalName}" is not an audio file.`
    );
  }
  const probe = await runFfprobeMediaInspection(diskPath);
  const stats = await runFfmpegAudioSignalStats(diskPath);

  const issues: string[] = [];
  if (!probe.hasAudio) {
    issues.push('No valid audio stream detected in file.');
  }
  if (typeof stats.maxVolumeDb === 'number' && stats.maxVolumeDb >= -0.1) {
    issues.push(`Potential audio clipping detected (peak max_volume: ${stats.maxVolumeDb} dB).`);
  }
  if (typeof stats.meanVolumeDb === 'number' && stats.meanVolumeDb < -42) {
    issues.push(`Very low average audio level (mean_volume: ${stats.meanVolumeDb} dB).`);
  }

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    fileReceived: true,
    analysisSucceeded: probe.hasAudio,
    durationSec: probe.durationSec ?? null,
    audioCodec: probe.audioCodec || null,
    sampleRateHz: probe.sampleRate || null,
    channels: probe.channels || null,
    bitRateBps: probe.bitRate || null,
    signalStats: stats,
    detectedAudioIssues: issues
  };
}

export async function analyzeUploadedVideoForActor(
  actor: CallerActorContext,
  uploadId: string
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  if (record.category !== 'video') {
    throw new DevModeStoreError(
      400,
      'WRONG_UPLOAD_CATEGORY',
      `File "${record.originalName}" is a ${record.category}, not a video.`
    );
  }
  const probe = await runFfprobeMediaInspection(diskPath);
  const audioStats = probe.hasAudio
    ? await runFfmpegAudioSignalStats(diskPath)
    : { silencePeriodsCount: 0 };

  let keyframeExtracted = false;
  let keyframeWidth: number | undefined;
  let keyframeHeight: number | undefined;

  if (probe.hasVideo) {
    const actorDir = getActorUploadDir(record.actorKey);
    const framePath = path.join(actorDir, `${record.uploadId}_frame.jpg`);
    try {
      const seekSec = probe.durationSec && probe.durationSec > 1 ? '0.5' : '0';
      await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-y', '-ss', seekSec, '-i', diskPath, '-frames:v', '1', '-q:v', '4', framePath],
        { timeout: 12_000 }
      );
      if (fs.existsSync(framePath)) {
        keyframeExtracted = true;
        const frameBuf = fs.readFileSync(framePath);
        const dims = parseImageDimensionsFromBuffer(frameBuf, '.jpg');
        keyframeWidth = dims.width;
        keyframeHeight = dims.height;
      }
    } catch {
      // Frame extraction optional
    }
  }

  const issues: string[] = [];
  if (!probe.hasVideo) {
    issues.push('No video stream found in container.');
  }
  if (!probe.hasAudio) {
    issues.push('Video does not contain an audio track (silent video).');
  }
  if (probe.durationSec && probe.durationSec > 300) {
    issues.push(`Video duration (${probe.durationSec}s) exceeds short-video threshold (300s).`);
  }

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    fileReceived: true,
    analysisSucceeded: probe.hasVideo,
    durationSec: probe.durationSec ?? null,
    videoCodec: probe.videoCodec || null,
    width: probe.width || null,
    height: probe.height || null,
    fps: probe.fps || null,
    hasAudioTrack: probe.hasAudio,
    audioCodec: probe.audioCodec || null,
    audioSignalStats: probe.hasAudio ? audioStats : null,
    keyframeExtracted,
    keyframeDimensions: keyframeExtracted ? { width: keyframeWidth, height: keyframeHeight } : null,
    detectedVideoIssues: issues
  };
}

export async function inspectUploadedArchiveForActor(
  actor: CallerActorContext,
  uploadId: string,
  options: { targetEntryPath?: string } = {}
): Promise<Record<string, unknown>> {
  const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
  if (record.category !== 'archive') {
    throw new DevModeStoreError(
      400,
      'WRONG_UPLOAD_CATEGORY',
      `File "${record.originalName}" is not a ZIP archive.`
    );
  }
  const buf = fs.readFileSync(diskPath);
  const info = inspectZipArchiveSafely(buf);

  let specificFileContent: string | null = null;
  if (options.targetEntryPath) {
    const cleanTarget = String(options.targetEntryPath).replace(/^\/+/, '');
    if (cleanTarget.includes('..')) {
      throw new DevModeStoreError(400, 'PATH_TRAVERSAL_BLOCKED', 'Path traversal blocked.');
    }
    const unzipped = unzipSync(new Uint8Array(buf));
    const entryBytes = unzipped[cleanTarget];
    if (entryBytes) {
      const rawStr = Buffer.from(entryBytes).toString('utf8');
      specificFileContent = redactDetectedSecrets(rawStr).sanitizedText.slice(0, 14_000);
    }
  }

  return {
    uploadId: record.uploadId,
    fileName: record.originalName,
    fileType: record.mimeType,
    fileReceived: true,
    analysisSucceeded: true,
    totalFiles: info.totalEntries,
    totalUncompressedBytes: info.totalUncompressedBytes,
    pathTraversalVerifiedClean: !info.hasPathTraversalAttempt,
    blockedUnsafeEntries: info.blockedEntries,
    files: info.files.slice(0, 120),
    extractedTextSamples: info.extractedTextSamples,
    specificFileContent
  };
}

export async function analyzeErrorLogsForActor(
  actor: CallerActorContext,
  params: { uploadId?: string; rawLogText?: string }
): Promise<Record<string, unknown>> {
  let rawText = '';
  let fileName = 'inline-error-log.txt';
  let fileType = 'text/plain';

  if (params.uploadId) {
    const { record, diskPath } = getStoredAgentUploadForActor(actor, params.uploadId);
    fileName = record.originalName;
    fileType = record.mimeType;
    rawText = fs.readFileSync(diskPath, 'utf8');
  } else if (typeof params.rawLogText === 'string' && params.rawLogText.trim()) {
    rawText = params.rawLogText;
  } else {
    throw new DevModeStoreError(
      400,
      'MISSING_LOG_INPUT',
      'Provide either uploadId of an uploaded log/text file or rawLogText.'
    );
  }

  const { sanitizedText, redactedTypes } = redactDetectedSecrets(rawText);
  const lines = sanitizedText.replace(/\r\n/g, '\n').split('\n');

  const errorLines: Array<{ lineNumber: number; text: string }> = [];
  const stackFrames: Array<{ file: string; line: number; column?: number }> = [];
  const referencedSourceFiles = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/(error|exception|fail|fatal|uncaught|typeerror|referenceerror|syntaxerror|err_)/i.test(line)) {
      if (errorLines.length < 40) {
        errorLines.push({ lineNumber: i + 1, text: line.trim().slice(0, 300) });
      }
    }
    const frameMatch = line.match(
      /(?:at\s+.*?\(?|\b)((?:src\/|server\.ts)[^\s:()]+):(\d+)(?::(\d+))?/
    );
    if (frameMatch) {
      const file = frameMatch[1];
      const ln = Number(frameMatch[2]);
      const col = frameMatch[3] ? Number(frameMatch[3]) : undefined;
      referencedSourceFiles.add(file);
      if (stackFrames.length < 25) {
        stackFrames.push({ file, line: ln, column: col });
      }
    }
  }

  return {
    uploadId: params.uploadId || null,
    fileName,
    fileType,
    fileReceived: true,
    analysisSucceeded: true,
    totalLines: lines.length,
    errorCountDetected: errorLines.length,
    errorLines,
    stackFrames,
    referencedSourceFiles: Array.from(referencedSourceFiles),
    redactedSecrets: redactedTypes,
    logPreviewSlice: sanitizedText.slice(0, 10_000)
  };
}

export function loadMultimodalImageAttachmentsForActor(
  actor: CallerActorContext,
  uploadIds: string[]
): Array<{
  uploadId: string;
  fileName: string;
  mimeType: string;
  base64Data: string;
}> {
  if (!Array.isArray(uploadIds) || uploadIds.length === 0) return [];
  const out: Array<{
    uploadId: string;
    fileName: string;
    mimeType: string;
    base64Data: string;
  }> = [];

  for (const id of uploadIds.slice(0, 6)) {
    try {
      const { record, diskPath } = getStoredAgentUploadForActor(actor, id);
      if (record.category === 'image' && record.sizeBytes <= 8 * 1024 * 1024) {
        const buf = fs.readFileSync(diskPath);
        out.push({
          uploadId: record.uploadId,
          fileName: record.originalName,
          mimeType: record.mimeType,
          base64Data: buf.toString('base64')
        });
      } else if (record.category === 'video') {
        const actorDir = getActorUploadDir(record.actorKey);
        const framePath = path.join(actorDir, `${record.uploadId}_frame.jpg`);
        if (fs.existsSync(framePath)) {
          const frameBuf = fs.readFileSync(framePath);
          out.push({
            uploadId: record.uploadId,
            fileName: `${record.originalName} (extracted keyframe)`,
            mimeType: 'image/jpeg',
            base64Data: frameBuf.toString('base64')
          });
        }
      }
    } catch {
      // Skip unavailable attachment
    }
  }
  return out;
}
