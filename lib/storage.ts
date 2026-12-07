import { STORAGE_KEYS } from "@/lib/constants";
import { apiFetch } from "@/lib/api-client";

const isBrowser = typeof window !== "undefined";

// In-memory cache — populated from backend
const cache = new Map<string, unknown>();
let essentialsLoaded = false;
let inFlightInit: Promise<boolean> | null = null;
let legacyPurged = false;

const LEGACY_SERVER_KEYS = new Set<string>([
  STORAGE_KEYS.patients,
  STORAGE_KEYS.sessions,
  STORAGE_KEYS.reports,
  STORAGE_KEYS.templates,
  STORAGE_KEYS.settings,
  STORAGE_KEYS.seeded,
  STORAGE_KEYS.users,
  STORAGE_KEYS.role,
]);

/**
 * Load settings, templates, patients, sessions, and reports from backend on startup / sync.
 * Returns `true` if any cached server key actually changed (or on initial load), `false` if unchanged.
 * Only purges legacy server-entity keys from localStorage while PRESERVING user UI preferences
 * like crop settings (`endo_crop_*`), theme (`endo_theme`), session (`endo_session`), and local print cache.
 */
export async function initStorageCache(force = false): Promise<boolean> {
  if (!isBrowser) return false;
  if (essentialsLoaded && !force) return false;
  if (inFlightInit && !force) return inFlightInit;

  // Purge ONLY legacy server-data keys from localStorage once per page load
  if (!legacyPurged) {
    legacyPurged = true;
    try {
      for (const key of Object.keys(window.localStorage)) {
        if (LEGACY_SERVER_KEYS.has(key) || key.startsWith("endo_media_")) {
          window.localStorage.removeItem(key);
        }
      }
    } catch (err) {
      console.error("Failed to clear legacy client localStorage:", err);
    }
  }

  const keys = [
    STORAGE_KEYS.settings,
    STORAGE_KEYS.templates,
    STORAGE_KEYS.patients,
    STORAGE_KEYS.sessions,
    STORAGE_KEYS.reports,
    STORAGE_KEYS.seeded,
  ];

  let anyChanged = !essentialsLoaded;

  const loadPromise = Promise.all(
    keys.map(async (key) => {
      try {
        const res = await apiFetch(`/api/storage/${encodeURIComponent(key)}`);
        if (res.ok) {
          const value = await res.json();
          if (value !== null) {
            if (!anyChanged) {
              const prev = cache.get(key);
              if (prev === undefined || JSON.stringify(prev) !== JSON.stringify(value)) {
                anyChanged = true;
              }
            }
            cache.set(key, value);
          }
        }
      } catch (err) {
        console.error(`Failed to load ${key} from server:`, err);
      }
    }),
  )
    .then(() => {
      essentialsLoaded = true;
      return anyChanged;
    })
    .finally(() => {
      if (inFlightInit === loadPromise) {
        inFlightInit = null;
      }
    });

  inFlightInit = loadPromise;
  return loadPromise;
}

const ESSENTIAL_KEYS = new Set<string>([
  STORAGE_KEYS.settings,
  STORAGE_KEYS.templates,
  STORAGE_KEYS.patients,
  STORAGE_KEYS.sessions,
  STORAGE_KEYS.reports,
  STORAGE_KEYS.seeded,
]);

/**
 * Read a value from memory cache. If not found and not essential, starts async fetch from backend.
 */
export function getStorage<T>(key: string): T | null {
  if (!isBrowser) return null;

  if (cache.has(key)) {
    return cache.get(key) as T;
  }

  const isEssentialKey = ESSENTIAL_KEYS.has(key);

  if (!isEssentialKey) {
    const fetchingKey = `fetching_${key}`;
    if (!cache.has(fetchingKey)) {
      cache.set(fetchingKey, true);
      apiFetch(`/api/storage/${encodeURIComponent(key)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((value) => {
          cache.delete(fetchingKey);
          if (value !== null) {
            cache.set(key, value);
            window.dispatchEvent(new CustomEvent("endo_storage_update", { detail: { key, value } }));
          }
        })
        .catch((err) => {
          cache.delete(fetchingKey);
          console.error(`Error loading storage key ${key}:`, err);
        });
    }
  }

  return null;
}

/** Update the in-memory cache after a dedicated API operation succeeds. */
export function setStorageCache<T>(key: string, value: T): void {
  if (!isBrowser) return;
  cache.set(key, value);
  window.dispatchEvent(new CustomEvent("endo_storage_update", { detail: { key, value } }));
}

/**
 * Fetch a key from the server and return it. Use this when you need
 * the latest data and can await.
 */
export async function getStorageAsync<T>(key: string): Promise<T | null> {
  if (!isBrowser) return null;

  try {
    const res = await apiFetch(`/api/storage/${encodeURIComponent(key)}`);
    if (res.ok) {
      const value = await res.json();
      if (value !== null) {
        cache.set(key, value);
        return value as T;
      }
    }
  } catch {}

  return null;
}

/**
 * Write a value — updates memory cache and persists directly to backend.
 */
export async function setStorage<T>(key: string, value: T): Promise<void> {
  if (!isBrowser) return;

  const previous = cache.get(key);
  cache.set(key, value);

  try {
    const res = await apiFetch(`/api/storage/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
    if (!res.ok) {
      throw new Error(`Failed to persist ${key} (${res.status}).`);
    }
  } catch (err) {
    if (previous === undefined) cache.delete(key);
    else cache.set(key, previous);
    console.error(`[Storage] Failed to persist ${key}:`, err);
    throw err;
  }
}

export async function updateStorage<T>(key: string, updater: (prev: T) => T): Promise<void> {
  if (!isBrowser) return;
  const current = getStorage<T>(key);
  const next = updater((current ?? ([] as unknown as T)) as T);
  await setStorage(key, next);
}

/**
 * Delete a value from cache and backend.
 */
export async function removeStorage(key: string): Promise<void> {
  if (!isBrowser) return;

  cache.delete(key);

  try {
    const res = await apiFetch(`/api/storage/${encodeURIComponent(key)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      console.error(`[Storage] Failed to delete ${key}: status ${res.status}`);
    }
  } catch (err) {
    console.error(`[Storage] Failed to delete ${key}:`, err);
  }
}

export function getMediaStorageKey(sessionId: string) {
  return `endo_media_${sessionId}`;
}

export function clearEndoStorage(): void {
  if (!isBrowser) return;

  cache.clear();
  essentialsLoaded = false;

  const preserveKeys = new Set<string>([
    STORAGE_KEYS.users,
    STORAGE_KEYS.session,
  ]);
  const removableKeys = Object.values(STORAGE_KEYS).filter(
    (key) => !preserveKeys.has(key),
  );

  for (const key of removableKeys) {
    void removeStorage(key);
  }

  const mediaKeys: string[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith("endo_media_")) mediaKeys.push(key);
    }
  } catch {}
  mediaKeys.forEach((key) => void removeStorage(key));
}
