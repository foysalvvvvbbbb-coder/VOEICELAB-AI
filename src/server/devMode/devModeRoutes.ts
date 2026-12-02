import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import type { ProductionStudioMiddlewareDeps } from '../productionStudioRoutes.ts';
import {
  acceptProjectRevisionForActor,
  ensureProductionProjectHydratedForActor,
  getProductionProjectForActor,
  listProjectRevisionsForActor,
  ProductionStudioError,
  rehydrateProductionProjectFromClientSnapshot,
  rejectProjectRevisionForActor
} from '../productionStudioStore.ts';
import {
  cancelAgentConversationRun,
  runAgentConversationTurn
} from './devAgentOrchestrator.ts';
import {
  buildSelectiveProjectContext,
  sanitizeContextOptions
} from './devContextManager.ts';
import { testAndDiscoverMcpServer } from './devMcpManager.ts';
import {
  addManualModelForActor,
  appendDiagnosticLogForActor,
  clearDiagnosticsForActor,
  createConversationForActor,
  createMcpServerForActor,
  createProviderForActor,
  deleteConversationForActor,
  deleteMcpServerForActor,
  deleteProviderForActor,
  DevModeStoreError,
  getDeveloperEncryptedMirrorTokenForActor,
  getDeveloperStateForActor,
  removeManualModelForActor,
  resolveProviderAndCredentialsForActor,
  saveProviderTestResultForActor,
  setMcpToolPermissionForActor,
  syncAndHydrateDeveloperStateForActor,
  updateDevModeSettingsForActor,
  updateMcpServerForActor,
  updateProviderForActor,
  updateTaskRoutingForActor,
  updateToolPermissionsForActor
} from './devModeStore.ts';
import { testAndDiscoverProviderModels } from './devProviderAdapters.ts';
import { DevEndpointSecurityError } from './devSecretStore.ts';
import {
  approveAndExecutePendingToolApprovalForActor,
  rejectPendingToolApprovalForActor
} from './devToolRegistry.ts';
import {
  deleteAgentUploadForActor,
  getAgentUploadsRootDir,
  getStoredAgentUploadForActor,
  listAgentUploadsForActor,
  MAX_AGENT_UPLOAD_BYTES,
  registerStreamedAgentUploadForActor
} from './devUploadManager.ts';

export function createProductionDevModeRouter(
  deps: ProductionStudioMiddlewareDeps
): express.Router {
  const router = express.Router();

  function handleRouteError(res: express.Response, err: unknown) {
    if (
      err instanceof DevModeStoreError ||
      err instanceof DevEndpointSecurityError ||
      err instanceof ProductionStudioError
    ) {
      res.status(err.statusCode).type('application/json').json({
        error: err.message,
        code: err.code
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Developer Mode operation failed.';
    res.status(400).type('application/json').json({
      error: message,
      code: 'DEV_MODE_ERROR'
    });
  }

  // 1. Developer Mode Full State, Encrypted Vault Sync & Settings
  router.get('/state', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const headerMirrorToken =
        typeof req.headers['x-voicelab-dev-vault-mirror'] === 'string'
          ? req.headers['x-voicelab-dev-vault-mirror']
          : null;
      const synced = await syncAndHydrateDeveloperStateForActor(actor, headerMirrorToken);
      res.status(200).type('application/json').json({
        state: synced.state,
        encryptedVaultToken: synced.encryptedVaultToken,
        restoredProvidersCount: synced.restoredProvidersCount
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/vault-sync', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const bodyMirrorToken =
        typeof req.body?.encryptedVaultToken === 'string'
          ? req.body.encryptedVaultToken
          : typeof req.headers['x-voicelab-dev-vault-mirror'] === 'string'
            ? req.headers['x-voicelab-dev-vault-mirror']
            : null;
      const synced = await syncAndHydrateDeveloperStateForActor(actor, bodyMirrorToken);
      res.status(200).type('application/json').json({
        state: synced.state,
        encryptedVaultToken: synced.encryptedVaultToken,
        restoredProvidersCount: synced.restoredProvidersCount
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/settings', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const settings = await updateDevModeSettingsForActor(actor, req.body || {});
      res.status(200).type('application/json').json({
        settings,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 2. Universal AI Providers CRUD & Live Connection Test / Model Discovery
  router.get('/providers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const state = getDeveloperStateForActor(actor);
      res.status(200).type('application/json').json({
        providers: state.providers,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/providers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const provider = await createProviderForActor(actor, req.body || {});
      await appendDiagnosticLogForActor(actor, {
        level: 'info',
        category: 'provider',
        providerId: provider.providerId,
        message: `Added AI provider "${provider.name}" (${provider.kind}, ${provider.baseUrl}).`
      });
      res.status(201).type('application/json').json({
        provider,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/providers/:providerId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const provider = await updateProviderForActor(
        actor,
        String(req.params.providerId || '').trim(),
        req.body || {}
      );
      res.status(200).type('application/json').json({
        provider,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/providers/:providerId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim();
      await deleteProviderForActor(actor, providerId);
      res.status(200).type('application/json').json({
        deleted: true,
        providerId,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  async function handleTestOrDiscover(req: express.Request, res: express.Response) {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim();
      const { provider, credentials } = resolveProviderAndCredentialsForActor(actor, providerId);
      const secrets = [credentials.apiKey, ...Object.values(credentials.customHeaders || {})];

      const testRes = await testAndDiscoverProviderModels(provider, credentials);
      const updated = await saveProviderTestResultForActor(
        actor,
        providerId,
        {
          connectionStatus: testRes.connectionStatus,
          lastError: testRes.ok ? null : testRes.message,
          lastLatencyMs: testRes.latencyMs,
          discoveredModels: testRes.ok ? testRes.models : undefined
        },
        secrets
      );

      await appendDiagnosticLogForActor(
        actor,
        {
          level: testRes.ok ? 'info' : 'error',
          category: 'models',
          providerId,
          message: `${provider.name}: ${testRes.message}`,
          detail: testRes.resolvedModelsUrl
        },
        secrets
      );

      res.status(200).type('application/json').json({
        provider: updated,
        testResult: testRes,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  }

  router.post('/providers/:providerId/test', deps.requireAuthenticatedSession, handleTestOrDiscover);
  router.post(
    '/providers/:providerId/discover-models',
    deps.requireAuthenticatedSession,
    handleTestOrDiscover
  );

  router.post(
    '/providers/:providerId/models/manual',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const provider = await addManualModelForActor(
          actor,
          String(req.params.providerId || '').trim(),
          req.body || {}
        );
        res.status(200).type('application/json').json({
          provider,
          encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
        });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.delete(
    '/providers/:providerId/models/manual/:modelId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const provider = await removeManualModelForActor(
          actor,
          String(req.params.providerId || '').trim(),
          decodeURIComponent(String(req.params.modelId || '').trim())
        );
        res.status(200).type('application/json').json({
          provider,
          encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
        });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  // 3. Task Routing & Tool Permissions
  router.patch('/task-routing', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const taskRouting = await updateTaskRoutingForActor(actor, req.body || {});
      res.status(200).type('application/json').json({
        taskRouting,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/permissions', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const updates = Array.isArray(req.body?.updates)
        ? req.body.updates
        : req.body?.tool
          ? [req.body]
          : [];
      const permissions = await updateToolPermissionsForActor(actor, updates);
      res.status(200).type('application/json').json({
        permissions,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 4. MCP Servers
  router.get('/mcp-servers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const state = getDeveloperStateForActor(actor);
      res.status(200).type('application/json').json({
        mcpServers: state.mcpServers,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/mcp-servers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const server = await createMcpServerForActor(actor, req.body || {});
      res.status(201).type('application/json').json({
        server,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/mcp-servers/:serverId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const server = await updateMcpServerForActor(
        actor,
        String(req.params.serverId || '').trim(),
        req.body || {}
      );
      res.status(200).type('application/json').json({
        server,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/mcp-servers/:serverId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const serverId = String(req.params.serverId || '').trim();
      await deleteMcpServerForActor(actor, serverId);
      res.status(200).type('application/json').json({
        deleted: true,
        serverId,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/mcp-servers/:serverId/test', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const server = await testAndDiscoverMcpServer(
        actor,
        String(req.params.serverId || '').trim()
      );
      res.status(200).type('application/json').json({
        server,
        encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch(
    '/mcp-servers/:serverId/tools/:toolName/permission',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const server = await setMcpToolPermissionForActor(
          actor,
          String(req.params.serverId || '').trim(),
          decodeURIComponent(String(req.params.toolName || '').trim()),
          req.body?.level
        );
        res.status(200).type('application/json').json({
          server,
          encryptedVaultToken: getDeveloperEncryptedMirrorTokenForActor(actor)
        });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  // 5. Selective Context Size Preview
  router.post('/context-preview', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const projectId =
        typeof req.body?.projectId === 'string' && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : null;
      let project = null;
      let projectMissing = false;
      if (projectId) {
        await ensureProductionProjectHydratedForActor(actor, projectId);
        try {
          project = getProductionProjectForActor(actor, projectId);
        } catch (err) {
          if (
            err instanceof ProductionStudioError &&
            err.code === 'PROJECT_NOT_FOUND' &&
            req.body?.projectSnapshot &&
            req.body.projectSnapshot.projectId === projectId
          ) {
            const recovered = await rehydrateProductionProjectFromClientSnapshot(
              actor,
              req.body.projectSnapshot
            );
            project = recovered.project;
          } else if (err instanceof ProductionStudioError && err.code === 'PROJECT_NOT_FOUND') {
            projectMissing = true;
          } else {
            throw err;
          }
        }
      }
      const conversationId =
        typeof req.body?.conversationId === 'string' && req.body.conversationId.trim()
          ? req.body.conversationId.trim()
          : null;
      let prevSnapshot = null;
      if (conversationId) {
        const state = getDeveloperStateForActor(actor);
        prevSnapshot = state.conversations.find((c) => c.conversationId === conversationId) || null;
      }
      const options = sanitizeContextOptions(req.body?.contextOptions || {});
      const { summary } = buildSelectiveProjectContext(project, options, prevSnapshot);
      res.status(200).type('application/json').json({ summary, projectMissing });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 6. Agent Conversations & Streaming Execution
  router.post('/conversations', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const conversation = await createConversationForActor(actor, req.body || {});
      res.status(201).type('application/json').json({ conversation });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete(
    '/conversations/:conversationId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const conversationId = String(req.params.conversationId || '').trim();
        await deleteConversationForActor(actor, conversationId);
        res.status(200).type('application/json').json({ deleted: true, conversationId });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.post(
    '/conversations/:conversationId/cancel',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const cancelled = cancelAgentConversationRun(
          actor,
          String(req.params.conversationId || '').trim()
        );
        res.status(200).type('application/json').json({ cancelled });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.post(
    '/conversations/:conversationId/messages',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      const conversationId = String(req.params.conversationId || '').trim();
      const wantsSse =
        req.query.stream === '1' ||
        String(req.headers.accept || '').toLowerCase().includes('text/event-stream');

      try {
        const actor = await deps.resolveCallerActor(req);
        const body = req.body || {};

        if (typeof body.projectId === 'string' && body.projectId.trim()) {
          const pid = body.projectId.trim();
          const exists = await ensureProductionProjectHydratedForActor(actor, pid);
          if (
            !exists &&
            body.projectSnapshot &&
            typeof body.projectSnapshot === 'object' &&
            body.projectSnapshot.projectId === pid
          ) {
            await rehydrateProductionProjectFromClientSnapshot(actor, body.projectSnapshot).catch(
              () => {}
            );
          }
        }

        if (!wantsSse) {
          const outcome = await runAgentConversationTurn({
            actor,
            conversationId,
            userPrompt: String(body.prompt || ''),
            uploadIds: Array.isArray(body.uploadIds) ? body.uploadIds : undefined,
            projectId: body.projectId,
            providerId: body.providerId,
            modelId: body.modelId,
            taskType: body.taskType,
            stream: false,
            contextOptions: body.contextOptions
          });
          res.status(200).type('application/json').json(outcome);
          return;
        }

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const clientAbort = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) {
            clientAbort.abort();
          }
        });

        const sendSse = (event: unknown) => {
          if (res.writableEnded) return;
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        };

        await runAgentConversationTurn({
          actor,
          conversationId,
          userPrompt: String(body.prompt || ''),
          uploadIds: Array.isArray(body.uploadIds) ? body.uploadIds : undefined,
          projectId: body.projectId,
          providerId: body.providerId,
          modelId: body.modelId,
          taskType: body.taskType,
          stream: true,
          contextOptions: body.contextOptions,
          externalSignal: clientAbort.signal,
          onEvent: sendSse
        });

        if (!res.writableEnded) {
          res.end();
        }
      } catch (err) {
        if (wantsSse && res.headersSent) {
          const msg = err instanceof Error ? err.message : 'Agent request failed.';
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'error', message: msg })}\n\n`);
            res.end();
          }
          return;
        }
        handleRouteError(res, err);
      }
    }
  );

  // 7. Destructive-Confirmed Diff Proposal Accept / Reject
  router.post(
    '/projects/:projectId/proposals/:revisionId/accept',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        const revisionId = String(req.params.revisionId || '').trim();
        const revisions = listProjectRevisionsForActor(actor, projectId);
        const target = revisions.find((r) => r.revisionId === revisionId);
        if (!target) {
          res.status(404).type('application/json').json({
            error: 'Revision proposal not found.',
            code: 'REVISION_NOT_FOUND'
          });
          return;
        }
        const devState = getDeveloperStateForActor(actor);
        const isDestructive =
          devState.settings.confirmDestructiveActions &&
          (target.mode === 'scene-delete' || target.mode === 'layer-delete');
        if (isDestructive && req.body?.confirmDestructive !== true) {
          res.status(409).type('application/json').json({
            error:
              'Explicit confirmation is required before executing a destructive scene or layer deletion.',
            code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED'
          });
          return;
        }

        const result = await acceptProjectRevisionForActor(actor, projectId, revisionId);
        res.status(200).type('application/json').json(result);
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/proposals/:revisionId/reject',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const result = await rejectProjectRevisionForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.revisionId || '').trim()
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  // 7b. Level 2 & Level 3 Server-Side Pending Tool Action Approval / Rejection
  router.post(
    '/tool-approvals/:approvalId/approve',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const approvalId = String(req.params.approvalId || '').trim();
        const result = await approveAndExecutePendingToolApprovalForActor(actor, approvalId);
        res.status(200).type('application/json').json(result);
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.post(
    '/tool-approvals/:approvalId/reject',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const approvalId = String(req.params.approvalId || '').trim();
        const approval = await rejectPendingToolApprovalForActor(actor, approvalId);
        res.status(200).type('application/json').json({ approval });
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  // 8. Clear Diagnostics Logs
  router.delete('/diagnostics', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      await clearDiagnosticsForActor(actor);
      res.status(200).type('application/json').json({ cleared: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 9. Universal Agent File & Media Streaming Disk Upload Endpoints
  const stagingUploadStorage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      const stagingDir = path.join(getAgentUploadsRootDir(), '_staging');
      fs.mkdirSync(stagingDir, { recursive: true });
      cb(null, stagingDir);
    },
    filename: (_req, _file, cb) => {
      cb(
        null,
        `stage_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}.part`
      );
    }
  });

  const uploadStreamMiddleware = multer({
    storage: stagingUploadStorage,
    limits: {
      fileSize: MAX_AGENT_UPLOAD_BYTES,
      files: 1
    }
  });

  router.post(
    '/uploads',
    deps.requireAuthenticatedSession,
    (req, res, next) => {
      uploadStreamMiddleware.single('file')(req, res, (err: any) => {
        if (err) {
          const message =
            err?.code === 'LIMIT_FILE_SIZE'
              ? `File exceeds the maximum 50 MB upload limit.`
              : err?.message || 'File upload failed.';
          res.status(err?.code === 'LIMIT_FILE_SIZE' ? 413 : 400).type('application/json').json({
            error: message,
            code: 'UPLOAD_STREAM_ERROR'
          });
          return;
        }
        next();
      });
    },
    async (req, res) => {
      const file = req.file;
      if (!file) {
        res.status(400).type('application/json').json({
          error: 'No file received in multipart field "file".',
          code: 'MISSING_UPLOAD_FILE'
        });
        return;
      }
      try {
        const actor = await deps.resolveCallerActor(req);
        const conversationId =
          typeof req.body?.conversationId === 'string' && req.body.conversationId.trim()
            ? req.body.conversationId.trim()
            : null;
        const upload = await registerStreamedAgentUploadForActor({
          actor,
          tempDiskPath: file.path,
          originalName: file.originalname,
          declaredMimeType: file.mimetype,
          sizeBytes: file.size,
          conversationId
        });
        await appendDiagnosticLogForActor(actor, {
          level: 'info',
          category: 'agent',
          message: `Uploaded attachment "${upload.originalName}" (${upload.category}, ${(upload.sizeBytes / 1024).toFixed(1)} KB) -> ${upload.uploadId}`
        });
        res.status(201).type('application/json').json({ upload });
      } catch (err) {
        try {
          if (file?.path && fs.existsSync(file.path)) {
            fs.unlinkSync(file.path);
          }
        } catch {
          // Ignore cleanup errors
        }
        handleRouteError(res, err);
      }
    }
  );

  router.get('/uploads', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const conversationId =
        typeof req.query.conversationId === 'string' && req.query.conversationId.trim()
          ? req.query.conversationId.trim()
          : null;
      const uploads = listAgentUploadsForActor(actor, conversationId);
      res.status(200).type('application/json').json({ uploads });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/uploads/:uploadId/content', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const uploadId = String(req.params.uploadId || '').trim();
      const { record, diskPath } = getStoredAgentUploadForActor(actor, uploadId);
      res.setHeader('Content-Type', record.mimeType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${record.safeName.replace(/"/g, '')}"`
      );
      const stream = fs.createReadStream(diskPath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(404).end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/uploads/:uploadId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const uploadId = String(req.params.uploadId || '').trim();
      const result = deleteAgentUploadForActor(actor, uploadId);
      res.status(200).type('application/json').json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  return router;
}
