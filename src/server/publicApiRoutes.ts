// VoiceLab AI Public API (v1)
// - Owner keys (unlimited) + user keys (monthly character limit)
// - Keys are stored ONLY as SHA-256 hashes; the plain key is shown once at creation.
// - Auth for API calls: header `x-api-key: vl_live_...` (or Authorization: Bearer vl_live_...)
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

export interface PublicApiCaller {
  uid: string | null;
  email: string | null;
  isOwner: boolean;
  sessionId: string | null;
}

export interface PublicApiVoice {
  voiceId: string;
  name: string;
  language: string;
  languageName?: string;
  isDefault?: boolean;
}

export interface PublicApiDeps {
  requireAuthenticatedSession: express.RequestHandler;
  resolveCaller: (req: express.Request) => Promise<PublicApiCaller>;
  listVoicesForOwnerUid: (ownerUid: string | null) => PublicApiVoice[];
  synthesize: (input: {
    text: string;
    voiceId: string;
    language: string;
    ownerUid: string | null;
    isOwnerKey: boolean;
  }) => Promise<{ mp3Path: string; durationSec?: number; voiceId: string; language: string }>;
}

interface ApiKeyRecord {
  keyId: string;
  keyHash: string;
  prefix: string;
  label: string;
  ownerUid: string | null;
  ownerEmail: string | null;
  scope: 'owner' | 'user';
  monthlyCharLimit: number; // 0 = unlimited
  usageByMonth: Record<string, number>;
  totalRequests: number;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

const DEFAULT_USER_MONTHLY_LIMIT = 10000;
const appTtsHits = new Map<string, number[]>();
const MAX_TEXT_CHARS = 5000;

function storeFile(): string {
  const root = resolveVoiceLabStoragePaths().rootDir;
  fs.mkdirSync(root, { recursive: true });
  return path.join(root, 'public_api_keys.json');
}

function loadKeys(): ApiKeyRecord[] {
  try {
    const raw = fs.readFileSync(storeFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.keys) ? parsed.keys : [];
  } catch {
    return [];
  }
}

function saveKeys(keys: ApiKeyRecord[]): void {
  const file = storeFile();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ keys }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function hashKey(plain: string): string {
  return crypto.createHash('sha256').update(plain, 'utf8').digest('hex');
}

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7); // YYYY-MM (UTC)
}

function publicView(rec: ApiKeyRecord) {
  const month = currentMonth();
  const used = rec.usageByMonth[month] || 0;
  return {
    keyId: rec.keyId,
    prefix: rec.prefix,
    label: rec.label,
    ownerEmail: rec.ownerEmail,
    scope: rec.scope,
    monthlyCharLimit: rec.monthlyCharLimit,
    usedThisMonth: used,
    remainingThisMonth:
      rec.monthlyCharLimit === 0 ? null : Math.max(0, rec.monthlyCharLimit - used),
    totalRequests: rec.totalRequests,
    revoked: rec.revoked,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt
  };
}

function extractApiKey(req: express.Request): string {
  const header = String(req.headers['x-api-key'] || '').trim();
  if (header) return header;
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

function findKeyRecord(plain: string): ApiKeyRecord | null {
  if (!plain.startsWith('vl_')) return null;
  const hash = hashKey(plain);
  const rec = loadKeys().find((k) => k.keyHash === hash);
  return rec && !rec.revoked ? rec : null;
}

// export function createPublicApiRouter(deps: PublicApiDeps): express.Router {
export function createPublicApiRouter(
  deps: PublicApiDeps,
  opts?: { appMode?: boolean }
): express.Router {
  const appMode = Boolean(opts?.appMode);
  const router = express.Router();

  // ---- Key management (logged-in app users; owner sees/manages all) ----
  router.post('/keys', deps.requireAuthenticatedSession, async (req, res) => {
    const caller = await deps.resolveCaller(req);
    if (!caller.uid && !caller.isOwner) {
      res.status(401).json({ error: 'Sign in required to create an API key.', code: 'AUTH_REQUIRED' });
      return;
    }
    const label = String(req.body?.label || 'My API Key').trim().slice(0, 60) || 'My API Key';
    const requestedLimit = Number(req.body?.monthlyCharLimit);
    const monthlyCharLimit = caller.isOwner
      ? Number.isFinite(requestedLimit) && requestedLimit >= 0
        ? Math.floor(requestedLimit)
        : 0
      : DEFAULT_USER_MONTHLY_LIMIT;
    const plain = `vl_live_${crypto.randomBytes(24).toString('hex')}`;
    const rec: ApiKeyRecord = {
      keyId: `key_${crypto.randomBytes(6).toString('hex')}`,
      keyHash: hashKey(plain),
      prefix: plain.slice(0, 12),
      label,
      ownerUid: caller.uid,
      ownerEmail: caller.email,
      scope: caller.isOwner ? 'owner' : 'user',
      monthlyCharLimit,
      usageByMonth: {},
      totalRequests: 0,
      revoked: false,
      createdAt: new Date().toISOString(),
      lastUsedAt: null
    };
    const keys = loadKeys();
    keys.push(rec);
    saveKeys(keys);
    res.status(201).json({
      ok: true,
      apiKey: plain,
      warning: 'Copy this key now. It is shown only once and cannot be recovered.',
      key: publicView(rec)
    });
  });

  router.get('/keys', deps.requireAuthenticatedSession, async (req, res) => {
    const caller = await deps.resolveCaller(req);
    const keys = loadKeys().filter(
      (k) => caller.isOwner || (caller.uid && k.ownerUid === caller.uid)
    );
    res.json({ ok: true, keys: keys.map(publicView) });
  });

  router.delete('/keys/:keyId', deps.requireAuthenticatedSession, async (req, res) => {
    const caller = await deps.resolveCaller(req);
    const keys = loadKeys();
    const rec = keys.find((k) => k.keyId === req.params.keyId);
    if (!rec || (!caller.isOwner && rec.ownerUid !== caller.uid)) {
      res.status(404).json({ error: 'API key not found.', code: 'KEY_NOT_FOUND' });
      return;
    }
    rec.revoked = true;
    saveKeys(keys);
    res.json({ ok: true, key: publicView(rec) });
  });

  // Owner can change a key's monthly limit (0 = unlimited)
  router.patch('/keys/:keyId', deps.requireAuthenticatedSession, async (req, res) => {
    const caller = await deps.resolveCaller(req);
    if (!caller.isOwner) {
      res.status(403).json({ error: 'Only the owner can change API key limits.', code: 'OWNER_ONLY' });
      return;
    }
    const keys = loadKeys();
    const rec = keys.find((k) => k.keyId === req.params.keyId);
    if (!rec) {
      res.status(404).json({ error: 'API key not found.', code: 'KEY_NOT_FOUND' });
      return;
    }
    const limit = Number(req.body?.monthlyCharLimit);
    if (!Number.isFinite(limit) || limit < 0) {
      res.status(400).json({ error: 'monthlyCharLimit must be a number >= 0 (0 = unlimited).' });
      return;
    }
    rec.monthlyCharLimit = Math.floor(limit);
    saveKeys(keys);
    res.json({ ok: true, key: publicView(rec) });
  });

  // ---- Public API calls (x-api-key) ----
  router.get('/voices', (req, res) => {
    const rec = findKeyRecord(extractApiKey(req));
    if (!rec) {
      res.status(401).json({ error: 'Invalid or revoked API key.', code: 'INVALID_API_KEY' });
      return;
    }
    res.json({ ok: true, voices: deps.listVoicesForOwnerUid(rec.ownerUid) });
  });

  router.get('/usage', (req, res) => {
    const rec = findKeyRecord(extractApiKey(req));
    if (!rec) {
      res.status(401).json({ error: 'Invalid or revoked API key.', code: 'INVALID_API_KEY' });
      return;
    }
    res.json({ ok: true, usage: publicView(rec) });
  });

  router.post('/tts', async (req, res) => {
    // Built-in app mode (/api/app/tts): no key, default Bangla voice only,
    // short text, per-IP rate limit, env kill-switch. Key never leaves server.
    if (appMode) {
      if (String(process.env.APP_TTS_ENABLED || 'true').toLowerCase() === 'false') {
        res.status(503).json({ error: 'Built-in voice is temporarily off.', code: 'APP_TTS_OFF' });
        return;
      }
      const appText = String(req.body?.text || '').trim();
      if (!appText) {
        res.status(400).json({ error: 'Field "text" is required.', code: 'EMPTY_TEXT' });
        return;
      }
      const appMax = Math.max(50, Number(process.env.APP_TTS_MAX_CHARS || 500) || 500);
      if (appText.length > appMax) {
        res.status(400).json({ error: `Text exceeds ${appMax} characters per request.`, code: 'TEXT_TOO_LONG' });
        return;
      }
      const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
      const now = Date.now();
      const hits = (appTtsHits.get(ip) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
      const perMin = Math.max(1, Number(process.env.APP_TTS_PER_MIN || 10) || 10);
      const perDay = Math.max(1, Number(process.env.APP_TTS_PER_DAY || 200) || 200);
      if (hits.filter((t) => now - t < 60 * 1000).length >= perMin || hits.length >= perDay) {
        res.status(429).json({ error: 'Built-in voice limit reached, try again later.', code: 'APP_TTS_LIMIT' });
        return;
      }
      hits.push(now);
      appTtsHits.set(ip, hits);
      try {
        const result = await deps.synthesize({
          text: appText,
          voiceId: '', // force server default Bangla voice
          language: 'bn',
          ownerUid: null,
          isOwnerKey: false
        });
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('X-VoiceLab-Voice-Id', result.voiceId);
        res.setHeader('X-VoiceLab-Language', result.language);
        fs.createReadStream(result.mp3Path).pipe(res);
      } catch (err: any) {
        res.status(err?.statusCode || 422).json({
          error: err?.message || 'TTS synthesis failed.',
          code: err?.code || 'TTS_FAILED'
        });
      }
      return;
    }
    const plain = extractApiKey(req);
    const rec = findKeyRecord(plain);
    if (!rec) {
      res.status(401).json({ error: 'Invalid or revoked API key.', code: 'INVALID_API_KEY' });
      return;
    }
    const text = String(req.body?.text || '').trim();
    if (!text) {
      res.status(400).json({ error: 'Field "text" is required.', code: 'EMPTY_TEXT' });
      return;
    }
    if (text.length > MAX_TEXT_CHARS) {
      res.status(400).json({
        error: `Text exceeds ${MAX_TEXT_CHARS} characters per request.`,
        code: 'TEXT_TOO_LONG'
      });
      return;
    }
    const month = currentMonth();
    const used = rec.usageByMonth[month] || 0;
    if (rec.monthlyCharLimit > 0 && used + text.length > rec.monthlyCharLimit) {
      res.status(429).json({
        error: 'Monthly character limit reached for this API key.',
        code: 'MONTHLY_LIMIT_REACHED',
        usedThisMonth: used,
        monthlyCharLimit: rec.monthlyCharLimit
      });
      return;
    }
    try {
      const result = await deps.synthesize({
        text,
        voiceId: String(req.body?.voiceId || '').trim(),
        language: String(req.body?.language || 'bn').trim().toLowerCase(),
        ownerUid: rec.ownerUid,
        isOwnerKey: rec.scope === 'owner'
      });
      // Record usage only after successful synthesis
      const keys = loadKeys();
      const fresh = keys.find((k) => k.keyId === rec.keyId);
      if (fresh) {
        fresh.usageByMonth[month] = (fresh.usageByMonth[month] || 0) + text.length;
        fresh.totalRequests += 1;
        fresh.lastUsedAt = new Date().toISOString();
        saveKeys(keys);
      }
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('X-VoiceLab-Voice-Id', result.voiceId);
      res.setHeader('X-VoiceLab-Language', result.language);
      res.setHeader('X-VoiceLab-Chars-Charged', String(text.length));
      fs.createReadStream(result.mp3Path).pipe(res);
    } catch (err: any) {
      res.status(err?.statusCode || 422).json({
        error: err?.message || 'TTS synthesis failed.',
        code: err?.code || 'TTS_FAILED'
      });
    }
  });

  return router;
}
