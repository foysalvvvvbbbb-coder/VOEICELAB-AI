import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  WorkerJobLeasePayload,
  WorkerKind,
  WorkerNodeCapabilities,
  WorkerNodePublicSummary,
  WorkerRegistrationResult
} from '../../types/productionPhase6.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  buildProductionManifest,
  getProductionProjectForActor,
  ProductionStudioError
} from '../productionStudioStore.ts';
import {
  listInternalRenderJobsForActorKey,
  readRenderJobByIdInternal,
  resolvePhase6ActorKey,
  saveRenderJobInternal
} from './renderQueueStore.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const WORKER_OFFLINE_AFTER_MS = 90_000;
const JOB_LEASE_TTL_MS = 30 * 60 * 1000;

interface StoredWorkerNode {
  workerId: string;
  ownerKey: string;
  name: string;
  kind: WorkerKind;
  deviceLabel: string;
  tokenHash: string;
  maskedTokenHint: string;
  enabled: boolean;
  capabilities: WorkerNodeCapabilities;
  activeJobId: string | null;
  jobsCompleted: number;
  jobsFailed: number;
  lastHeartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function getWorkersFilePath(): string {
  const dir = path.resolve(process.cwd(), '.voicelab_persistent', 'production_studio', 'workers');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'workers_registry.json');
}

function getWorkerSigningSecret(): string {
  if (process.env.VOICELAB_WORKER_SECRET && process.env.VOICELAB_WORKER_SECRET.length >= 16) {
    return process.env.VOICELAB_WORKER_SECRET;
  }
  const secretFile = path.resolve(
    process.cwd(),
    '.voicelab_persistent',
    'production_studio',
    'workers',
    '.worker_hmac.key'
  );
  if (fs.existsSync(secretFile)) {
    return fs.readFileSync(secretFile, 'utf8').trim();
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function hashWorkerToken(plainToken: string): string {
  return crypto
    .createHmac('sha256', getWorkerSigningSecret())
    .update(plainToken)
    .digest('hex');
}

function maskTokenHint(token: string): string {
  if (token.length <= 10) return '****';
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function readWorkersRegistry(): StoredWorkerNode[] {
  const file = getWorkersFilePath();
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeWorkersRegistry(list: StoredWorkerNode[]): Promise<void> {
  const file = getWorkersFilePath();
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmp, file);
}

function computeWorkerStatus(w: StoredWorkerNode): WorkerNodePublicSummary['status'] {
  if (!w.enabled || !w.lastHeartbeatAt) return 'offline';
  const age = Date.now() - new Date(w.lastHeartbeatAt).getTime();
  if (age > WORKER_OFFLINE_AFTER_MS) return 'offline';
  return w.activeJobId ? 'busy' : 'online';
}

function toPublicWorker(w: StoredWorkerNode): WorkerNodePublicSummary {
  return {
    workerId: w.workerId,
    name: w.name,
    kind: w.kind,
    deviceLabel: w.deviceLabel,
    status: computeWorkerStatus(w),
    maskedTokenHint: w.maskedTokenHint,
    enabled: w.enabled,
    capabilities: w.capabilities,
    activeJobId: w.activeJobId,
    jobsCompleted: w.jobsCompleted,
    jobsFailed: w.jobsFailed,
    lastHeartbeatAt: w.lastHeartbeatAt,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt
  };
}

export async function registerWorkerForActor(
  actor: CallerActorContext,
  input: {
    name?: string;
    kind: WorkerKind;
    deviceLabel?: string;
    capabilities?: Partial<WorkerNodeCapabilities>;
  }
): Promise<WorkerRegistrationResult> {
  const ownerKey = resolvePhase6ActorKey(actor);
  const kind: WorkerKind =
    input.kind === 'android' || input.kind === 'computer' || input.kind === 'cloud'
      ? input.kind
      : 'computer';

  const list = readWorkersRegistry();
  const existingOwned = list.filter((w) => w.ownerKey === ownerKey);
  if (existingOwned.length >= 10) {
    throw new ProductionStudioError(
      429,
      'WORKER_QUOTA_REACHED',
      'Maximum registered workers limit reached for this workspace (10 workers).'
    );
  }

  const plainWorkerToken = `vlw_${crypto.randomBytes(24).toString('hex')}`;
  const nowIso = new Date().toISOString();
  const worker: StoredWorkerNode = {
    workerId: `wrk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    ownerKey,
    name: String(input.name || `${kind.toUpperCase()} Worker`).trim().slice(0, 80) || 'Studio Worker',
    kind,
    deviceLabel:
      String(input.deviceLabel || (kind === 'android' ? 'Android Chrome / Termux' : 'Desktop Node FFmpeg'))
        .trim()
        .slice(0, 120),
    tokenHash: hashWorkerToken(plainWorkerToken),
    maskedTokenHint: maskTokenHint(plainWorkerToken),
    enabled: true,
    capabilities: {
      maxResolution: String(input.capabilities?.maxResolution || '1920x1080').slice(0, 32),
      ffmpegAvailable: input.capabilities?.ffmpegAvailable !== false,
      webcodecsAvailable: Boolean(input.capabilities?.webcodecsAvailable),
      maxConcurrentJobs: Math.max(1, Math.min(4, Number(input.capabilities?.maxConcurrentJobs || 1)))
    },
    activeJobId: null,
    jobsCompleted: 0,
    jobsFailed: 0,
    lastHeartbeatAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  list.unshift(worker);
  await writeWorkersRegistry(list);
  return {
    worker: toPublicWorker(worker),
    plainWorkerToken
  };
}

export function listWorkersForActor(actor: CallerActorContext): WorkerNodePublicSummary[] {
  const ownerKey = resolvePhase6ActorKey(actor);
  return readWorkersRegistry()
    .filter((w) => w.ownerKey === ownerKey)
    .map(toPublicWorker);
}

export async function revokeWorkerForActor(
  actor: CallerActorContext,
  workerId: string
): Promise<void> {
  if (!SAFE_ID_REGEX.test(workerId)) {
    throw new ProductionStudioError(400, 'INVALID_WORKER_ID', 'Invalid worker identifier.');
  }
  const ownerKey = resolvePhase6ActorKey(actor);
  const list = readWorkersRegistry();
  const target = list.find((w) => w.workerId === workerId);
  if (!target) {
    throw new ProductionStudioError(404, 'WORKER_NOT_FOUND', 'Worker not found.');
  }
  if (target.ownerKey !== ownerKey) {
    throw new ProductionStudioError(403, 'WORKER_FORBIDDEN', 'Cannot revoke another user’s worker.');
  }

  // Release any active job assigned to this worker back to recoverable state
  if (target.activeJobId) {
    const job = readRenderJobByIdInternal(target.activeJobId);
    if (job && job.status === 'running') {
      job.status = 'interrupted-recoverable';
      job.currentStage = 'Worker disconnected/revoked — ready to resume/retry';
      job.workerId = null;
      job.updatedAt = new Date().toISOString();
      await saveRenderJobInternal(job);
    }
  }

  await writeWorkersRegistry(list.filter((w) => w.workerId !== workerId));
}

export function authenticateWorkerBearerToken(rawAuthHeader: string | undefined): StoredWorkerNode {
  const raw = String(rawAuthHeader || '').trim();
  const token = raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : raw;
  if (!token || token.length < 16) {
    throw new ProductionStudioError(401, 'WORKER_UNAUTHORIZED', 'Missing or malformed worker bearer token.');
  }
  const presentedHash = hashWorkerToken(token);
  const presentedBuf = Buffer.from(presentedHash, 'hex');

  const list = readWorkersRegistry();
  for (const w of list) {
    if (!w.enabled) continue;
    const storedBuf = Buffer.from(w.tokenHash, 'hex');
    if (storedBuf.length === presentedBuf.length && crypto.timingSafeEqual(storedBuf, presentedBuf)) {
      return w;
    }
  }
  throw new ProductionStudioError(401, 'WORKER_UNAUTHORIZED', 'Invalid or revoked worker token.');
}

function issueSignedJobLeaseToken(params: {
  workerId: string;
  jobId: string;
  projectId: string;
  ownerKey: string;
  expiresAtMs: number;
}): string {
  const payloadStr = `${params.workerId}|${params.jobId}|${params.projectId}|${params.ownerKey}|${params.expiresAtMs}`;
  const sig = crypto
    .createHmac('sha256', getWorkerSigningSecret())
    .update(payloadStr)
    .digest('hex');
  return Buffer.from(`${payloadStr}|${sig}`, 'utf8').toString('base64url');
}

export function verifySignedJobLeaseToken(
  token: string,
  expectedWorker: StoredWorkerNode,
  expectedJobId: string
): { projectId: string; ownerKey: string } {
  try {
    const decoded = Buffer.from(String(token || '').trim(), 'base64url').toString('utf8');
    const parts = decoded.split('|');
    if (parts.length !== 6) {
      throw new Error('Malformed lease token');
    }
    const [workerId, jobId, projectId, ownerKey, expiresStr, sigHex] = parts;
    if (
      workerId !== expectedWorker.workerId ||
      jobId !== expectedJobId ||
      ownerKey !== expectedWorker.ownerKey
    ) {
      throw new ProductionStudioError(
        403,
        'JOB_LEASE_FORBIDDEN',
        'Worker job lease does not match assigned worker, job, or project owner.'
      );
    }
    const expiresAtMs = Number(expiresStr);
    if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
      throw new ProductionStudioError(401, 'JOB_LEASE_EXPIRED', 'Worker job lease has expired.');
    }
    const expectedSig = crypto
      .createHmac('sha256', getWorkerSigningSecret())
      .update(`${workerId}|${jobId}|${projectId}|${ownerKey}|${expiresStr}`)
      .digest('hex');
    const a = Buffer.from(sigHex, 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ProductionStudioError(403, 'JOB_LEASE_INVALID', 'Invalid job lease signature.');
    }
    return { projectId, ownerKey };
  } catch (err) {
    if (err instanceof ProductionStudioError) throw err;
    throw new ProductionStudioError(403, 'JOB_LEASE_INVALID', 'Invalid or missing worker job lease.');
  }
}

export async function recordWorkerHeartbeat(
  worker: StoredWorkerNode,
  payload?: { activeJobId?: string | null; status?: string }
): Promise<{ worker: WorkerNodePublicSummary; releasedStaleJobs: number }> {
  const list = readWorkersRegistry();
  const now = new Date();
  const nowIso = now.toISOString();
  let releasedStaleJobs = 0;

  for (const w of list) {
    if (w.workerId === worker.workerId) {
      w.lastHeartbeatAt = nowIso;
      if (payload && payload.activeJobId !== undefined) {
        w.activeJobId = payload.activeJobId;
      }
      w.updatedAt = nowIso;
    } else if (
      w.activeJobId &&
      w.lastHeartbeatAt &&
      now.getTime() - new Date(w.lastHeartbeatAt).getTime() > WORKER_OFFLINE_AFTER_MS
    ) {
      // Recover silent worker job automatically
      const staleJob = readRenderJobByIdInternal(w.activeJobId);
      if (staleJob && staleJob.status === 'running') {
        staleJob.status = 'interrupted-recoverable';
        staleJob.currentStage = 'Worker heartbeat timed out — ready to resume/retry';
        staleJob.workerId = null;
        staleJob.updatedAt = nowIso;
        await saveRenderJobInternal(staleJob);
        releasedStaleJobs += 1;
      }
      w.activeJobId = null;
      w.updatedAt = nowIso;
    }
  }

  await writeWorkersRegistry(list);
  const updated = list.find((w) => w.workerId === worker.workerId) || worker;
  return { worker: toPublicWorker(updated), releasedStaleJobs };
}

export async function claimNextJobForWorker(
  worker: StoredWorkerNode
): Promise<WorkerJobLeasePayload | null> {
  // Strictly query ONLY queued jobs belonging to worker.ownerKey matching worker.kind
  const ownedJobs = listInternalRenderJobsForActorKey(worker.ownerKey)
    .filter(
      (j) =>
        j.status === 'queued' &&
        (j.targetExecutor === worker.kind || j.targetExecutor === 'cloud')
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const candidate = ownedJobs[0];
  if (!candidate) return null;

  const expiresAtMs = Date.now() + JOB_LEASE_TTL_MS;
  const leaseToken = issueSignedJobLeaseToken({
    workerId: worker.workerId,
    jobId: candidate.jobId,
    projectId: candidate.projectId,
    ownerKey: worker.ownerKey,
    expiresAtMs
  });

  candidate.status = 'running';
  candidate.startedAt = candidate.startedAt || new Date().toISOString();
  candidate.attemptCount = (candidate.attemptCount || 0) + 1;
  candidate.workerId = worker.workerId;
  candidate.workerKind = worker.kind;
  candidate.currentStage = `Assigned to ${worker.name} (${worker.kind})`;
  candidate.updatedAt = new Date().toISOString();
  await saveRenderJobInternal(candidate);

  const list = readWorkersRegistry();
  const wIdx = list.findIndex((w) => w.workerId === worker.workerId);
  if (wIdx !== -1) {
    list[wIdx].activeJobId = candidate.jobId;
    list[wIdx].lastHeartbeatAt = new Date().toISOString();
    list[wIdx].updatedAt = new Date().toISOString();
    await writeWorkersRegistry(list);
  }

  return {
    assignmentId: `asn_${crypto.randomBytes(6).toString('hex')}`,
    jobId: candidate.jobId,
    projectId: candidate.projectId,
    workerId: worker.workerId,
    jobAccessToken: leaseToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
    qualityProfile: candidate.qualityProfile,
    format: candidate.format,
    width: candidate.width,
    height: candidate.height,
    fps: candidate.fps
  };
}

export function getAuthorizedWorkerJobBundle(
  worker: StoredWorkerNode,
  jobId: string,
  jobLeaseToken: string
) {
  const { projectId, ownerKey } = verifySignedJobLeaseToken(jobLeaseToken, worker, jobId);
  const job = readRenderJobByIdInternal(jobId);
  if (!job || job.ownerKey !== ownerKey || job.workerId !== worker.workerId) {
    throw new ProductionStudioError(
      403,
      'JOB_BUNDLE_FORBIDDEN',
      'Worker is not authorized to read this project render bundle.'
    );
  }
  const actorFromJob: CallerActorContext = {
    uid: job.ownerUid,
    sessionId: job.ownerSessionId,
    email: null,
    isOwner: false
  };
  const project = getProductionProjectForActor(actorFromJob, projectId);
  // Strip private internal paths & metadata using privacy-hardened manifest builder
  return {
    jobId: job.jobId,
    qualityProfile: job.qualityProfile,
    format: job.format,
    width: job.width,
    height: job.height,
    fps: job.fps,
    manifest: buildProductionManifest(project)
  };
}

export async function reportWorkerJobProgress(
  worker: StoredWorkerNode,
  jobId: string,
  jobLeaseToken: string,
  update: {
    status?: 'running' | 'completed' | 'failed';
    progressPct?: number;
    checkpointFrame?: number;
    currentStage?: string;
    error?: string;
    outputSizeBytes?: number;
  }
) {
  const { ownerKey } = verifySignedJobLeaseToken(jobLeaseToken, worker, jobId);
  const job = readRenderJobByIdInternal(jobId);
  if (!job || job.ownerKey !== ownerKey || job.workerId !== worker.workerId) {
    throw new ProductionStudioError(
      403,
      'JOB_PROGRESS_FORBIDDEN',
      'Worker cannot update a job not actively assigned to it.'
    );
  }

  if (typeof update.progressPct === 'number' && Number.isFinite(update.progressPct)) {
    job.progressPct = Math.max(0, Math.min(100, Math.round(update.progressPct)));
  }
  if (typeof update.checkpointFrame === 'number' && Number.isFinite(update.checkpointFrame)) {
    job.checkpointFrame = Math.max(0, Math.round(update.checkpointFrame));
  }
  if (typeof update.currentStage === 'string' && update.currentStage.trim()) {
    job.currentStage = update.currentStage.trim().slice(0, 120);
  }

  const list = readWorkersRegistry();
  const wIdx = list.findIndex((w) => w.workerId === worker.workerId);
  const nowIso = new Date().toISOString();

  if (update.status === 'completed') {
    job.status = 'completed';
    job.progressPct = 100;
    job.checkpointFrame = job.totalFrames;
    job.completedAt = nowIso;
    job.currentStage = update.currentStage || `Completed on ${worker.name}`;
    job.outputSizeBytes = Math.max(0, Math.round(update.outputSizeBytes || job.outputSizeBytes || 0));
    if (wIdx !== -1) {
      list[wIdx].activeJobId = null;
      list[wIdx].jobsCompleted += 1;
      list[wIdx].lastHeartbeatAt = nowIso;
      list[wIdx].updatedAt = nowIso;
    }
  } else if (update.status === 'failed') {
    job.status = 'failed';
    job.error = String(update.error || 'Worker reported failure.').slice(0, 500);
    job.currentStage = 'Worker failed (retryable)';
    if (wIdx !== -1) {
      list[wIdx].activeJobId = null;
      list[wIdx].jobsFailed += 1;
      list[wIdx].lastHeartbeatAt = nowIso;
      list[wIdx].updatedAt = nowIso;
    }
  } else {
    if (wIdx !== -1) {
      list[wIdx].lastHeartbeatAt = nowIso;
      list[wIdx].updatedAt = nowIso;
    }
  }

  job.updatedAt = nowIso;
  await saveRenderJobInternal(job);
  await writeWorkersRegistry(list);

  return {
    jobId: job.jobId,
    status: job.status,
    progressPct: job.progressPct
  };
}
