import express from 'express';
import type { ProductionStudioMiddlewareDeps } from '../productionStudioRoutes.ts';
import {
  acceptProjectRevisionForActor,
  getProductionProjectForActor,
  listProjectRevisionsForActor,
  ProductionStudioError,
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
  getDeveloperStateForActor,
  removeManualModelForActor,
  resolveProviderAndCredentialsForActor,
  saveProviderTestResultForActor,
  setMcpToolPermissionForActor,
  updateDevModeSettingsForActor,
  updateMcpServerForActor,
  updateProviderForActor,
  updateTaskRoutingForActor,
  updateToolPermissionsForActor
} from './devModeStore.ts';
import { testAndDiscoverProviderModels } from './devProviderAdapters.ts';
import { DevEndpointSecurityError } from './devSecretStore.ts';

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

  // 1. Developer Mode Full State & Settings
  router.get('/state', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const state = getDeveloperStateForActor(actor);
      res.status(200).type('application/json').json({ state });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/settings', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const settings = await updateDevModeSettingsForActor(actor, req.body || {});
      res.status(200).type('application/json').json({ settings });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 2. Universal AI Providers CRUD & Live Connection Test / Model Discovery
  router.get('/providers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const state = getDeveloperStateForActor(actor);
      res.status(200).type('application/json').json({ providers: state.providers });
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
      res.status(201).type('application/json').json({ provider });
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
      res.status(200).type('application/json').json({ provider });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/providers/:providerId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const providerId = String(req.params.providerId || '').trim();
      await deleteProviderForActor(actor, providerId);
      res.status(200).type('application/json').json({ deleted: true, providerId });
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
        testResult: testRes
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
        res.status(200).type('application/json').json({ provider });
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
        res.status(200).type('application/json').json({ provider });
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
      res.status(200).type('application/json').json({ taskRouting });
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
      res.status(200).type('application/json').json({ permissions });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // 4. MCP Servers
  router.get('/mcp-servers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const state = getDeveloperStateForActor(actor);
      res.status(200).type('application/json').json({ mcpServers: state.mcpServers });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/mcp-servers', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const server = await createMcpServerForActor(actor, req.body || {});
      res.status(201).type('application/json').json({ server });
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
      res.status(200).type('application/json').json({ server });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/mcp-servers/:serverId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const serverId = String(req.params.serverId || '').trim();
      await deleteMcpServerForActor(actor, serverId);
      res.status(200).type('application/json').json({ deleted: true, serverId });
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
      res.status(200).type('application/json').json({ server });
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
        res.status(200).type('application/json').json({ server });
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
      const project = projectId ? getProductionProjectForActor(actor, projectId) : null;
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
      res.status(200).type('application/json').json({ summary });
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

        if (!wantsSse) {
          const outcome = await runAgentConversationTurn({
            actor,
            conversationId,
            userPrompt: String(body.prompt || ''),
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
        const isDestructive =
          target.mode === 'scene-delete' || target.mode === 'layer-delete';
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

  return router;
}
