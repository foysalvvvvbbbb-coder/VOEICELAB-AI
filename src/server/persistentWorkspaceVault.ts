import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  decryptCompressedVaultBuffer,
  encryptCompressedVaultBuffer
} from './devMode/devSecretStore.ts';
import type { CallerActorContext } from './externalStudioStore.ts';

export type VaultCategory =
  | 'dev_mode'
  | 'external_studio'
  | 'production_projects'
  | 'core_voicelab';

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

interface WorkspaceSeedVaultFile {
  schemaVersion: 1;
  updatedAt: string;
  blobs: Record<
    string,
    {
      vaultCategory: VaultCategory;
      ownerKey: string;
      payloadSha256: string;
      encryptedBase64: string;
      updatedAt: string;
    }
  >;
}

const SEED_VAULT_FILE_PATH = path.resolve(
  process.cwd(),
  'src',
  'server',
  'seed',
  'workspaceVaultSnapshot.enc.json'
);

let cachedFirebaseTarget: { projectId: string; databaseId: string; docsBaseUrl: string } | null =
  null;

function getFirebaseRestTarget(): {
  projectId: string;
  databaseId: string;
  docsBaseUrl: string;
} | null {
  if (cachedFirebaseTarget) return cachedFirebaseTarget;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    let parsed: FirebaseAppletConfig | null = null;
    if (fs.existsSync(cfgPath)) {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as FirebaseAppletConfig;
    }
    const projectId = String(
      parsed?.projectId ||
        process.env.FIREBASE_PROJECT_ID ||
        process.env.VITE_FIREBASE_PROJECT_ID ||
        ''
    ).trim();
    if (!projectId) return null;
    const databaseId =
      String(
        parsed?.firestoreDatabaseId ||
          process.env.FIREBASE_DATABASE_ID ||
          process.env.VITE_FIREBASE_DATABASE_ID ||
          process.env.VITE_FIRESTORE_DATABASE_ID ||
          '(default)'
      ).trim() || '(default)';
    const docsBaseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/databases/${encodeURIComponent(databaseId)}/documents`;
    cachedFirebaseTarget = { projectId, databaseId, docsBaseUrl };
    return cachedFirebaseTarget;
  } catch {
    return null;
  }
}

function readSeedVaultFileSync(): WorkspaceSeedVaultFile {
  try {
    if (!fs.existsSync(SEED_VAULT_FILE_PATH)) {
      return {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        blobs: {}
      };
    }
    const raw = fs.readFileSync(SEED_VAULT_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceSeedVaultFile>;
    return {
      schemaVersion: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      blobs: parsed.blobs && typeof parsed.blobs === 'object' ? parsed.blobs : {}
    };
  } catch {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      blobs: {}
    };
  }
}

function writeSeedVaultFileSync(data: WorkspaceSeedVaultFile): void {
  try {
    const dir = path.dirname(SEED_VAULT_FILE_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${SEED_VAULT_FILE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, SEED_VAULT_FILE_PATH);
  } catch {
    // Best-effort workspace seed backup write
  }
}

/**
 * Saves an AES-256-GCM encrypted & compressed state snapshot into the workspace seed vault file
 * (`src/server/seed/workspaceVaultSnapshot.enc.json`) so it survives container restarts and code updates.
 * Never writes any plaintext secret or raw JSON to disk.
 */
export function saveEncryptedBlobToWorkspaceSeedSync(params: {
  slotKey: string;
  vaultCategory: VaultCategory;
  ownerKey: string;
  payload: unknown;
}): { encryptedBase64: string; sha256: string } {
  const aad = `voicelab-seed-vault::${params.vaultCategory}::${params.ownerKey}`;
  const { buffer, sha256 } = encryptCompressedVaultBuffer(params.payload, aad);
  const encryptedBase64 = buffer.toString('base64');

  const seed = readSeedVaultFileSync();
  const existing = seed.blobs[params.slotKey];
  if (existing && existing.payloadSha256 === sha256) {
    return { encryptedBase64, sha256 };
  }

  seed.updatedAt = new Date().toISOString();
  seed.blobs[params.slotKey] = {
    vaultCategory: params.vaultCategory,
    ownerKey: params.ownerKey,
    payloadSha256: sha256,
    encryptedBase64,
    updatedAt: seed.updatedAt
  };
  writeSeedVaultFileSync(seed);
  return { encryptedBase64, sha256 };
}

export function removeEncryptedBlobFromWorkspaceSeedSync(slotKey: string): void {
  try {
    const seed = readSeedVaultFileSync();
    if (!(slotKey in seed.blobs)) return;
    delete seed.blobs[slotKey];
    seed.updatedAt = new Date().toISOString();
    writeSeedVaultFileSync(seed);
  } catch {
    // Best-effort workspace seed cleanup
  }
}

/**
 * Loads and decrypts an AES-256-GCM encrypted state snapshot from the workspace seed vault file.
 */
export function loadEncryptedBlobFromWorkspaceSeedSync<T = any>(params: {
  slotKey: string;
  vaultCategory: VaultCategory;
  ownerKey: string;
}): T | null {
  try {
    const seed = readSeedVaultFileSync();
    const entry = seed.blobs[params.slotKey];
    if (!entry || !entry.encryptedBase64) return null;
    const buf = Buffer.from(entry.encryptedBase64, 'base64');
    const aad = `voicelab-seed-vault::${params.vaultCategory}::${entry.ownerKey}`;
    return decryptCompressedVaultBuffer<T>(buf, aad);
  } catch {
    return null;
  }
}

/**
 * Lists all encrypted blobs of a specific category in the workspace seed vault.
 */
export function listEncryptedBlobsFromWorkspaceSeedSync<T = any>(
  vaultCategory: VaultCategory
): Array<{ slotKey: string; ownerKey: string; payload: T; updatedAt: string }> {
  const out: Array<{ slotKey: string; ownerKey: string; payload: T; updatedAt: string }> = [];
  try {
    const seed = readSeedVaultFileSync();
    for (const [slotKey, entry] of Object.entries(seed.blobs)) {
      if (!entry || entry.vaultCategory !== vaultCategory || !entry.encryptedBase64) continue;
      const buf = Buffer.from(entry.encryptedBase64, 'base64');
      const aad = `voicelab-seed-vault::${entry.vaultCategory}::${entry.ownerKey}`;
      const decrypted = decryptCompressedVaultBuffer<T>(buf, aad);
      if (decrypted !== null) {
        out.push({
          slotKey,
          ownerKey: entry.ownerKey,
          payload: decrypted,
          updatedAt: entry.updatedAt
        });
      }
    }
  } catch {
    // Ignore
  }
  return out;
}

/**
 * Encrypts an arbitrary workspace state payload into a portable client-mirror token (`base64`)
 * that the browser can cache in `localStorage` and send back to rehydrate after a container reset.
 * Because it is encrypted with the server's deterministic HKDF master key, the client cannot
 * read or tamper with any encrypted credentials inside it.
 */
export function createClientMirrorEncryptedToken(params: {
  vaultCategory: VaultCategory;
  ownerKey: string;
  payload: unknown;
}): string {
  const aad = `voicelab-client-mirror::${params.vaultCategory}`;
  const wrapped = {
    ownerKey: params.ownerKey,
    vaultCategory: params.vaultCategory,
    exportedAt: new Date().toISOString(),
    data: params.payload
  };
  const { buffer } = encryptCompressedVaultBuffer(wrapped, aad);
  return buffer.toString('base64');
}

export function decodeClientMirrorEncryptedToken<T = any>(params: {
  tokenBase64: string;
  vaultCategory: VaultCategory;
}): { ownerKey: string; data: T; exportedAt: string } | null {
  try {
    const raw = String(params.tokenBase64 || '').trim();
    if (!raw || raw.length < 44) return null;
    const buf = Buffer.from(raw, 'base64');
    const aad = `voicelab-client-mirror::${params.vaultCategory}`;
    const decoded = decryptCompressedVaultBuffer<{
      ownerKey: string;
      vaultCategory: VaultCategory;
      exportedAt: string;
      data: T;
    }>(buf, aad);
    if (!decoded || decoded.vaultCategory !== params.vaultCategory || !decoded.data) {
      return null;
    }
    return {
      ownerKey: decoded.ownerKey,
      data: decoded.data,
      exportedAt: decoded.exportedAt
    };
  } catch {
    return null;
  }
}

/**
 * Persists an AES-256-GCM encrypted workspace blob to Cloud Firestore (`/userVaults/{uid}/blobs/{blobId}`)
 * using the user's verified Firebase ID token and Firestore `documents:commit` with server REQUEST_TIME transforms
 * so it strictly satisfies `firestore.rules` (`createdAt == request.time` / `updatedAt == request.time`).
 */
export async function persistEncryptedVaultBlobToFirestore(params: {
  actor: CallerActorContext;
  blobId: string;
  vaultCategory: VaultCategory;
  payload: unknown;
}): Promise<boolean> {
  const uid = String(params.actor.uid || '').trim();
  const bearerToken = String(params.actor.firebaseIdToken || '').trim();
  const target = getFirebaseRestTarget();
  if (!uid || !bearerToken || !target) return false;

  const cleanBlobId = params.blobId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const aad = `voicelab-firestore-vault::${params.vaultCategory}::${uid}::${cleanBlobId}`;
  const { buffer, sha256 } = encryptCompressedVaultBuffer(params.payload, aad);

  // Respect Firestore 786 KB rule cap on encryptedPayload
  if (buffer.byteLength > 750_000) {
    return false;
  }

  const docUrl = `${target.docsBaseUrl}/userVaults/${encodeURIComponent(
    uid
  )}/blobs/${encodeURIComponent(cleanBlobId)}`;
  const docName = `projects/${target.projectId}/databases/${target.databaseId}/documents/userVaults/${uid}/blobs/${cleanBlobId}`;

  try {
    let docExists = false;
    const getResp = await fetch(docUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15_000)
    });
    if (getResp.ok) {
      docExists = true;
      const existingDoc = (await getResp.json()) as any;
      const existingSha = existingDoc?.fields?.payloadSha256?.stringValue || '';
      if (existingSha === sha256) {
        return true; // Unchanged
      }
    }

    const commitUrl = `${target.docsBaseUrl}:commit`;
    const write = docExists
      ? {
          update: {
            name: docName,
            fields: {
              schemaVersion: { integerValue: '1' },
              payloadSha256: { stringValue: sha256 },
              encryptedPayload: { bytesValue: buffer.toString('base64') }
            }
          },
          updateMask: {
            fieldPaths: ['schemaVersion', 'payloadSha256', 'encryptedPayload', 'updatedAt']
          },
          currentDocument: { exists: true },
          updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]
        }
      : {
          update: {
            name: docName,
            fields: {
              blobId: { stringValue: cleanBlobId },
              ownerUid: { stringValue: uid },
              vaultCategory: { stringValue: params.vaultCategory },
              schemaVersion: { integerValue: '1' },
              payloadSha256: { stringValue: sha256 },
              encryptedPayload: { bytesValue: buffer.toString('base64') }
            }
          },
          currentDocument: { exists: false },
          updateTransforms: [
            { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
            { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
          ]
        };

    const commitResp = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ writes: [write] }),
      signal: AbortSignal.timeout(20_000)
    });
    return commitResp.ok;
  } catch {
    return false;
  }
}

/**
 * Deletes an encrypted workspace blob from Cloud Firestore (`/userVaults/{uid}/blobs/{blobId}`).
 */
export async function deleteEncryptedVaultBlobFromFirestore(params: {
  actor: CallerActorContext;
  blobId: string;
}): Promise<boolean> {
  const uid = String(params.actor.uid || '').trim();
  const bearerToken = String(params.actor.firebaseIdToken || '').trim();
  const target = getFirebaseRestTarget();
  if (!uid || !bearerToken || !target) return false;

  const cleanBlobId = params.blobId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const docUrl = `${target.docsBaseUrl}/userVaults/${encodeURIComponent(
    uid
  )}/blobs/${encodeURIComponent(cleanBlobId)}`;

  try {
    const resp = await fetch(docUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15_000)
    });
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  }
}

/**
 * Fetches and decrypts an AES-256-GCM encrypted workspace blob from Cloud Firestore (`/userVaults/{uid}/blobs/{blobId}`).
 */
export async function fetchEncryptedVaultBlobFromFirestore<T = any>(params: {
  actor: CallerActorContext;
  blobId: string;
  vaultCategory: VaultCategory;
}): Promise<T | null> {
  const uid = String(params.actor.uid || '').trim();
  const bearerToken = String(params.actor.firebaseIdToken || '').trim();
  const target = getFirebaseRestTarget();
  if (!uid || !bearerToken || !target) return null;

  const cleanBlobId = params.blobId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const docUrl = `${target.docsBaseUrl}/userVaults/${encodeURIComponent(
    uid
  )}/blobs/${encodeURIComponent(cleanBlobId)}`;

  try {
    const resp = await fetch(docUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15_000)
    });
    if (!resp.ok) return null;
    const doc = (await resp.json()) as any;
    const b64 = doc?.fields?.encryptedPayload?.bytesValue;
    if (!b64 || typeof b64 !== 'string') return null;
    const buf = Buffer.from(b64, 'base64');
    const aad = `voicelab-firestore-vault::${params.vaultCategory}::${uid}::${cleanBlobId}`;
    return decryptCompressedVaultBuffer<T>(buf, aad);
  } catch {
    return null;
  }
}
