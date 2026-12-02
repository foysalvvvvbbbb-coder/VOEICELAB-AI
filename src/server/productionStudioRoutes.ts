import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import type {
  ProductionAspectRatio,
  ProductionEntryMode,
  ProductionProjectTemplate,
  ProductionStorageProviderId
} from '../types/productionStudio.ts';
import type { CallerActorContext } from './externalStudioStore.ts';
import {
  getMcpToolContractSpecs,
  listAiBridgeProviders
} from './productionAiAdapter.ts';
import { listProductionStorageProviders } from './productionStorageAdapter.ts';
import { listImportableVoiceLabAudioForActor } from './productionVoiceLabAdapter.ts';
import { createProductionDevModeRouter } from './devMode/devModeRoutes.ts';
import { createProductionPhase6Router } from './phase6/phase6Routes.ts';
import { discoverProductionToolRegistryForActor } from './mediaProduction/productionToolCatalog.ts';
import {
  generateAuthorizedClonedVoiceSpeech,
  generateValidatedTtsAudio,
  listAvailableVoiceStudioCapabilities,
  produceFullProjectVoiceOver
} from './mediaProduction/voiceProductionService.ts';
import { generateProjectSubtitles } from './mediaProduction/subtitleProductionService.ts';
import {
  generateProjectBackgroundMusic,
  generateProjectSoundEffect,
  listSoundAndMusicPresets,
  mixAndSynchronizeProjectAudio
} from './mediaProduction/soundAudioProductionService.ts';
import {
  listSharedLibraryAssets,
  materializeSharedAssetIntoProject,
  type SharedAssetCategory
} from './mediaProduction/sharedAssetLibrary.ts';
import {
  applyPronunciationLexiconForTts,
  deletePronunciationEntryForActor,
  listPronunciationEntriesForActor,
  upsertPronunciationEntryForActor,
  type PronunciationCategory,
  type PronunciationLanguage
} from './mediaProduction/pronunciationDictionaryStore.ts';
import {
  attachAudioAssetsToProjectTimelineSafe,
  attachMediaAssetToScene,
  buildPreviewProjectComposition,
  getCompleteProjectTimeline,
  updateTimelineSceneDirect,
  updateTimelineSubtitlesDirect,
  validateProjectBeforeRender
} from './mediaProduction/timelineIntegrationService.ts';
import {
  discoverVisualGenerationProviders,
  generateVisualAssetForProject
} from './mediaProduction/visualGenerationService.ts';
import {
  acceptProjectRevisionForActor,
  buildProductionManifest,
  compareProjectVersionForActor,
  createProductionProject,
  createProjectRevisionProposalForActor,
  deleteProductionProject,
  deleteProjectAssetForActor,
  duplicateProductionProject,
  ensureProductionProjectHydratedForActor,
  exportProductionProjectAsZip,
  getProductionProjectForActor,
  getProductionStudioSettings,
  hydrateProductionProjectsForActor,
  importAiProjectForActor,
  importOrUpdateSceneForActor,
  importProductionProjectFromManifest,
  importProductionProjectFromZip,
  importSrtIntoProjectForActor,
  importVoiceLabTtsAudioIntoProject,
  interpretAiBundleForActor,
  listProductionProjectsForActor,
  listProjectAssetsForActor,
  listProjectRevisionsForActor,
  migrateAndCleanProjectLegacySceneReferences,
  patchProjectLayerForActor,
  PRODUCTION_PROJECT_TEMPLATES,
  ProductionStudioError,
  readProjectAssetForActor,
  rehydrateProductionProjectFromClientSnapshot,
  rejectProjectRevisionForActor,
  renameProjectAssetForActor,
  restoreProductionProjectVersion,
  saveProjectAssetForActor,
  saveProjectImageAsset,
  setProjectStorageProviderForActor,
  updateProductionProject,
  updateProductionStudioSettings,
  validateProjectCodeForActor
} from './productionStudioStore.ts';
import {
  applyInstructionToProductionRunForActor,
  applySelectiveAiRevisionForActor,
  cancelProductionRunForActor,
  getProductionRunForActor,
  listProductionRunsForProjectForActor,
  pauseProductionRunForActor,
  PRODUCTION_PIPELINE_STAGE_DEFS,
  resumeProductionRunForActor,
  retryFailedProductionStageForActor,
  startProductionRunForActor
} from './productionPipelineEngine.ts';
import { validateProductionCodeBundle } from '../utils/productionAiInterpreter.ts';

export interface ProductionStudioMiddlewareDeps {
  requireAuthenticatedSession: express.RequestHandler;
  resolveCallerActor: (req: express.Request) => Promise<CallerActorContext>;
}

export function createProductionStudioRouter(
  deps: ProductionStudioMiddlewareDeps
): express.Router {
  const router = express.Router();

  const uploadZipMemory = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 15 * 1024 * 1024,
      files: 1
    }
  });

  function handleZipUploadMiddleware(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    uploadZipMemory.single('archive')(req, res, (err: any) => {
      if (err) {
        const message =
          err?.code === 'LIMIT_FILE_SIZE'
            ? 'ZIP archive exceeds the 15 MB maximum upload limit.'
            : err?.message || 'ZIP archive upload failed.';
        res.status(400).type('application/json').json({
          error: message,
          code: 'ZIP_UPLOAD_ERROR'
        });
        return;
      }
      next();
    });
  }

  const uploadImageMemory = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: 1
    }
  });

  function handleImageUploadMiddleware(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    uploadImageMemory.single('image')(req, res, (err: any) => {
      if (err) {
        const message =
          err?.code === 'LIMIT_FILE_SIZE'
            ? 'Image file exceeds the 5 MB upload limit.'
            : err?.message || 'Image upload failed.';
        res.status(400).type('application/json').json({
          error: message,
          code: 'IMAGE_UPLOAD_ERROR'
        });
        return;
      }
      next();
    });
  }

  const uploadMediaAssetMemory = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 1
    }
  });

  function handleMediaAssetUploadMiddleware(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    uploadMediaAssetMemory.single('file')(req, res, (err: any) => {
      if (err) {
        const message =
          err?.code === 'LIMIT_FILE_SIZE'
            ? 'Media file exceeds the 50 MB upload limit.'
            : err?.message || 'Asset upload failed.';
        res.status(400).type('application/json').json({
          error: message,
          code: 'ASSET_UPLOAD_ERROR'
        });
        return;
      }
      next();
    });
  }

  function sendRouterError(res: express.Response, err: unknown) {
    if (err instanceof ProductionStudioError) {
      res.status(err.statusCode).type('application/json').json({
        error: err.message,
        code: err.code
      });
      return;
    }
    const msg = err instanceof Error ? err.message : 'AI Production Studio operation failed.';
    res.status(400).type('application/json').json({
      error: msg,
      code: 'PRODUCTION_STUDIO_ERROR'
    });
  }

  // 1. Starter templates
  router.get('/templates', (_req, res) => {
    res.status(200).type('application/json').json({
      templates: PRODUCTION_PROJECT_TEMPLATES
    });
  });

  // 1B. Bundled OFL Noto fonts (Bengali & Latin) so sandboxed Preview uses the exact same TTF fonts as FFmpeg export
  const ALLOWED_BUNDLED_FONTS = new Set([
    'NotoSansBengali-Regular.ttf',
    'NotoSansBengali-Bold.ttf',
    'NotoSans-Regular.ttf',
    'NotoSans-Bold.ttf'
  ]);
  router.get('/fonts/:fontFile', (req, res) => {
    const fileName = String(req.params.fontFile || '').trim();
    if (!ALLOWED_BUNDLED_FONTS.has(fileName)) {
      res.status(404).type('application/json').json({ error: 'Font not found.' });
      return;
    }
    const fontPath = path.resolve(process.cwd(), 'src', 'server', 'assets', 'fonts', fileName);
    if (!fs.existsSync(fontPath)) {
      res.status(404).type('application/json').json({ error: 'Bundled font file missing on server.' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Type', 'font/ttf');
    res.sendFile(fontPath);
  });

  // 2. Caller Studio Settings
  router.get('/settings', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const settings = getProductionStudioSettings(actor);
      res.status(200).type('application/json').json({ settings });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.patch('/settings', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const settings = await updateProductionStudioSettings(actor, req.body || {});
      res.status(200).type('application/json').json({ settings });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 3. Project List & Create
  router.get('/projects', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      await hydrateProductionProjectsForActor(actor);
      const projects = listProductionProjectsForActor(actor);
      res.status(200).type('application/json').json({ projects });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/projects', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const body = req.body || {};
      const project = await createProductionProject({
        actor,
        name: String(body.name || '').trim(),
        description: typeof body.description === 'string' ? body.description : undefined,
        templateId: body.templateId as ProductionProjectTemplate['templateId'] | undefined,
        entryMode: body.entryMode as ProductionEntryMode | undefined,
        aspectRatio: body.aspectRatio as ProductionAspectRatio | undefined,
        tags: Array.isArray(body.tags) ? body.tags : undefined
      });
      res.status(201).type('application/json').json({ project });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 4. Import JSON Manifest & Import ZIP Bundle (defined BEFORE :projectId routes)
  router.post('/projects/import/json', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const body = req.body || {};
      const manifestPayload = body.manifest !== undefined ? body.manifest : body;
      const project = await importProductionProjectFromManifest({
        actor,
        rawManifest: manifestPayload,
        overrideName: typeof body.overrideName === 'string' ? body.overrideName : undefined,
        importedVia: body.importedVia === 'ai-bridge' ? 'ai-bridge' : 'json-import'
      });
      res.status(201).type('application/json').json({ project });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/import/zip',
    deps.requireAuthenticatedSession,
    handleZipUploadMiddleware,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        if (!req.file?.buffer) {
          res.status(400).type('application/json').json({
            error: 'Please attach a .zip archive file under the "archive" field.',
            code: 'ZIP_FILE_REQUIRED'
          });
          return;
        }
        const overrideName =
          typeof req.body?.overrideName === 'string' ? req.body.overrideName : undefined;
        const project = await importProductionProjectFromZip({
          actor,
          zipBuffer: req.file.buffer,
          overrideName
        });
        res.status(201).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 4B. Rehydrate an open project from browser mirror after an ephemeral server restart (preserves permanent Project ID)
  router.post('/projects/rehydrate', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const snapshot = req.body?.project ?? req.body;
      const out = await rehydrateProductionProjectFromClientSnapshot(actor, snapshot);
      res.status(200).type('application/json').json(out);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // Automatically hydrate any :projectId from durable vault (workspace seed / Cloud Firestore) if ephemeral disk was wiped
  router.param('projectId', (req, _res, next, rawProjectId) => {
    const pid = String(rawProjectId || '').trim();
    if (!pid) {
      next();
      return;
    }
    void deps
      .resolveCallerActor(req)
      .then((actor) => {
        if (actor && (actor.uid || actor.sessionId)) {
          return ensureProductionProjectHydratedForActor(actor, pid);
        }
        return false;
      })
      .catch(() => {})
      .finally(() => {
        next();
      });
  });

  // 5. Single Project Read, Save/Update, Duplicate, Restore, Export, Delete
  router.get('/projects/:projectId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const project = getProductionProjectForActor(actor, String(req.params.projectId || '').trim());
      res.status(200).type('application/json').json({ project });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.patch('/projects/:projectId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const project = await updateProductionProject(
        actor,
        String(req.params.projectId || '').trim(),
        req.body || {}
      );
      res.status(200).type('application/json').json({ project });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/projects/:projectId/duplicate', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const newName = typeof req.body?.name === 'string' ? req.body.name : undefined;
      const project = await duplicateProductionProject(
        actor,
        String(req.params.projectId || '').trim(),
        newName
      );
      res.status(201).type('application/json').json({ project });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/:projectId/versions/:versionId/restore',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const project = await restoreProductionProjectVersion(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.versionId || '').trim()
        );
        res.status(200).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/versions/:versionId/compare',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const comparison = compareProjectVersionForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.versionId || '').trim()
        );
        res.status(200).type('application/json').json({ comparison });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get('/projects/:projectId/export/json', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const project = getProductionProjectForActor(actor, String(req.params.projectId || '').trim());
      const manifest = buildProductionManifest(project);
      if (req.query.download === '1' || req.query.download === 'true') {
        const safeBase =
          project.name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') ||
          project.projectId;
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${safeBase}.manifest.json"`
        );
      }
      res.status(200).type('application/json').json(manifest);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.get('/projects/:projectId/export/zip', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const { filename, zipBuffer } = exportProductionProjectAsZip(
        actor,
        String(req.params.projectId || '').trim()
      );
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(zipBuffer);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.delete('/projects/:projectId', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const projectId = String(req.params.projectId || '').trim();
      await deleteProductionProject(actor, projectId);
      res.status(200).type('application/json').json({ ok: true, deletedProjectId: projectId });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  // 6. Ownership-verified Image / Graphic Asset Upload & Read (Phase 3 Visual Editor)
  router.post(
    '/projects/:projectId/assets/image',
    deps.requireAuthenticatedSession,
    handleImageUploadMiddleware,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        if (!req.file?.buffer) {
          res.status(400).type('application/json').json({
            error: 'Please attach a PNG, JPG, WEBP, GIF, or SVG file under the "image" field.',
            code: 'IMAGE_FILE_REQUIRED'
          });
          return;
        }
        const replaceAssetId =
          typeof req.body?.replaceAssetId === 'string'
            ? req.body.replaceAssetId.trim()
            : undefined;
        const result = await saveProjectImageAsset(
          actor,
          String(req.params.projectId || '').trim(),
          {
            buffer: req.file.buffer,
            originalName: req.file.originalname || 'image.png',
            mimeType: req.file.mimetype || 'image/png',
            replaceAssetId: replaceAssetId || undefined
          }
        );
        res.status(201).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/assets/:assetId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const assetData = await readProjectAssetForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.assetId || '').trim()
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline';");
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('Content-Length', String(assetData.buffer.length));
        res.status(200).type(assetData.mimeType).send(assetData.buffer);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 7. Phase 4: Storage Providers, Unified Multi-Media Asset Manager, VoiceLab TTS Adapter & SRT Import
  router.get('/storage-providers', deps.requireAuthenticatedSession, (_req, res) => {
    res.status(200).type('application/json').json({
      providers: listProductionStorageProviders()
    });
  });

  router.patch(
    '/projects/:projectId/storage-provider',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const providerId = String(req.body?.providerId || '').trim() as ProductionStorageProviderId;
        const project = await setProjectStorageProviderForActor(
          actor,
          String(req.params.projectId || '').trim(),
          providerId
        );
        res.status(200).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/assets',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const data = listProjectAssetsForActor(
          actor,
          String(req.params.projectId || '').trim()
        );
        res.status(200).type('application/json').json(data);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/assets/upload',
    deps.requireAuthenticatedSession,
    handleMediaAssetUploadMiddleware,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        if (!req.file?.buffer) {
          res.status(400).type('application/json').json({
            error: 'Please attach a valid media file under the "file" field.',
            code: 'ASSET_FILE_REQUIRED'
          });
          return;
        }
        const replaceAssetId =
          typeof req.body?.replaceAssetId === 'string'
            ? req.body.replaceAssetId.trim()
            : undefined;
        const storageProviderId =
          typeof req.body?.storageProviderId === 'string' && req.body.storageProviderId.trim()
            ? (req.body.storageProviderId.trim() as ProductionStorageProviderId)
            : undefined;
        const result = await saveProjectAssetForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            buffer: req.file.buffer,
            originalName: req.file.originalname || 'media.bin',
            mimeType: req.file.mimetype || 'application/octet-stream',
            replaceAssetId: replaceAssetId || undefined,
            storageProviderId
          }
        );
        res.status(201).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/assets/:assetId/replace',
    deps.requireAuthenticatedSession,
    handleMediaAssetUploadMiddleware,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        if (!req.file?.buffer) {
          res.status(400).type('application/json').json({
            error: 'Please attach a replacement file under the "file" field.',
            code: 'ASSET_FILE_REQUIRED'
          });
          return;
        }
        const result = await saveProjectAssetForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            buffer: req.file.buffer,
            originalName: req.file.originalname || 'replacement.bin',
            mimeType: req.file.mimetype || 'application/octet-stream',
            replaceAssetId: String(req.params.assetId || '').trim()
          }
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.patch(
    '/projects/:projectId/assets/:assetId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const result = await renameProjectAssetForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.assetId || '').trim(),
          String(req.body?.name || '')
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.delete(
    '/projects/:projectId/assets/:assetId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const result = await deleteProjectAssetForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.assetId || '').trim()
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get('/voicelab-audio', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const items = listImportableVoiceLabAudioForActor(actor);
      res.status(200).type('application/json').json({ items });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/:projectId/assets/import-voicelab',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const sourceId = String(req.body?.sourceId || '').trim();
        const sourceType =
          req.body?.sourceType === 'external-voice-studio'
            ? 'external-voice-studio'
            : 'voicelab-tts';
        const result = await importVoiceLabTtsAudioIntoProject(
          actor,
          String(req.params.projectId || '').trim(),
          {
            sourceId,
            sourceType,
            addToTimeline: Boolean(req.body?.addToTimeline),
            addToSceneId:
              typeof req.body?.addToSceneId === 'string' && req.body.addToSceneId.trim()
                ? req.body.addToSceneId.trim()
                : undefined
          }
        );
        res.status(201).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/subtitles/import-srt',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const result = await importSrtIntoProjectForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            rawSrt: String(req.body?.rawSrt || ''),
            filename:
              typeof req.body?.filename === 'string' ? req.body.filename.trim() : undefined,
            createTextLayersInSceneId:
              typeof req.body?.createTextLayersInSceneId === 'string' &&
              req.body.createTextLayersInSceneId.trim()
                ? req.body.createTextLayersInSceneId.trim()
                : undefined
          }
        );
        res.status(201).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 8. Phase 5: AI Bridge Adapters, MCP Contract, Safe Interpreter, Code Validation, Scene/Layer Patching & Revisions
  router.get('/ai-bridge/adapters', deps.requireAuthenticatedSession, (_req, res) => {
    res.status(200).type('application/json').json({
      providers: listAiBridgeProviders(),
      mcpTools: getMcpToolContractSpecs()
    });
  });

  router.post('/ai-bridge/validate', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const body = req.body || {};
      // Validate raw bundle or standalone code fields safely
      if (body.rawInput || body.manifest || body.scenes || body.format === 'srt-subtitle' || body.format === 'svg-graphic') {
        const interpreted = interpretAiBundleForActor(actor, body);
        res.status(200).type('application/json').json({
          valid: interpreted.valid,
          detectedFormat: interpreted.detectedFormat,
          entryMode: interpreted.entryMode,
          sceneSummaries: interpreted.sceneSummaries,
          extractedLayerCount: interpreted.extractedLayerCount,
          errors: interpreted.errors,
          warnings: interpreted.warnings,
          securityFindings: interpreted.securityFindings
        });
        return;
      }
      const codeReport = validateProductionCodeBundle({
        entryMode: body.entryMode,
        reactCode: body.reactCode,
        htmlCode: body.htmlCode,
        cssCode: body.cssCode,
        jsCode: body.jsCode,
        svgMarkup: body.svgMarkup,
        scenesJson: typeof body.scenesJson === 'string' ? body.scenesJson : undefined
      });
      res.status(200).type('application/json').json({
        valid: codeReport.valid,
        detectedFormat: codeReport.entryMode === 'html' ? 'html-css-js' : 'react-tsx',
        entryMode: codeReport.entryMode,
        compiledJsLength: codeReport.compiledJsLength,
        errors: codeReport.issues.filter((i) => i.severity === 'error').map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`),
        warnings: codeReport.issues.filter((i) => i.severity === 'warning').map((i) => i.message),
        securityFindings: codeReport.securityFindings
      });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/ai-bridge/interpret', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const interpreted = interpretAiBundleForActor(actor, req.body || {});
      res.status(200).type('application/json').json({ interpreted });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/ai-bridge/import', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const result = await importAiProjectForActor(actor, req.body || {});
      res.status(201).type('application/json').json(result);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/:projectId/code/validate',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const report = validateProjectCodeForActor(
          actor,
          String(req.params.projectId || '').trim(),
          req.body || {}
        );
        res.status(200).type('application/json').json({ report });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/scenes/import',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const project = await importOrUpdateSceneForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            scene: req.body?.scene || req.body,
            replaceSceneId:
              typeof req.body?.replaceSceneId === 'string' ? req.body.replaceSceneId.trim() : undefined,
            createVersionSnapshot: Boolean(req.body?.createVersionSnapshot),
            versionMessage:
              typeof req.body?.versionMessage === 'string' ? req.body.versionMessage : undefined
          }
        );
        res.status(200).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.patch(
    '/projects/:projectId/scenes/:sceneId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const sceneId = String(req.params.sceneId || '').trim();
        const project = await importOrUpdateSceneForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            scene: { ...(req.body || {}), sceneId },
            replaceSceneId: sceneId,
            createVersionSnapshot: Boolean(req.body?.createVersionSnapshot),
            versionMessage:
              typeof req.body?.versionMessage === 'string' ? req.body.versionMessage : undefined
          }
        );
        res.status(200).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.patch(
    '/projects/:projectId/scenes/:sceneId/layers/:layerId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const project = await patchProjectLayerForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.sceneId || '').trim(),
          String(req.params.layerId || '').trim(),
          req.body || {}
        );
        res.status(200).type('application/json').json({ project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get(
    '/projects/:projectId/revisions',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const revisions = listProjectRevisionsForActor(
          actor,
          String(req.params.projectId || '').trim()
        );
        res.status(200).type('application/json').json({ revisions });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/revisions/preview',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const revision = await createProjectRevisionProposalForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            sourceLabel: typeof req.body?.sourceLabel === 'string' ? req.body.sourceLabel : undefined,
            providerId: req.body?.providerId,
            patch: req.body?.patch || req.body
          }
        );
        res.status(201).type('application/json').json({ revision });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/revisions/:revisionId/accept',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const result = await acceptProjectRevisionForActor(
          actor,
          String(req.params.projectId || '').trim(),
          String(req.params.revisionId || '').trim()
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/revisions/:revisionId/reject',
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
        sendRouterError(res, err);
      }
    }
  );

  // 9. Autonomous AI Production Pipeline (12-Stage Live Workspace) & Selective Scene Revision
  router.get('/production-stages', deps.requireAuthenticatedSession, (_req, res) => {
    res.status(200).type('application/json').json({
      stages: PRODUCTION_PIPELINE_STAGE_DEFS
    });
  });

  router.get(
    '/projects/:projectId/production-runs',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const runs = listProductionRunsForProjectForActor(
          actor,
          String(req.params.projectId || '').trim()
        );
        res.status(200).type('application/json').json({ runs });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/production-runs',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const body = req.body || {};
        const result = await startProductionRunForActor({
          actor,
          projectId: String(req.params.projectId || '').trim(),
          prompt: String(body.prompt || '').trim(),
          targetSceneIds: Array.isArray(body.targetSceneIds) ? body.targetSceneIds : undefined,
          preserveSceneIds: Array.isArray(body.preserveSceneIds) ? body.preserveSceneIds : undefined,
          awaitCompletion: Boolean(body.awaitCompletion),
          simulateFailStageId: body.simulateFailStageId
        });
        res.status(201).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get(
    '/production-runs/:runId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const run = getProductionRunForActor(actor, String(req.params.runId || '').trim());
        const project = getProductionProjectForActor(actor, run.projectId);
        res.status(200).type('application/json').json({ run, project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/production-runs/:runId/pause',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const run = await pauseProductionRunForActor(actor, String(req.params.runId || '').trim());
        const project = getProductionProjectForActor(actor, run.projectId);
        res.status(200).type('application/json').json({ run, project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/production-runs/:runId/resume',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const run = await resumeProductionRunForActor(
          actor,
          String(req.params.runId || '').trim(),
          Boolean(req.body?.awaitCompletion)
        );
        const project = getProductionProjectForActor(actor, run.projectId);
        res.status(200).type('application/json').json({ run, project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/production-runs/:runId/cancel',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const run = await cancelProductionRunForActor(actor, String(req.params.runId || '').trim());
        const project = getProductionProjectForActor(actor, run.projectId);
        res.status(200).type('application/json').json({ run, project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/production-runs/:runId/retry',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const run = await retryFailedProductionStageForActor(
          actor,
          String(req.params.runId || '').trim(),
          Boolean(req.body?.awaitCompletion)
        );
        const project = getProductionProjectForActor(actor, run.projectId);
        res.status(200).type('application/json').json({ run, project });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/production-runs/:runId/instruct',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const body = req.body || {};
        const result = await applyInstructionToProductionRunForActor({
          actor,
          runId: String(req.params.runId || '').trim(),
          instruction: String(body.instruction || '').trim(),
          targetSceneIds: Array.isArray(body.targetSceneIds) ? body.targetSceneIds : undefined,
          preserveSceneIds: Array.isArray(body.preserveSceneIds) ? body.preserveSceneIds : undefined,
          awaitCompletion: Boolean(body.awaitCompletion)
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/ai-revise',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const body = req.body || {};
        const result = await applySelectiveAiRevisionForActor(
          actor,
          String(req.params.projectId || '').trim(),
          {
            instruction: String(body.instruction || '').trim(),
            targetSceneIds: Array.isArray(body.targetSceneIds) ? body.targetSceneIds : undefined,
            preserveSceneIds: Array.isArray(body.preserveSceneIds) ? body.preserveSceneIds : undefined,
            reRenderVideo: Boolean(body.reRenderVideo)
          }
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 10. Autonomous Media Production Tools Registry, Voice Studio, SRT, SFX/BGM, Asset Library & Pronunciation Dictionary
  router.get('/tools/registry', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const registry = await discoverProductionToolRegistryForActor(actor);
      res.status(200).type('application/json').json(registry);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.get('/voice/capabilities', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const capabilities = listAvailableVoiceStudioCapabilities(actor);
      res.status(200).type('application/json').json(capabilities);
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/:projectId/voice/generate-tts',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateValidatedTtsAudio(actor, {
          text: String(body.text || ''),
          language: body.language ? String(body.language) : undefined,
          voiceId: body.voiceId ? String(body.voiceId) : undefined,
          speakingSpeed: typeof body.speakingSpeed === 'number' ? body.speakingSpeed : undefined,
          emotionStyle: body.emotionStyle,
          projectId,
          attachToTimeline: body.attachToTimeline !== false
        });
        res.status(200).type('application/json').json({
          engineUsed: result.engineUsed,
          voiceUsed: result.voiceUsed,
          language: result.language,
          durationSec: result.durationSec,
          integrity: result.integrity,
          pronunciationReport: result.pronunciationReport,
          segments: result.segments,
          asset: result.savedAsset,
          project: result.project
        });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/voice/clone-speak',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateAuthorizedClonedVoiceSpeech(actor, {
          savedVoiceId: String(body.savedVoiceId || ''),
          text: String(body.text || ''),
          language: body.language,
          speakingSpeed: typeof body.speakingSpeed === 'number' ? body.speakingSpeed : undefined,
          projectId,
          attachToTimeline: body.attachToTimeline !== false
        });
        res.status(200).type('application/json').json({
          engineUsed: result.engineUsed,
          voiceUsed: result.voiceUsed,
          durationSec: result.durationSec,
          integrity: result.integrity,
          asset: result.savedAsset,
          project: result.project
        });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/voice/produce-voiceover',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await produceFullProjectVoiceOver(actor, {
          projectId,
          language: body.language ? String(body.language) : undefined,
          voiceId: body.voiceId ? String(body.voiceId) : undefined,
          speakingSpeed: typeof body.speakingSpeed === 'number' ? body.speakingSpeed : undefined,
          emotionStyle: body.emotionStyle,
          syncSceneDurationsToSpeech: body.syncSceneDurationsToSpeech !== false
        });
        res.status(200).type('application/json').json({
          engineUsed: result.engineUsed,
          voiceUsed: result.voiceUsed,
          durationSec: result.durationSec,
          integrity: result.integrity,
          segments: result.segments,
          asset: result.savedAsset,
          project: result.project
        });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/subtitles/generate',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateProjectSubtitles(actor, {
          projectId,
          audioAssetId: body.audioAssetId ? String(body.audioAssetId) : undefined,
          language: body.language ? String(body.language) : undefined,
          preferAsr: Boolean(body.preferAsr),
          burnedInEnabled: body.burnedInEnabled !== false,
          stylePreset: body.stylePreset,
          position: body.position
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get('/audio/presets', deps.requireAuthenticatedSession, (_req, res) => {
    res.status(200).type('application/json').json(listSoundAndMusicPresets());
  });

  router.post(
    '/projects/:projectId/audio/sfx',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateProjectSoundEffect(actor, {
          projectId,
          presetId: body.presetId || 'whoosh-transition',
          startMs: typeof body.startMs === 'number' ? body.startMs : 0,
          durationSec: typeof body.durationSec === 'number' ? body.durationSec : undefined,
          volume: typeof body.volume === 'number' ? body.volume : undefined,
          attachToTimeline: body.attachToTimeline !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/audio/music',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateProjectBackgroundMusic(actor, {
          projectId,
          presetId: body.presetId,
          durationSec: typeof body.durationSec === 'number' ? body.durationSec : undefined,
          volume: typeof body.volume === 'number' ? body.volume : 0.16,
          attachToTimeline: body.attachToTimeline !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/projects/:projectId/audio/mix',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await mixAndSynchronizeProjectAudio(actor, {
          projectId,
          narrationVolume: typeof body.narrationVolume === 'number' ? body.narrationVolume : 1.0,
          musicVolume: typeof body.musicVolume === 'number' ? body.musicVolume : 1.0,
          sfxVolume: typeof body.sfxVolume === 'number' ? body.sfxVolume : 1.0,
          duckMusicUnderNarration: body.duckMusicUnderNarration !== false,
          fadeOutEndingSec: typeof body.fadeOutEndingSec === 'number' ? body.fadeOutEndingSec : 0.6
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get('/asset-library', deps.requireAuthenticatedSession, (req, res) => {
    try {
      const category = req.query.category ? (String(req.query.category) as SharedAssetCategory) : undefined;
      const query = req.query.query ? String(req.query.query) : undefined;
      const assets = listSharedLibraryAssets({ category, query });
      res.status(200).type('application/json').json({ total: assets.length, assets });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post(
    '/projects/:projectId/asset-library/import',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await materializeSharedAssetIntoProject({
          actor,
          projectId,
          libraryAssetId: String(body.libraryAssetId || ''),
          attachToSceneId: body.attachToSceneId ? String(body.attachToSceneId) : undefined,
          layerRole: body.layerRole,
          rasterizePng: body.rasterizePng !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.get('/pronunciation-dictionary', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const entries = listPronunciationEntriesForActor(actor, {
        language: req.query.language ? (String(req.query.language) as PronunciationLanguage) : undefined,
        category: req.query.category ? (String(req.query.category) as PronunciationCategory) : undefined,
        query: req.query.query ? String(req.query.query) : undefined
      });
      res.status(200).type('application/json').json({ total: entries.length, entries });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.post('/pronunciation-dictionary', deps.requireAuthenticatedSession, async (req, res) => {
    try {
      const actor = await deps.resolveCallerActor(req);
      const body = req.body || {};
      const entry = await upsertPronunciationEntryForActor(actor, {
        entryId: body.entryId ? String(body.entryId) : undefined,
        originalWord: String(body.originalWord || ''),
        preferredPronunciation: String(body.preferredPronunciation || ''),
        phoneticGuide: body.phoneticGuide ? String(body.phoneticGuide) : undefined,
        language: body.language,
        category: body.category,
        context: body.context ? String(body.context) : undefined,
        preferredSpelling: body.preferredSpelling ? String(body.preferredSpelling) : undefined,
        notes: body.notes ? String(body.notes) : undefined
      });
      res.status(200).type('application/json').json({ entry });
    } catch (err) {
      sendRouterError(res, err);
    }
  });

  router.delete(
    '/pronunciation-dictionary/:entryId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const deleted = await deletePronunciationEntryForActor(
          actor,
          String(req.params.entryId || '').trim()
        );
        res.status(200).type('application/json').json({ deleted });
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.post(
    '/pronunciation-dictionary/apply',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const body = req.body || {};
        const langArg = body.language ? String(body.language).toLowerCase() : 'bn';
        const targetLang = (['bn', 'hi', 'en', 'ar'].includes(langArg) ? langArg : 'bn') as
          | 'bn'
          | 'hi'
          | 'en'
          | 'ar';
        const result = applyPronunciationLexiconForTts(
          String(body.scriptText || ''),
          actor,
          targetLang
        );
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // =========================================================================
  // TIMELINE INTEGRATION, MEDIA ATTACHMENT, PREVIEW & PRE-RENDER VALIDATION API
  // =========================================================================

  // 1. project.get_timeline
  router.get(
    '/projects/:projectId/timeline',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const timeline = getCompleteProjectTimeline(actor, projectId);
        res.status(200).type('application/json').json(timeline);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 2. timeline.attach_audio
  router.post(
    '/projects/:projectId/timeline/attach-audio',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await attachAudioAssetsToProjectTimelineSafe(actor, {
          projectId,
          assetId: body.assetId ? String(body.assetId).trim() : undefined,
          sceneId: body.sceneId ? String(body.sceneId).trim() : undefined,
          startMs: typeof body.startMs === 'number' ? body.startMs : undefined,
          durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
          role: body.role,
          volume: typeof body.volume === 'number' ? body.volume : undefined,
          attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
          autoMatchUnattachedNarrationToScenes: Boolean(body.autoMatchUnattachedNarrationToScenes),
          replaceTrackClips: Boolean(body.replaceTrackClips),
          replaceSceneClips: Boolean(body.replaceSceneClips),
          alignSceneDurationsToAudio: Boolean(body.alignSceneDurationsToAudio),
          targetTotalDurationMs:
            typeof body.targetTotalDurationMs === 'number' ? body.targetTotalDurationMs : undefined,
          syncMainComposition: body.syncMainComposition !== false,
          createBackupSnapshot: body.createBackupSnapshot !== false,
          versionMessage: body.versionMessage ? String(body.versionMessage) : undefined
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 3. timeline.update_scene
  router.patch(
    '/projects/:projectId/timeline/scenes/:sceneId',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        const sceneId = String(req.params.sceneId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await updateTimelineSceneDirect(actor, {
          projectId,
          sceneId,
          title: typeof body.title === 'string' ? body.title : undefined,
          durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
          backgroundColor:
            typeof body.backgroundColor === 'string' ? body.backgroundColor : undefined,
          notes: typeof body.notes === 'string' ? body.notes : undefined,
          narrationText: typeof body.narrationText === 'string' ? body.narrationText : undefined,
          order: typeof body.order === 'number' ? body.order : undefined,
          transitionIn: body.transitionIn,
          transitionOut: body.transitionOut,
          resyncAttachedSceneAudio: body.resyncAttachedSceneAudio !== false,
          createBackupSnapshot: body.createBackupSnapshot !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 4. timeline.update_subtitle
  router.post(
    '/projects/:projectId/timeline/subtitles',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await updateTimelineSubtitlesDirect(actor, {
          projectId,
          items: Array.isArray(body.items) ? body.items : undefined,
          patchCue: body.patchCue,
          syncFromScenesAndNarration: Boolean(body.syncFromScenesAndNarration),
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          burnIn: typeof body.burnIn === 'boolean' ? body.burnIn : undefined,
          position: body.position,
          fontFamily: typeof body.fontFamily === 'string' ? body.fontFamily : undefined,
          fontSizePx: typeof body.fontSizePx === 'number' ? body.fontSizePx : undefined,
          primaryColor: typeof body.primaryColor === 'string' ? body.primaryColor : undefined,
          backgroundColor:
            typeof body.backgroundColor === 'string' ? body.backgroundColor : undefined,
          createBackupSnapshot: body.createBackupSnapshot !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 5A. Visual provider discovery
  router.get(
    '/media/visual-providers',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const discovery = discoverVisualGenerationProviders(actor);
        res.status(200).type('application/json').json(discovery);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 5B. media.generate_visual
  router.post(
    '/projects/:projectId/media/generate-visual',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await generateVisualAssetForProject(actor, {
          projectId,
          prompt: String(body.prompt || ''),
          sceneId: body.sceneId ? String(body.sceneId).trim() : undefined,
          aspectRatio: body.aspectRatio,
          styleHint: body.styleHint ? String(body.styleHint) : undefined,
          layerRole: body.layerRole,
          assetFileName: body.assetFileName ? String(body.assetFileName) : undefined,
          preferredProviderId: body.preferredProviderId
            ? String(body.preferredProviderId)
            : undefined,
          modelId: body.modelId ? String(body.modelId) : undefined,
          attachToScene: body.attachToScene !== false
        });
        res.status(result.configured ? 200 : 503).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 6. media.attach_asset
  router.post(
    '/projects/:projectId/media/attach-asset',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await attachMediaAssetToScene(actor, {
          projectId,
          sceneId: String(body.sceneId || '').trim(),
          assetId: String(body.assetId || '').trim(),
          role: body.role,
          name: body.name ? String(body.name) : undefined,
          x: typeof body.x === 'number' ? body.x : undefined,
          y: typeof body.y === 'number' ? body.y : undefined,
          width: typeof body.width === 'number' ? body.width : undefined,
          height: typeof body.height === 'number' ? body.height : undefined,
          opacity: typeof body.opacity === 'number' ? body.opacity : undefined,
          zIndex: typeof body.zIndex === 'number' ? body.zIndex : undefined,
          startMs: typeof body.startMs === 'number' ? body.startMs : undefined,
          endMs: typeof body.endMs === 'number' ? body.endMs : undefined,
          objectFit: body.objectFit,
          replaceRoleLayer: Boolean(body.replaceRoleLayer),
          createBackupSnapshot: body.createBackupSnapshot !== false
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 7. preview.render_project
  router.post(
    '/projects/:projectId/preview/render',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await buildPreviewProjectComposition(actor, {
          projectId,
          syncMainComposition: body.syncMainComposition !== false,
          enforceUnifiedEntryMode: Boolean(body.enforceUnifiedEntryMode)
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 8. project.validate_before_render
  router.post(
    '/projects/:projectId/validate-before-render',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const body = req.body || {};
        const result = await validateProjectBeforeRender(actor, {
          projectId,
          expectedTotalDurationMs:
            typeof body.expectedTotalDurationMs === 'number'
              ? body.expectedTotalDurationMs
              : undefined,
          requireNarrationOnEveryScene: body.requireNarrationOnEveryScene !== false,
          requireVisualAssetOnEveryScene: Boolean(body.requireVisualAssetOnEveryScene)
        });
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  // 9. project.cleanup_legacy_scenes
  router.post(
    '/projects/:projectId/migration/cleanup-legacy-scenes',
    deps.requireAuthenticatedSession,
    async (req, res) => {
      try {
        const actor = await deps.resolveCallerActor(req);
        const projectId = String(req.params.projectId || '').trim();
        await ensureProductionProjectHydratedForActor(actor, projectId);
        const result = await migrateAndCleanProjectLegacySceneReferences(actor, projectId);
        res.status(200).type('application/json').json(result);
      } catch (err) {
        sendRouterError(res, err);
      }
    }
  );

  router.use('/dev', createProductionDevModeRouter(deps));
  router.use('/v6', createProductionPhase6Router(deps));

  return router;
}
