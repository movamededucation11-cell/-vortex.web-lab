import type { MigrationReport, VortexStore } from '../types/vortex';
import {
  createEmptyStore,
  LEGACY_BACKUP_KEY,
  LEGACY_STORAGE_KEY,
  migrateLegacyV2Payload,
  type LegacyV2Shape,
} from '../utils/migration';

const DB_NAME = 'vortex_ice_elite_db';
const DB_VERSION = 1;
const STORE_NAME = 'vortex_kv';
const MAIN_RECORD_KEY = 'main_store_v3';
const PREFS_MIRROR_KEY = 'vortex_ice_prefs_v3';
const SYNC_SNAPSHOT_VERSION = 1;

const IDB_TIMEOUT_MS = 900;

/**
 * Read the synchronous local snapshot written before the asynchronous IndexedDB save.
 * Older versions stored the raw VortexStore under the same key, so that format is
 * still accepted as a fallback but is not treated as the newest authoritative snapshot.
 */
function readFallbackStore(): VortexStore | null {
  try {
    const raw = localStorage.getItem('vortex_ice_fallback_v3');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as
      | VortexStore
      | { __vortexSnapshotVersion?: number; savedAt?: number; store?: VortexStore };
    if (
      parsed &&
      typeof parsed === 'object' &&
      '__vortexSnapshotVersion' in parsed &&
      parsed.__vortexSnapshotVersion === SYNC_SNAPSHOT_VERSION &&
      parsed.store &&
      typeof parsed.store === 'object'
    ) {
      return parsed.store;
    }
    return parsed as VortexStore;
  } catch {
    return null;
  }
}

function readAuthoritativeSyncSnapshot(): VortexStore | null {
  try {
    const raw = localStorage.getItem('vortex_ice_fallback_v3');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      __vortexSnapshotVersion?: number;
      savedAt?: number;
      store?: VortexStore;
    };
    if (
      parsed?.__vortexSnapshotVersion === SYNC_SNAPSHOT_VERSION &&
      parsed.store &&
      typeof parsed.store === 'object'
    ) {
      return parsed.store;
    }
  } catch {
    // IndexedDB remains available as the fallback when localStorage is unavailable.
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, fallbackMsg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(fallbackMsg)), IDB_TIMEOUT_MS);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function openDb(): Promise<IDBDatabase> {
  return withTimeout(
    new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onblocked = () => reject(new Error('IndexedDB blocked'));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
      } catch (err) {
        reject(err);
      }
    }),
    'IndexedDB open timeout'
  );
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
  return withTimeout(
    new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          db.close();
          resolve((req.result as T) ?? null);
        };
        req.onerror = () => {
          db.close();
          reject(req.error);
        };
      } catch (err) {
        db.close();
        reject(err);
      }
    }),
    'IndexedDB read timeout'
  );
}

async function idbSet<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  return withTimeout(
    new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(value, key);
        req.onsuccess = () => {
          db.close();
          resolve();
        };
        req.onerror = () => {
          db.close();
          reject(req.error);
        };
      } catch (err) {
        db.close();
        reject(err);
      }
    }),
    'IndexedDB write timeout'
  );
}

export function loadSyncFallbackStore(): VortexStore {
  const baseDefault = createEmptyStore(true);
  const parsed = readFallbackStore();
  if (parsed && typeof parsed === 'object') {
    return {
      ...baseDefault,
      ...parsed,
      settings: { ...baseDefault.settings, ...(parsed.settings || {}) },
      achievements: { ...baseDefault.achievements, ...(parsed.achievements || {}) },
      timer: { ...baseDefault.timer, ...(parsed.timer || {}) },
      resetSteps:
        Array.isArray(parsed.resetSteps) && parsed.resetSteps.length > 0
          ? parsed.resetSteps
          : baseDefault.resetSteps,
    };
  }
  return baseDefault;
}

export async function saveStore(store: VortexStore): Promise<void> {
  // Write a complete snapshot synchronously FIRST. This survives abrupt tab/browser
  // closure even if the IndexedDB transaction below has not finished yet.
  let syncSnapshotWritten = false;
  try {
    localStorage.setItem(
      'vortex_ice_fallback_v3',
      JSON.stringify({
        __vortexSnapshotVersion: SYNC_SNAPSHOT_VERSION,
        savedAt: Date.now(),
        store,
      })
    );
    syncSnapshotWritten = true;
  } catch {
    // Continue with IndexedDB; localStorage may be unavailable or full.
  }

  try {
    localStorage.setItem(
      PREFS_MIRROR_KEY,
      JSON.stringify({
        theme: store.settings.theme,
        accent: store.settings.accent,
        motionMode: store.settings.motionMode,
        timer: store.timer,
      })
    );
  } catch {
    // Ignore localStorage quota warnings if IndexedDB succeeds
  }

  try {
    await idbSet(MAIN_RECORD_KEY, store);
  } catch {
    // The synchronous snapshot above is already the recovery copy. Preserve the
    // older raw fallback format only when writing the versioned snapshot failed.
    if (!syncSnapshotWritten) {
      try {
        localStorage.setItem('vortex_ice_fallback_v3', JSON.stringify(store));
      } catch {
        // Storage unavailable
      }
    }
  }
}

export async function loadAndMigrateStore(): Promise<{
  store: VortexStore;
  migrationReport: MigrationReport | null;
}> {
  // Prefer the versioned synchronous snapshot: it is written before every async
  // IndexedDB operation and therefore cannot be older than an interrupted save.
  let stored: VortexStore | null = readAuthoritativeSyncSnapshot();

  if (!stored) {
    try {
      stored = await idbGet<VortexStore>(MAIN_RECORD_KEY);
    } catch {
      stored = null;
    }
  }

  if (!stored) {
    stored = readFallbackStore();
  }

  const baseDefault = createEmptyStore(true);
  let store: VortexStore = stored
    ? {
        ...baseDefault,
        ...stored,
        settings: { ...baseDefault.settings, ...(stored.settings || {}) },
        achievements: { ...baseDefault.achievements, ...(stored.achievements || {}) },
        timer: { ...baseDefault.timer, ...(stored.timer || {}) },
        resetSteps: Array.isArray(stored.resetSteps) && stored.resetSteps.length > 0
          ? stored.resetSteps
          : baseDefault.resetSteps,
      }
    : baseDefault;

  // Detect and migrate legacy v2 data safely without overwriting existing v3 data
  let migrationReport: MigrationReport | null = null;
  try {
    const legacyRawText = localStorage.getItem(LEGACY_STORAGE_KEY);
    const alreadyMigratedFlag = localStorage.getItem('vortex_ice_v2_migrated_flag');
    if (legacyRawText && !alreadyMigratedFlag) {
      const legacyParsed = JSON.parse(legacyRawText) as LegacyV2Shape;
      if (legacyParsed && typeof legacyParsed === 'object') {
        // Always keep an intact raw backup before migrating
        if (!localStorage.getItem(LEGACY_BACKUP_KEY)) {
          localStorage.setItem(LEGACY_BACKUP_KEY, legacyRawText);
        }
        const result = migrateLegacyV2Payload(legacyParsed, store);
        store = result.store;
        if (result.report.migrated) {
          migrationReport = result.report;
        }
        localStorage.setItem('vortex_ice_v2_migrated_flag', new Date().toISOString());
        await saveStore(store);
      }
    }
  } catch {
    // Do not break startup if legacy JSON is malformed
  }

  // Also ensure initial store is persisted if completely fresh
  if (!stored) {
    await saveStore(store);
  }

  return { store, migrationReport };
}

export function getLegacyBackupRaw(): string | null {
  try {
    return localStorage.getItem(LEGACY_BACKUP_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
  } catch {
    return null;
  }
}

export async function clearAllStorageData(): Promise<VortexStore> {
  const fresh = createEmptyStore(true);
  try {
    localStorage.removeItem('vortex_ice_fallback_v3');
    localStorage.removeItem(PREFS_MIRROR_KEY);
  } catch {
    // ignore
  }
  await saveStore(fresh);
  return fresh;
}
