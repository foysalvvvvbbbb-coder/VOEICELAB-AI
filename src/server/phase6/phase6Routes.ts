import express from 'express';
import fs from 'fs';
import type { ProductionStudioMiddlewareDeps } from '../productionStudioRoutes.ts';
import {
  ProductionStudioError,
  verifyProjectVersionIntegrityForActor
} from '../productionStudioStore.ts';
import {
  cancelRenderJobForActor,
  enqueueRenderJobForActor,
  forceCleanupAllInactiveTempDirs,
  getRenderJobForActor,
  getRenderJobOutputForActor,
  getRenderSystemTelemetryForActor,
  listRenderJobsForActor,
  retryOrResumeRenderJobForActor
} from './renderQueueStore.ts';
import {
  enforceRenderQuotaForActor,
  getUsageControlSummaryForActor,
  runSystemReliabilityDiagnosticsForActor,
  updateUsageQuotaForActor
} from './usageAndReliabilityManager.ts';
import {
  authenticateWorkerBearerToken,
  claimNextJobForWorker,
  getAuthorizedWorkerJobBundle,
  listWorkersForActor,
  recordWorkerHeartbeat,
  registerWorkerForActor,
  reportWorkerJobProgress,
  revokeWorkerForActor
} from './workerSecurityManager.ts';

export function createProductionPhase6Router(
  deps: ProductionStudioMiddlewareDeps
): express.Router {
  const router = express.Router();

  function sendPhase6Error(res: express.Response, err: unknown) {
    if (err instanceof ProductionStudioError) {
      res.status(err.statusCode).type('application/json').json({
        error: err.message,
        code: err.code
      });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Phase 6 operation failed.';
    res.status(400).type('application/json').json({
      error: msg,
      code: 'PHASE6_ERROR'
    });
  }

  // 1. FFmpeg Optimized Render Queue, Profiles, Cache, Retry & Download
  router.get('/renders', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const jobs = listRenderJobsForActor(actor);
      const telemetry = getRenderSystemTelemetryForActor(actor);
      res.status(200).type('application/json').json({ jobs, telemetry });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/renders', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      enforceRenderQuotaForActor(actor);
      const body = req.body || {};
      const projectId = String(body.projectId || '').trim();
      if (!projectId) {
        throw new ProductionStudioError(400, 'MISSING_PROJECT_ID', 'projectId is required.');
      }
      const job = await enqueueRenderJobForActor({
        actor,
        projectId,
        qualityProfile: body.qualityProfile,
        priority: body.priority,
        targetExecutor: body.targetExecutor,
        forceRerender: Boolean(body.forceRerender)
      });
      res.status(201).type('application/json').json({ job });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/renders/cleanup-temp', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const cleanedCount = forceCleanupAllInactiveTempDirs();
      const telemetry = getRenderSystemTelemetryForActor(actor);
      res.status(200).type('application/json').json({ cleanedCount, telemetry });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.get('/renders/:jobId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const job = getRenderJobForActor(actor, String(req.params.jobId || '').trim());
      res.status(200).type('application/json').json({ job });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/renders/:jobId/cancel', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const job = await cancelRenderJobForActor(actor, String(req.params.jobId || '').trim());
      res.status(200).type('application/json').json({ job });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/renders/:jobId/retry', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      enforceRenderQuotaForActor(actor);
      const job = await retryOrResumeRenderJobForActor(actor, String(req.params.jobId || '').trim());
      res.status(200).type('application/json').json({ job });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.get('/renders/:jobId/download', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const output = getRenderJobOutputForActor(actor, String(req.params.jobId || '').trim());
      res.setHeader('Content-Type', output.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${output.fileName.replace(/"/g, '')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      fs.createReadStream(output.filePath).pipe(res);
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  // 2. Hybrid Worker Security, Token Auth, Scoped Leases & Heartbeat
  router.get('/workers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const workers = listWorkersForActor(actor);
      res.status(200).type('application/json').json({ workers });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/workers/register', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const result = await registerWorkerForActor(actor, req.body || {});
      res.status(201).type('application/json').json(result);
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.delete('/workers/:workerId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const workerId = String(req.params.workerId || '').trim();
      await revokeWorkerForActor(actor, workerId);
      res.status(200).type('application/json').json({ revoked: true, workerId });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  // Worker-authenticated machine endpoints (strict Bearer Worker Token + Scoped Job Lease)
  router.post('/workers/heartbeat', async (req, res) => {
    try {
      const worker = authenticateWorkerBearerToken(
        String(req.headers['x-worker-token'] || req.headers.authorization || '')
      );
      const result = await recordWorkerHeartbeat(worker, req.body || {});
      res.status(200).type('application/json').json(result);
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/workers/claim-next', async (req, res) => {
    try {
      const worker = authenticateWorkerBearerToken(
        String(req.headers['x-worker-token'] || req.headers.authorization || '')
      );
      const lease = await claimNextJobForWorker(worker);
      res.status(200).type('application/json').json({ lease });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.get('/workers/jobs/:jobId/bundle', async (req, res) => {
    try {
      const worker = authenticateWorkerBearerToken(
        String(req.headers['x-worker-token'] || req.headers.authorization || '')
      );
      const jobLeaseToken = String(req.headers['x-worker-job-lease'] || '');
      const bundle = getAuthorizedWorkerJobBundle(
        worker,
        String(req.params.jobId || '').trim(),
        jobLeaseToken
      );
      res.status(200).type('application/json').json(bundle);
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.post('/workers/jobs/:jobId/progress', async (req, res) => {
    try {
      const worker = authenticateWorkerBearerToken(
        String(req.headers['x-worker-token'] || req.headers.authorization || '')
      );
      const jobLeaseToken = String(req.headers['x-worker-job-lease'] || '');
      const result = await reportWorkerJobProgress(
        worker,
        String(req.params.jobId || '').trim(),
        jobLeaseToken,
        req.body || {}
      );
      res.status(200).type('application/json').json(result);
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  // 3. Usage Control, Quotas & System Reliability Diagnostics
  router.get('/usage', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const usage = getUsageControlSummaryForActor(actor);
      res.status(200).type('application/json').json({ usage });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.patch('/usage/limits', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const usage = await updateUsageQuotaForActor(actor, req.body || {});
      res.status(200).type('application/json').json({ usage });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.get('/reliability', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const report = await runSystemReliabilityDiagnosticsForActor(actor);
      res.status(200).type('application/json').json({ report });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  router.get('/projects/:projectId/integrity', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const integrity = verifyProjectVersionIntegrityForActor(
        actor,
        String(req.params.projectId || '').trim()
      );
      res.status(200).type('application/json').json({ integrity });
    } catch (err) {
      sendPhase6Error(res, err);
    }
  });

  return router;
}
