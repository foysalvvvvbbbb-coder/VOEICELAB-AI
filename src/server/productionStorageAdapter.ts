import fs from 'fs';
import path from 'path';
import type {
  ProductionStorageProviderId,
  ProductionStorageProviderInfo
} from '../types/productionStudio.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9._-]+$/;

export class StorageAdapterUnavailableError extends Error {
  statusCode: number;
  code: string;

  constructor(providerId: string, message: string) {
    super(message);
    this.statusCode = 503;
    this.code = `STORAGE_PROVIDER_UNAVAILABLE_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  }
}

export interface ProductionStorageAdapter {
  readonly id: ProductionStorageProviderId;
  readonly label: string;
  readonly description: string;
  isAvailable(): boolean;
  unavailableReason(): string | undefined;
  writeAsset(projectId: string, storageKey: string, buffer: Buffer): Promise<{ storageKey: string }>;
  readAsset(projectId: string, storageKey: string): Promise<Buffer>;
  deleteAsset(projectId: string, storageKey: string): Promise<void>;
  deleteProjectAssets(projectId: string): Promise<void>;
}

function resolveSafeProjectAssetDir(projectId: string): string | null {
  const cleanProj = path.basename(String(projectId || '').trim());
  if (!cleanProj || !SAFE_SEGMENT_REGEX.test(cleanProj)) return null;
  const assetsRoot = path.resolve(resolveVoiceLabStoragePaths().rootDir, 'production_studio', 'assets');
  fs.mkdirSync(assetsRoot, { recursive: true });
  const target = path.resolve(assetsRoot, cleanProj);
  if (!target.startsWith(assetsRoot + path.sep)) return null;
  return target;
}

function resolveSafeAssetFile(projectDir: string, storageKey: string): string | null {
  const cleanFile = path.basename(String(storageKey || '').trim());
  if (!cleanFile || !SAFE_SEGMENT_REGEX.test(cleanFile) || cleanFile === '.' || cleanFile === '..') {
    return null;
  }
  const baseResolved = path.resolve(projectDir);
  const target = path.resolve(baseResolved, cleanFile);
  if (!target.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return target;
}

class LocalFileStorageAdapter implements ProductionStorageAdapter {
  readonly id: ProductionStorageProviderId = 'local-fs';
  readonly label = 'Local Workspace Storage (Free)';
  readonly description =
    'Persistent filesystem storage anchored to VOICELAB_STORAGE_ROOT / .voicelab_persistent with strict user ownership.';

  isAvailable(): boolean {
    try {
      const root = path.resolve(resolveVoiceLabStoragePaths().rootDir, 'production_studio', 'assets');
      fs.mkdirSync(root, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  unavailableReason(): string | undefined {
    return this.isAvailable() ? undefined : 'Local persistent storage directory is not writable.';
  }

  async writeAsset(
    projectId: string,
    storageKey: string,
    buffer: Buffer
  ): Promise<{ storageKey: string }> {
    const dir = resolveSafeProjectAssetDir(projectId);
    if (!dir) {
      throw new Error('Invalid project storage directory identifier.');
    }
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = resolveSafeAssetFile(dir, storageKey);
    if (!filePath) {
      throw new Error('Invalid asset storage filename.');
    }
    await fs.promises.writeFile(filePath, buffer);
    return { storageKey: path.basename(filePath) };
  }

  async readAsset(projectId: string, storageKey: string): Promise<Buffer> {
    const dir = resolveSafeProjectAssetDir(projectId);
    if (!dir) {
      throw new Error('Invalid project storage directory identifier.');
    }
    const filePath = resolveSafeAssetFile(dir, storageKey);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Asset file missing from local storage.');
    }
    return fs.promises.readFile(filePath);
  }

  async deleteAsset(projectId: string, storageKey: string): Promise<void> {
    const dir = resolveSafeProjectAssetDir(projectId);
    if (!dir) return;
    const filePath = resolveSafeAssetFile(dir, storageKey);
    if (filePath && fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
  }

  async deleteProjectAssets(projectId: string): Promise<void> {
    const dir = resolveSafeProjectAssetDir(projectId);
    if (dir && fs.existsSync(dir)) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Future-ready Android Personal Cloud Storage Adapter interface.
 * Remains non-destructive and explicitly reports unavailable (HTTP 503) unless
 * a user-hosted Android Personal Cloud tunnel endpoint is explicitly configured.
 */
class AndroidPersonalCloudStorageAdapter implements ProductionStorageAdapter {
  readonly id: ProductionStorageProviderId = 'android-cloud-stub';
  readonly label = 'Android Personal Cloud (Device Sync Adapter)';
  readonly description =
    'Future Android companion device storage interface. Project & Asset IDs remain portable across providers.';

  isAvailable(): boolean {
    const endpoint = String(process.env.VOICELAB_ANDROID_CLOUD_ENDPOINT || '').trim();
    return Boolean(endpoint);
  }

  unavailableReason(): string | undefined {
    if (this.isAvailable()) return undefined;
    return 'Android Personal Cloud device is not paired yet (VOICELAB_ANDROID_CLOUD_ENDPOINT not configured). Switch to Local Workspace Storage to continue safely.';
  }

  private assertReady(): never | void {
    throw new StorageAdapterUnavailableError(
      this.id,
      this.unavailableReason() ||
        'Android Personal Cloud Storage provider is currently unavailable.'
    );
  }

  async writeAsset(): Promise<{ storageKey: string }> {
    this.assertReady();
    throw new StorageAdapterUnavailableError(this.id, 'Storage provider unavailable.');
  }

  async readAsset(): Promise<Buffer> {
    this.assertReady();
    throw new StorageAdapterUnavailableError(this.id, 'Storage provider unavailable.');
  }

  async deleteAsset(): Promise<void> {
    this.assertReady();
  }

  async deleteProjectAssets(): Promise<void> {
    // Non-destructive when unpaired
  }
}

const localAdapter = new LocalFileStorageAdapter();
const androidCloudAdapter = new AndroidPersonalCloudStorageAdapter();

const ADAPTER_REGISTRY: Record<ProductionStorageProviderId, ProductionStorageAdapter> = {
  'local-fs': localAdapter,
  'android-cloud-stub': androidCloudAdapter
};

export function listProductionStorageProviders(): ProductionStorageProviderInfo[] {
  return (Object.values(ADAPTER_REGISTRY) as ProductionStorageAdapter[]).map((adapter) => ({
    id: adapter.id,
    label: adapter.label,
    description: adapter.description,
    available: adapter.isAvailable(),
    isDefault: adapter.id === 'local-fs',
    reasonIfUnavailable: adapter.unavailableReason()
  }));
}

export function resolveStorageAdapter(
  providerId?: string | null
): ProductionStorageAdapter {
  const clean = String(providerId || 'local-fs').trim() as ProductionStorageProviderId;
  const adapter = ADAPTER_REGISTRY[clean];
  if (!adapter) {
    throw new StorageAdapterUnavailableError(
      clean || 'unknown',
      `Unknown storage provider "${clean || 'empty'}". Supported providers: local-fs, android-cloud-stub.`
    );
  }
  if (!adapter.isAvailable()) {
    throw new StorageAdapterUnavailableError(
      adapter.id,
      adapter.unavailableReason() || `Storage provider "${adapter.label}" is unavailable.`
    );
  }
  return adapter;
}

export function getStorageAdapterForRead(
  providerId?: string | null
): ProductionStorageAdapter {
  const clean = String(providerId || 'local-fs').trim() as ProductionStorageProviderId;
  const adapter = ADAPTER_REGISTRY[clean] || localAdapter;
  if (!adapter.isAvailable()) {
    throw new StorageAdapterUnavailableError(
      adapter.id,
      adapter.unavailableReason() || `Storage provider "${adapter.label}" is unavailable.`
    );
  }
  return adapter;
}
