// VoiceLab AI Public API (v1)
// - Owner keys (unlimited) + user keys (monthly character limit)
// - New keys are STATELESS signed tokens (HMAC-SHA256 over an embedded payload,
//   keyed by a subkey of the server session secret). They verify without any
//   database, so they survive restarts/redeploys on ephemeral hosting where
//   the old public_api_keys.json store was wiped. The plain key is shown once.
// - Legacy file-stored keys (SHA-256 hashes in public_api_keys.json) still work
//   until the next restart wipes that file. The file now only holds usage
//   counters / revocation shadows for signed keys, so usage counts and
//   revocations reset on restart; the keys themselves do not die.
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
  // Stable server secret used to sign/verify stateless API keys.
  signingSecret: string;
  requireAuthenticatedSession: express.RequestHandler;
  resolveCaller: (req: express.Request) => Promise<PublicApiCaller>;
  listVoicesForOwnerUid: (ownerUid: string | null) => PublicApiVoice[];
  synthesize: (input: {
    text: string;
    voiceId: string;
    language: string;
    ownerUid: string | null;
    isOwnerKey: boolean;
    appMode?: boolean; // speed fix 2026-12-15: light mastering for built-in app voice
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
const appChatHits = new Map<string, number[]>(); // free chat per-IP hits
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

// ---- Stateless signed keys (v2) ----
// Format: vl_live_<base64url(payloadJson)>.<base64url(hmacSha256)>
interface SignedKeyPayload {
  v: 2;
  kid: string;
  uid: string | null;
  email: string | null;
  scope: 'owner' | 'user';
  limit: number; // monthly chars, 0 = unlimited
  label: string;
  iat: string;
}

function signingSubkey(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('voicelab-api-key-salt', 'utf8'),
      Buffer.from('voicelab-api-key-signing-v2', 'utf8'),
      32
    )
  );
}

function signPayload(secret: string, payloadB64: string): string {
  return crypto
    .createHmac('sha256', signingSubkey(secret))
    .update(payloadB64, 'utf8')
    .digest('base64url');
}

function mintSignedKey(secret: string, payload: SignedKeyPayload): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `vl_live_${payloadB64}.${signPayload(secret, payloadB64)}`;
}

function verifySignedKey(secret: string, plain: string): SignedKeyPayload | null {
  if (!plain.startsWith('vl_live_')) return null;
  const rest = plain.slice('vl_live_'.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = signPayload(secret, payloadB64);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload?.v !== 2 || typeof payload.kid !== 'string') return null;
    if (payload.scope !== 'owner' && payload.scope !== 'user') return null;
    return payload as SignedKeyPayload;
  } catch {
    return null;
  }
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

function findKeyRecord(secret: string, plain: string): ApiKeyRecord | null {
  if (!plain.startsWith('vl_')) return null;
  // Signed v2 key: verifies statelessly; file store only carries its
  // usage counter / revocation shadow (both reset on restart).
  const payload = verifySignedKey(secret, plain);
  if (payload) {
    const shadow = loadKeys().find((k) => k.keyId === payload.kid);
    if (shadow?.revoked) return null;
    return {
      keyId: payload.kid,
      keyHash: '',
      prefix: plain.slice(0, 12),
      label: payload.label,
      ownerUid: payload.uid,
      ownerEmail: payload.email,
      scope: payload.scope,
      monthlyCharLimit: shadow ? shadow.monthlyCharLimit : payload.limit,
      usageByMonth: shadow?.usageByMonth || {},
      totalRequests: shadow?.totalRequests || 0,
      revoked: false,
      createdAt: payload.iat,
      lastUsedAt: shadow?.lastUsedAt || null
    };
  }
  // Legacy file-stored key.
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
    const keyId = `key_${crypto.randomBytes(6).toString('hex')}`;
    const plain = mintSignedKey(deps.signingSecret, {
      v: 2,
      kid: keyId,
      uid: caller.uid,
      email: caller.email,
      scope: caller.isOwner ? 'owner' : 'user',
      limit: monthlyCharLimit,
      label,
      iat: new Date().toISOString()
    });
    const rec: ApiKeyRecord = {
      keyId,
      keyHash: '',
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
    const rec = findKeyRecord(deps.signingSecret, extractApiKey(req));
    if (!rec) {
      res.status(401).json({ error: 'Invalid or revoked API key.', code: 'INVALID_API_KEY' });
      return;
    }
    res.json({ ok: true, voices: deps.listVoicesForOwnerUid(rec.ownerUid) });
  });

  router.get('/usage', (req, res) => {
    const rec = findKeyRecord(deps.signingSecret, extractApiKey(req));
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
          isOwnerKey: false,
          appMode: true // speed fix 2026-12-15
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
    const rec = findKeyRecord(deps.signingSecret, plain);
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
      let fresh = keys.find((k) => k.keyId === rec.keyId);
      if (!fresh) {
        // Signed key whose shadow was wiped by a restart: recreate it so
        // usage/revocation tracking resumes from here.
        fresh = { ...rec, usageByMonth: { ...rec.usageByMonth } };
        keys.push(fresh);
      }
      fresh.usageByMonth[month] = (fresh.usageByMonth[month] || 0) + text.length;
      fresh.totalRequests += 1;
      fresh.lastUsedAt = new Date().toISOString();
      saveKeys(keys);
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

  // Built-in app free chat (/api/app/chat): no key from the app, Gemini key
  // stays on the server (GEMINI_API_KEY env), per-IP rate limit, env
  // kill-switch. Added for Nexora free chat; /api/app/tts untouched.
  router.post('/chat', async (req, res) => {
    if (!appMode) {
      res.status(404).json({ error: 'Not found.', code: 'NOT_FOUND' });
      return;
    }
    if (String(process.env.APP_CHAT_ENABLED || 'true').toLowerCase() === 'false') {
      res.status(503).json({ error: 'free chat not configured' });
      return;
    }
    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      res.status(503).json({ error: 'free chat not configured' });
      return;
    }
    const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const system = String(req.body?.system || '').trim().slice(0, 4000);
    const maxChars = Math.max(100, Number(process.env.APP_CHAT_MAX_CHARS || 4000) || 4000);
    const messages = rawMessages
      .slice(-20)
      .map((m: any) => ({
        role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user',
        content: String(m?.content || '').trim()
      }))
      .filter((m: any) => m.content.length > 0);
  const imageBase64 = String(req.body?.imageBase64 || '').trim().replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
  const imageMime = String(req.body?.imageMime || '').trim().toLowerCase();
  if (imageBase64 || imageMime) {
    const allowedImageMimes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];
    if (!imageBase64 || !allowedImageMimes.includes(imageMime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) {
      res.status(400).json({ error: 'Field "imageBase64" must be valid base64 and "imageMime" must be a supported image type.', code: 'INVALID_IMAGE' });
      return;
    }
    if (imageBase64.length > 8000000) {
      res.status(413).json({ error: 'Image is too large.', code: 'IMAGE_TOO_LARGE' });
      return;
    }
    if (messages.length === 0) messages.push({ role: 'user', content: 'Describe this image.' });
  }
    if (messages.length === 0) {
      res.status(400).json({ error: 'Field "messages" with at least one message is required.', code: 'EMPTY_MESSAGES' });
      return;
    }
    if (messages.some((m: any) => m.content.length > maxChars)) {
      res.status(400).json({ error: `Message exceeds ${maxChars} characters.`, code: 'MESSAGE_TOO_LONG' });
      return;
    }
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const hits = (appChatHits.get(ip) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
    const perMin = Math.max(1, Number(process.env.APP_CHAT_PER_MIN || 30) || 30);
    const perDay = Math.max(1, Number(process.env.APP_CHAT_PER_DAY || 500) || 500);
    if (hits.filter((t) => now - t < 60 * 1000).length >= perMin || hits.length >= perDay) {
      res.status(429).json({ error: 'Free chat limit reached, try again later.', code: 'APP_CHAT_LIMIT' });
      return;
    }
    hits.push(now);
    appChatHits.set(ip, hits);
  const contents: Array<{ role: string; parts: any[] }> = messages.map((m: any) => ({ role: m.role, parts: [{ text: m.content }] }));
  if (imageBase64) {
    const imagePart = { inlineData: { mimeType: imageMime, data: imageBase64 } };
    const lastUser = [...contents].reverse().find((c) => c.role === 'user');
    if (lastUser) lastUser.parts.push(imagePart);
    else contents.push({ role: 'user', parts: [imagePart] });
  }
    const models = [String(process.env.GEMINI_CHAT_MODEL || '').trim(), 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'].filter((m, i, a) => m && a.indexOf(m) === i);
    try {
      let upstream: any = null; let data: any = null;
      for (const model of models) {
      upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
            contents,
            generationConfig: { maxOutputTokens: 1024, temperature: 0.8 }
          })
        }
      );
      data = await upstream.json().catch(() => null);
      if (upstream.ok) break;
      }
      if (!upstream.ok) { console.error('app chat upstream', upstream.status, JSON.stringify(data).slice(0,500));
        res.status(upstream.status === 429 ? 429 : 502).json({
          error: upstream.status === 429 ? 'Free chat limit reached, try again later.' : 'Free chat failed.',
          code: upstream.status === 429 ? 'APP_CHAT_LIMIT' : 'APP_CHAT_FAILED'
        });
        return;
      }
      const reply = (data?.candidates?.[0]?.content?.parts || [])
        .map((part: any) => String(part?.text || ''))
        .join('')
        .trim();
      if (!reply) {
        res.status(502).json({ error: 'Free chat failed.', code: 'APP_CHAT_FAILED' });
        return;
      }
      res.json({ reply });
    } catch {
      res.status(502).json({ error: 'Free chat failed.', code: 'APP_CHAT_FAILED' });
    }
  });

  return router;
}
