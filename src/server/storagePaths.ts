import fs from 'fs';
import path from 'path';

export interface VoiceLabStoragePaths {
  rootDir: string;
  configuredViaEnv: boolean;
  storageSource: 'env-override' | 'workspace-default';
  uploadDir: string;
  generatedDir: string;
  samplesDir: string;
  voiceVaultDir: string;
  voiceCloneJobsDir: string;
  srtJobsDir: string;
  srtChunkCacheDir: string;
  voiceCloneCacheDir: string;
  userProjectsDir: string;
  userSettingsDir: string;
  savedVoicesIndexFile: string;
  generatedHistoryIndexFile: string;
  governanceStateFile: string;
  uploadedIndexFile: string;
}

let cachedStoragePaths: VoiceLabStoragePaths | null = null;

function isWritableDirectoryRoot(candidateRoot: string): boolean {
  try {
    fs.mkdirSync(candidateRoot, { recursive: true });
    const probeFile = path.join(candidateRoot, `.probe_${process.pid}_${Date.now()}`);
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the active persistent storage root for VoiceLab AI.
 * Honors `VOICELAB_STORAGE_ROOT` when configured and writable, otherwise
 * anchors cleanly to `<cwd>/.voicelab_persistent` (never hardcoded /tmp).
 */
export function resolveVoiceLabStoragePaths(forceRefresh = false): VoiceLabStoragePaths {
  if (cachedStoragePaths && !forceRefresh) {
    return cachedStoragePaths;
  }

  const workspaceDefaultRoot = path.resolve(process.cwd(), '.voicelab_persistent');
  const rawEnvRoot = String(process.env.VOICELAB_STORAGE_ROOT || '').trim();

  let activeRoot = workspaceDefaultRoot;
  let configuredViaEnv = false;

  if (rawEnvRoot) {
    const resolvedEnvRoot = path.resolve(rawEnvRoot);
    if (resolvedEnvRoot !== '/' && isWritableDirectoryRoot(resolvedEnvRoot)) {
      activeRoot = resolvedEnvRoot;
      configuredViaEnv = true;
    } else {
      console.warn(
        `[VoiceLab Storage] Ignoring un-writable or invalid VOICELAB_STORAGE_ROOT="${rawEnvRoot}"; falling back to workspace default.`
      );
    }
  }

  if (!isWritableDirectoryRoot(activeRoot)) {
    activeRoot = workspaceDefaultRoot;
    configuredViaEnv = false;
    fs.mkdirSync(activeRoot, { recursive: true });
  }

  const resolved: VoiceLabStoragePaths = {
    rootDir: activeRoot,
    configuredViaEnv,
    storageSource: configuredViaEnv ? 'env-override' : 'workspace-default',
    uploadDir: path.join(activeRoot, 'uploads'),
    generatedDir: path.join(activeRoot, 'generated'),
    samplesDir: path.join(activeRoot, 'samples'),
    voiceVaultDir: path.join(activeRoot, 'voice_vault'),
    voiceCloneJobsDir: path.join(activeRoot, 'voice_clone_jobs'),
    srtJobsDir: path.join(activeRoot, 'srt_jobs'),
    srtChunkCacheDir: path.join(activeRoot, 'srt_chunk_cache'),
    voiceCloneCacheDir: path.join(activeRoot, 'voice_clone_cache'),
    userProjectsDir: path.join(activeRoot, 'user_projects'),
    userSettingsDir: path.join(activeRoot, 'user_settings'),
    savedVoicesIndexFile: path.join(activeRoot, 'saved_voices_index.json'),
    generatedHistoryIndexFile: path.join(activeRoot, 'generated_history.json'),
    governanceStateFile: path.join(activeRoot, 'server_governance_state.json'),
    uploadedIndexFile: path.join(activeRoot, 'uploads', 'uploaded_index.json')
  };

  ensureVoiceLabStorageDirs(resolved);
  cachedStoragePaths = resolved;
  return resolved;
}

export function ensureVoiceLabStorageDirs(paths: VoiceLabStoragePaths): void {
  const dirs = [
    paths.rootDir,
    paths.uploadDir,
    paths.generatedDir,
    paths.samplesDir,
    paths.voiceVaultDir,
    paths.voiceCloneJobsDir,
    paths.srtJobsDir,
    paths.srtChunkCacheDir,
    paths.voiceCloneCacheDir,
    paths.userProjectsDir,
    paths.userSettingsDir
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
