import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  inMemoryPersistence,
  type Auth
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore, type Firestore } from 'firebase/firestore';

interface FirebaseAppletConfigShape {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
  oAuthClientId?: string;
}

const configModules = import.meta.glob('../firebase-applet-config.json', {
  eager: true,
  import: 'default'
}) as Record<string, FirebaseAppletConfigShape>;

const fileConfig = Object.values(configModules)[0] || null;
const envMeta = (import.meta as unknown as { env?: Record<string, string | undefined> }).env || {};

const loadedConfig: FirebaseAppletConfigShape = {
  projectId: (fileConfig?.projectId || envMeta.VITE_FIREBASE_PROJECT_ID || '').trim(),
  appId: (fileConfig?.appId || envMeta.VITE_FIREBASE_APP_ID || '').trim(),
  apiKey: (fileConfig?.apiKey || envMeta.VITE_FIREBASE_API_KEY || '').trim(),
  authDomain:
    (fileConfig?.authDomain || envMeta.VITE_FIREBASE_AUTH_DOMAIN || '').trim() ||
    ((fileConfig?.projectId || envMeta.VITE_FIREBASE_PROJECT_ID || '').trim()
      ? `${(fileConfig?.projectId || envMeta.VITE_FIREBASE_PROJECT_ID || '').trim()}.firebaseapp.com`
      : ''),
  firestoreDatabaseId: (
    fileConfig?.firestoreDatabaseId ||
    envMeta.VITE_FIREBASE_DATABASE_ID ||
    envMeta.VITE_FIRESTORE_DATABASE_ID ||
    ''
  ).trim(),
  storageBucket:
    (fileConfig?.storageBucket || envMeta.VITE_FIREBASE_STORAGE_BUCKET || '').trim() ||
    ((fileConfig?.projectId || envMeta.VITE_FIREBASE_PROJECT_ID || '').trim()
      ? `${(fileConfig?.projectId || envMeta.VITE_FIREBASE_PROJECT_ID || '').trim()}.firebasestorage.app`
      : ''),
  messagingSenderId: (
    fileConfig?.messagingSenderId ||
    envMeta.VITE_FIREBASE_MESSAGING_SENDER_ID ||
    ''
  ).trim(),
  oAuthClientId: (
    fileConfig?.oAuthClientId ||
    envMeta.VITE_FIREBASE_OAUTH_CLIENT_ID ||
    envMeta.VITE_GOOGLE_OAUTH_CLIENT_ID ||
    ''
  ).trim()
};

export const IS_FIREBASE_CONFIGURED = Boolean(
  loadedConfig.apiKey &&
    loadedConfig.apiKey.length > 0 &&
    loadedConfig.projectId &&
    loadedConfig.projectId.length > 0
);

export const FIREBASE_PROJECT_ID = loadedConfig.projectId || '';
export const FIREBASE_AUTH_DOMAIN = loadedConfig.authDomain || '';
export const FIREBASE_OAUTH_CLIENT_ID = loadedConfig.oAuthClientId || '';

let app: FirebaseApp | null = null;
let firestoreInstance: Firestore | null = null;
let authInstance: Auth | null = null;

if (IS_FIREBASE_CONFIGURED && loadedConfig) {
  app = initializeApp(loadedConfig);
  // Explicit firestoreDatabaseId is mandatory for Enterprise/named Firestore provisioning
  firestoreInstance = loadedConfig.firestoreDatabaseId
    ? getFirestore(app, loadedConfig.firestoreDatabaseId)
    : getFirestore(app);
  try {
    authInstance = initializeAuth(app, {
      persistence: [
        indexedDBLocalPersistence,
        browserLocalPersistence,
        browserSessionPersistence,
        inMemoryPersistence
      ],
      popupRedirectResolver: browserPopupRedirectResolver
    });
  } catch {
    authInstance = getAuth(app);
  }
}

export const db = firestoreInstance as Firestore;
export const auth = authInstance as Auth;
export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({
  prompt: 'select_account'
});

export { browserPopupRedirectResolver };

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write'
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email
        })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testFirestoreConnection(): Promise<void> {
  if (!IS_FIREBASE_CONFIGURED || !firestoreInstance) return;
  try {
    await getDocFromServer(doc(firestoreInstance, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration (Firestore client is offline).');
    }
  }
}

void testFirestoreConnection();
