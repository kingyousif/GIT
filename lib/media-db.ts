/**
 * Media storage — local folder for fast access + server API for cross-PC sharing & persistence.
 *
 * Media is always keyed by sessionId (the visit). Folder names include the
 * session id so changing a procedure type never mixes two visits.
 */

import { MediaFile } from '@/lib/types';
import { apiFetch } from '@/lib/api-client';
import {
  hasLocalFolder,
  writeToLocalFolder,
  listLocalFolder,
  listLocalDirectories,
  readFromLocalFolder,
  deleteFromLocalFolder,
} from '@/lib/local-folder-bridge';

export interface MediaContext {
  patientName?: string;
  patientCode?: string;
  procedureType?: string;
  scheduledAt?: string;
}

// Track created Object URLs per session so we avoid unbounded memory leaks
const sessionObjectUrls = new Map<string, Set<string>>();

function registerObjectUrl(sessionId: string, url: string) {
  let set = sessionObjectUrls.get(sessionId);
  if (!set) {
    set = new Set();
    sessionObjectUrls.set(sessionId, set);
  }
  set.add(url);
}

export function revokeSessionObjectUrls(sessionId: string) {
  const set = sessionObjectUrls.get(sessionId);
  if (!set) return;
  for (const url of set) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  sessionObjectUrls.delete(sessionId);
}

function safeName(input: string): string {
  return input.replace(/[<>:"/\\|?*\x00-\x1f\s]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 80) || 'untitled';
}

function buildSessionFolder(sessionId: string, context?: MediaContext): string {
  if (!context?.patientName) return safeName(sessionId);
  const name = safeName(context.patientName);
  const code = safeName(context.patientCode || 'no-code');
  const date = safeName((context.scheduledAt || '').slice(0, 10) || 'no-date');
  const proc = safeName(context.procedureType || 'session');
  return `${name}__${code}__${date}__${proc}__${safeName(sessionId)}`;
}

function buildLegacySessionFolder(sessionId: string, context?: MediaContext): string {
  if (!context?.patientName) return safeName(sessionId);
  const name = safeName(context.patientName);
  const code = safeName(context.patientCode || 'no-code');
  const date = safeName((context.scheduledAt || '').slice(0, 10) || 'no-date');
  const proc = safeName(context.procedureType || 'session');
  return `${name}__${code}__${date}__${proc}`;
}

function patientFolderPrefix(context?: MediaContext): string {
  if (!context?.patientName) return '';
  return `${safeName(context.patientName)}__${safeName(context.patientCode || 'no-code')}__`;
}

function getSubfolder(type: MediaFile['type']): string {
  if (type === 'image') return 'images';
  if (type === 'video') return 'videos';
  return 'documents';
}

function getFileExtension(media: Pick<MediaFile, 'type' | 'filename'>, blobType?: string): string {
  const mime = (blobType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'video/mp4') return 'mp4';
  if (mime === 'video/webm') return 'webm';
  if (mime === 'video/quicktime') return 'mov';
  if (mime === 'text/html') return 'html';

  const extMatch = media.filename?.match(/\.([a-zA-Z0-9]+)$/);
  if (extMatch) return extMatch[1].toLowerCase();

  if (media.type === 'image') return 'png';
  if (media.type === 'video') return 'webm';
  return 'html';
}

async function readMediaFromFolder(folder: string, sessionId: string): Promise<MediaFile[]> {
  const files = await listLocalFolder(folder);
  const metaFiles = files.filter((f) => f.endsWith('.meta.json'));
  if (metaFiles.length === 0) return [];

  const items: MediaFile[] = [];
  for (const metaFile of metaFiles) {
    const file = await readFromLocalFolder(`${folder}/${metaFile}`);
    if (!file) continue;
    try {
      const text = await file.text();
      const meta = JSON.parse(text) as MediaFile & { _folder?: string };

      if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('__local__/')) {
        const localFileName = meta.dataUrl.replace('__local__/', '');
        const blobFile = await readFromLocalFolder(`${folder}/${localFileName}`);
        if (blobFile) {
          const objectUrl = URL.createObjectURL(blobFile);
          registerObjectUrl(sessionId, objectUrl);
          meta.dataUrl = objectUrl;
          if (!meta.size) meta.size = blobFile.size;
        } else {
          // Binary file missing locally — fall back to server blob URL if synced
          if (meta.isSynced) {
            meta.dataUrl = `/api/media/blob?sessionId=${encodeURIComponent(sessionId)}&mediaId=${encodeURIComponent(meta.id)}`;
          } else {
            continue;
          }
        }
      }
      delete (meta as { _folder?: string })._folder;
      items.push(meta);
    } catch (err) {
      console.warn('Failed to parse media metadata:', err);
    }
  }
  return items;
}

function belongsToSession(item: MediaFile, sessionId: string): boolean {
  return !item.sessionId || item.sessionId === sessionId;
}

async function getCandidateFolders(sessionId: string, context?: MediaContext): Promise<string[]> {
  const folders = new Set<string>();
  folders.add(buildSessionFolder(sessionId, context));
  folders.add(buildLegacySessionFolder(sessionId, context));
  folders.add(sessionId);

  if (!hasLocalFolder()) return [...folders];

  try {
    const dirs = await listLocalDirectories('');
    const prefix = patientFolderPrefix(context);
    const sessionToken = safeName(sessionId);
    for (const dir of dirs) {
      if (dir === sessionId || dir.endsWith(`__${sessionToken}`) || dir.includes(sessionToken)) {
        folders.add(dir);
        continue;
      }
      if (prefix && dir.startsWith(prefix)) {
        folders.add(dir);
      }
    }
  } catch (err) {
    console.warn('Failed to list local media folders:', err);
  }

  return [...folders];
}

async function findAllLocalMediaForSession(sessionId: string, context?: MediaContext): Promise<MediaFile[]> {
  if (!hasLocalFolder()) return [];

  const seen = new Set<string>();
  const items: MediaFile[] = [];
  const folders = await getCandidateFolders(sessionId, context);

  for (const folder of folders) {
    try {
      const folderItems = await readMediaFromFolder(folder, sessionId);
      for (const item of folderItems) {
        if (!belongsToSession(item, sessionId)) continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    } catch (err) {
      console.warn(`Failed to read local media from ${folder}:`, err);
    }
  }

  return items;
}

async function findFolderForMedia(
  mediaId: string,
  sessionId: string,
  context?: MediaContext,
): Promise<string | null> {
  const folders = await getCandidateFolders(sessionId, context);
  for (const folder of folders) {
    const files = await listLocalFolder(folder);
    if (files.includes(`${mediaId}.meta.json`)) return folder;
  }
  return null;
}

async function deleteLocalMediaFiles(folder: string, mediaId: string): Promise<void> {
  const files = await listLocalFolder(folder);
  for (const f of files) {
    if (f.startsWith(mediaId)) {
      await deleteFromLocalFolder(`${folder}/${f}`);
    }
  }
  for (const sub of ['images', 'videos', 'documents']) {
    const subFiles = await listLocalFolder(`${folder}/${sub}`);
    for (const f of subFiles) {
      if (f.startsWith(mediaId)) {
        await deleteFromLocalFolder(`${folder}/${sub}/${f}`);
      }
    }
  }
}

/**
 * Fetch lightweight media list directly from server (streaming URLs for images/videos).
 */
export async function fetchServerMediaForSession(sessionId: string): Promise<MediaFile[]> {
  try {
    const res = await apiFetch(`/api/media?sessionId=${encodeURIComponent(sessionId)}`);
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map((item: MediaFile) => ({
      ...item,
      isSynced: true,
    }));
  } catch (err) {
    console.warn('Failed to fetch media from server:', err);
    return [];
  }
}

/**
 * Always returns the merged view of BOTH local folder media AND server media so
 * another PC immediately sees everything uploaded to the server, even if it has
 * partial local files or no local folder at all.
 */
export async function getMediaForSessionAsync(sessionId: string, context?: MediaContext): Promise<MediaFile[]> {
  const [localItems, serverItems] = await Promise.all([
    findAllLocalMediaForSession(sessionId, context).catch(() => [] as MediaFile[]),
    fetchServerMediaForSession(sessionId).catch(() => [] as MediaFile[]),
  ]);

  const merged = new Map<string, MediaFile>();

  // Put server items first (source of truth for shared multi-PC media)
  for (const sItem of serverItems) {
    merged.set(sItem.id, { ...sItem, isSynced: true });
  }

  // Merge local items:
  // - If also on server: keep fast local blob URL if valid, mark isSynced: true, preserve latest metadata
  // - If local-only: keep with isSynced: false so user can upload it
  for (const lItem of localItems) {
    const existing = merged.get(lItem.id);
    if (existing) {
      merged.set(lItem.id, {
        ...existing,
        dataUrl: lItem.dataUrl || existing.dataUrl,
        label: existing.label ?? lItem.label,
        annotations: existing.annotations ?? lItem.annotations,
        size: existing.size || lItem.size,
        isSynced: true,
      });
    } else {
      merged.set(lItem.id, lItem);
    }
  }

  return Array.from(merged.values());
}

export async function serverHasMediaForSession(sessionId: string): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/media?sessionId=${encodeURIComponent(sessionId)}&check=true`);
    if (res.ok) {
      const data = await res.json();
      return data?.hasData === true;
    }
  } catch {}
  return false;
}

/**
 * Explicitly pull all server media for a session, caching binary files to the local
 * folder (if one is configured) for both data: URLs and /api/media/blob streaming URLs.
 */
export async function pullMediaFromServer(sessionId: string, context?: MediaContext): Promise<MediaFile[]> {
  try {
    const items = await fetchServerMediaForSession(sessionId);
    if (items.length === 0) return [];

    if (hasLocalFolder()) {
      const folder = buildSessionFolder(sessionId, context);
      const existingFiles = new Set(await listLocalFolder(folder));

      for (const item of items) {
        try {
          // Skip re-downloading if already cached locally
          if (existingFiles.has(`${item.id}.meta.json`)) {
            continue;
          }

          let blob: Blob | null = null;
          if (item.dataUrl && item.dataUrl.startsWith('data:')) {
            const response = await fetch(item.dataUrl);
            if (response.ok) blob = await response.blob();
          } else if (item.dataUrl && (item.dataUrl.startsWith('/') || item.dataUrl.startsWith('http'))) {
            const response = await apiFetch(item.dataUrl);
            if (response.ok) blob = await response.blob();
          }

          if (blob) {
            const sub = getSubfolder(item.type);
            const ext = getFileExtension(item, blob.type);
            await writeToLocalFolder(`${folder}/${sub}/${item.id}.${ext}`, blob);
            const metaBlob = new Blob(
              [
                JSON.stringify({
                  ...item,
                  isSynced: true,
                  size: blob.size || item.size,
                  dataUrl: `__local__/${sub}/${item.id}.${ext}`,
                  _folder: folder,
                }),
              ],
              { type: 'application/json' },
            );
            await writeToLocalFolder(`${folder}/${item.id}.meta.json`, metaBlob);
            if (item.type !== 'report') {
              const objUrl = URL.createObjectURL(blob);
              registerObjectUrl(sessionId, objUrl);
              item.dataUrl = objUrl;
            }
          }
        } catch (err) {
          console.warn('Failed to cache pulled item to local folder:', err);
        }
      }
    }

    return items;
  } catch {
    return [];
  }
}

export async function deleteLocalMediaForSession(sessionId: string, context?: MediaContext): Promise<void> {
  if (!hasLocalFolder()) return;

  const folders = await getCandidateFolders(sessionId, context);
  for (const folder of folders) {
    try {
      const items = await readMediaFromFolder(folder, sessionId);
      const hasThis = items.some((item) => belongsToSession(item, sessionId));
      const hasOther = items.some((item) => item.sessionId && item.sessionId !== sessionId);
      if (!hasThis) continue;

      if (hasOther) {
        for (const item of items) {
          if (item.sessionId === sessionId) {
            await deleteLocalMediaFiles(folder, item.id);
          }
        }
        continue;
      }

      const files = await listLocalFolder(folder);
      for (const f of files) {
        await deleteFromLocalFolder(`${folder}/${f}`);
      }
      for (const sub of ['images', 'videos', 'documents']) {
        try {
          const subFiles = await listLocalFolder(`${folder}/${sub}`);
          for (const f of subFiles) {
            await deleteFromLocalFolder(`${folder}/${sub}/${f}`);
          }
        } catch {}
      }
    } catch {}
  }
}

export async function resolveMediaBlob(media: MediaFile, providedBlob?: Blob | null): Promise<Blob | null> {
  if (providedBlob) return providedBlob;
  try {
    if (
      media.dataUrl.startsWith('blob:') ||
      media.dataUrl.startsWith('data:') ||
      media.dataUrl.startsWith('http://') ||
      media.dataUrl.startsWith('https://')
    ) {
      const response = await fetch(media.dataUrl);
      if (!response.ok) return null;
      return await response.blob();
    }
    if (media.dataUrl.startsWith('/')) {
      const response = await apiFetch(media.dataUrl);
      if (!response.ok) return null;
      return await response.blob();
    }
    return new Blob([media.dataUrl], { type: 'text/plain' });
  } catch (err) {
    console.warn(`Failed to resolve blob for ${media.filename}:`, err);
    return null;
  }
}

export async function addMediaItemAsync(
  media: MediaFile,
  context?: MediaContext,
  providedBlob?: Blob | null,
): Promise<void> {
  if (!hasLocalFolder()) return;

  try {
    const blob = await resolveMediaBlob(media, providedBlob);
    if (!blob) return;

    const folder = buildSessionFolder(media.sessionId, context);
    const sub = getSubfolder(media.type);
    const ext = getFileExtension(media, blob.type);
    const filePath = `${folder}/${sub}/${media.id}.${ext}`;
    await writeToLocalFolder(filePath, blob);

    const metaBlob = new Blob(
      [
        JSON.stringify({
          ...media,
          size: blob.size || media.size,
          dataUrl: `__local__/${sub}/${media.id}.${ext}`,
          _folder: folder,
        }),
      ],
      { type: 'application/json' },
    );
    await writeToLocalFolder(`${folder}/${media.id}.meta.json`, metaBlob);
  } catch (err) {
    console.warn('Failed to save to local folder:', err);
  }
}

/**
 * Mark an already-stored local media item as synced in its local `.meta.json`.
 */
export async function markLocalMediaSyncedAsync(
  mediaId: string,
  sessionId: string,
  context?: MediaContext,
  extra?: Partial<MediaFile>,
): Promise<void> {
  if (!hasLocalFolder()) return;
  try {
    const folder = (await findFolderForMedia(mediaId, sessionId, context)) ?? buildSessionFolder(sessionId, context);
    const metaFile = await readFromLocalFolder(`${folder}/${mediaId}.meta.json`);
    if (!metaFile) return;
    const meta = JSON.parse(await metaFile.text());
    const updated = {
      ...meta,
      ...(extra?.size ? { size: extra.size } : {}),
      isSynced: true,
    };
    const metaBlob = new Blob([JSON.stringify(updated)], { type: 'application/json' });
    await writeToLocalFolder(`${folder}/${mediaId}.meta.json`, metaBlob);
  } catch {}
}

/**
 * Upload a media blob to the main server via multipart POST /api/media/blob
 * with automatic retry on transient failures.
 */
export async function uploadMediaBlobToServer(
  media: MediaFile,
  providedBlob?: Blob | null,
  context?: MediaContext,
  maxRetries = 2,
): Promise<{ ok: boolean; size?: number; url?: string }> {
  const blob = await resolveMediaBlob(media, providedBlob);
  if (!blob) return { ok: false };

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const formData = new FormData();
      formData.append('sessionId', media.sessionId);
      formData.append('mediaId', media.id);
      formData.append('type', media.type);
      formData.append('filename', media.filename);
      formData.append('source', media.source);
      formData.append('capturedAt', media.capturedAt);
      if (media.label) formData.append('label', media.label);
      if (media.annotations) formData.append('annotations', media.annotations);
      if (media.reportId) formData.append('reportId', media.reportId);
      if (context?.patientName) formData.append('patientName', context.patientName);
      if (context?.patientCode) formData.append('patientCode', context.patientCode);
      if (context?.procedureType) formData.append('procedureType', context.procedureType);
      if (context?.scheduledAt) formData.append('scheduledAt', context.scheduledAt);
      // Append file LAST so @fastify/multipart parses all metadata fields before file stream
      formData.append('file', blob, media.filename);

      const res = await apiFetch('/api/media/blob', { method: 'POST', body: formData });
      if (res.ok) {
        const result = await res.json().catch(() => null);
        const size = result?.size || blob.size || media.size;
        void markLocalMediaSyncedAsync(media.id, media.sessionId, context, { size });
        return { ok: true, size, url: result?.url };
      }
      lastError = new Error(`Upload returned HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }

  console.error(`Failed to upload ${media.filename} to server:`, lastError);
  return { ok: false };
}

export async function updateMediaItemAsync(
  mediaId: string,
  updates: Partial<MediaFile>,
  context?: MediaContext,
): Promise<void> {
  const sessionId = updates.sessionId;
  if (!sessionId) return;

  if (hasLocalFolder()) {
    try {
      const folder = (await findFolderForMedia(mediaId, sessionId, context)) ?? buildSessionFolder(sessionId, context);
      const metaFile = await readFromLocalFolder(`${folder}/${mediaId}.meta.json`);
      if (metaFile) {
        const text = await metaFile.text();
        const meta = JSON.parse(text);
        const updated = { ...meta, ...updates };
        // Keep __local__ pointer intact in meta.json
        if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('__local__/')) {
          updated.dataUrl = meta.dataUrl;
        }
        const metaBlob = new Blob([JSON.stringify(updated)], { type: 'application/json' });
        await writeToLocalFolder(`${folder}/${mediaId}.meta.json`, metaBlob);
      }
    } catch {}
  }

  const payload: Record<string, string> = {};
  if (updates.label !== undefined) payload.label = updates.label;
  if (updates.annotations !== undefined) payload.annotations = updates.annotations;

  if (Object.keys(payload).length > 0) {
    await apiFetch('/api/media', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, mediaId, updates: payload }),
    }).catch(() => {});
  }
}

export async function deleteMediaItemAsync(
  mediaId: string,
  sessionId?: string,
  context?: MediaContext,
): Promise<void> {
  if (!sessionId) return;

  const tasks: Promise<unknown>[] = [
    apiFetch(`/api/media?sessionId=${encodeURIComponent(sessionId)}&mediaId=${encodeURIComponent(mediaId)}`, {
      method: 'DELETE',
    }).catch(() => {}),
  ];

  if (hasLocalFolder()) {
    tasks.push(
      (async () => {
        try {
          const folder = (await findFolderForMedia(mediaId, sessionId, context)) ?? buildSessionFolder(sessionId, context);
          await deleteLocalMediaFiles(folder, mediaId);
        } catch {}
      })(),
    );
  }

  // AWAIT both local and server deletion so immediate refreshes never revive deleted items
  await Promise.all(tasks);
}

export async function deleteMediaForSessionAsync(sessionId: string, context?: MediaContext): Promise<void> {
  await Promise.all([
    deleteLocalMediaForSession(sessionId, context).catch(() => {}),
    apiFetch(`/api/media?sessionId=${encodeURIComponent(sessionId)}&deleteAll=true`, { method: 'DELETE' }).catch(() => {}),
  ]);
}

export async function getAllMediaAsync(): Promise<Record<string, MediaFile[]>> {
  try {
    const res = await apiFetch('/api/media?all=true');
    if (res.ok) return await res.json();
  } catch {}
  return {};
}

export async function importMediaAsync(media: Record<string, MediaFile[]>): Promise<void> {
  await clearAllMediaAsync();
  const allItems = Object.values(media).flat();
  for (const item of allItems) {
    await apiFetch('/api/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item),
    }).catch(() => {});
  }
}

export async function clearAllMediaAsync(): Promise<void> {
  await apiFetch('/api/media?clearAll=true', { method: 'DELETE' }).catch(() => {});
}

export interface SessionMediaCounts {
  images: number;
  videos: number;
  reports: number;
  total: number;
}

/**
 * Lightweight aggregate query returning media counts per session from the server.
 * Used by the Transfer dialog to highlight empty target sessions and display existing counts.
 */
export async function fetchServerMediaCounts(): Promise<Record<string, SessionMediaCounts>> {
  try {
    const res = await apiFetch('/api/media?counts=true');
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object') return data as Record<string, SessionMediaCounts>;
    }
  } catch (err) {
    console.warn('Failed to fetch server media counts:', err);
  }
  return {};
}

/**
 * Read a locally cached media file's binary blob directly from the user's local folder.
 */
export async function readLocalMediaBlobAsync(
  mediaId: string,
  sessionId: string,
  context?: MediaContext,
): Promise<File | null> {
  if (!hasLocalFolder()) return null;
  try {
    const folder = await findFolderForMedia(mediaId, sessionId, context);
    if (!folder) return null;
    const metaFile = await readFromLocalFolder(`${folder}/${mediaId}.meta.json`);
    if (!metaFile) return null;
    const meta = JSON.parse(await metaFile.text()) as MediaFile;
    if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('__local__/')) {
      const localRel = meta.dataUrl.replace('__local__/', '');
      return await readFromLocalFolder(`${folder}/${localRel}`);
    }
  } catch (err) {
    console.warn(`Failed to read local blob for ${mediaId}:`, err);
  }
  return null;
}

/**
 * Delete only the local folder copy of a media item without touching the server.
 */
export async function deleteLocalMediaItemOnlyAsync(
  mediaId: string,
  sessionId: string,
  context?: MediaContext,
): Promise<void> {
  if (!hasLocalFolder()) return;
  try {
    const folder = (await findFolderForMedia(mediaId, sessionId, context)) ?? buildSessionFolder(sessionId, context);
    await deleteLocalMediaFiles(folder, mediaId);
  } catch (err) {
    console.warn(`Failed to delete local media item ${mediaId}:`, err);
  }
}

/**
 * Safely move a media item's local folder files (binary + `.meta.json`) from sourceSessionId
 * to targetSessionId. Only deletes source files AFTER target files are verified written.
 */
export async function moveLocalMediaItemAsync(params: {
  item: MediaFile;
  sourceSessionId: string;
  targetSessionId: string;
  sourceContext?: MediaContext;
  targetContext?: MediaContext;
  nextFilename?: string;
  nextLabel?: string;
  isSynced?: boolean;
}): Promise<boolean> {
  if (!hasLocalFolder()) return false;
  const {
    item,
    sourceSessionId,
    targetSessionId,
    sourceContext,
    targetContext,
    nextFilename,
    nextLabel,
    isSynced,
  } = params;

  try {
    const sourceFolder = await findFolderForMedia(item.id, sourceSessionId, sourceContext);
    if (!sourceFolder) return false;

    const metaFile = await readFromLocalFolder(`${sourceFolder}/${item.id}.meta.json`);
    if (!metaFile) return false;
    const meta = JSON.parse(await metaFile.text()) as MediaFile & { _folder?: string };

    let binaryFile: File | null = null;
    let sourceExt: string | null = null;
    if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('__local__/')) {
      const localRel = meta.dataUrl.replace('__local__/', '');
      binaryFile = await readFromLocalFolder(`${sourceFolder}/${localRel}`);
      const extMatch = localRel.match(/\.([a-zA-Z0-9]+)$/);
      if (extMatch) sourceExt = extMatch[1].toLowerCase();
    }

    const targetFolder = buildSessionFolder(targetSessionId, targetContext);
    const sub = getSubfolder(item.type);
    const updatedFilename = nextFilename ?? meta.filename ?? item.filename;
    const ext = sourceExt || getFileExtension({ type: item.type, filename: updatedFilename }, binaryFile?.type);

    const updatedMeta: Record<string, unknown> = {
      ...meta,
      sessionId: targetSessionId,
      filename: updatedFilename,
      isSynced: isSynced ?? meta.isSynced ?? item.isSynced ?? false,
      _folder: targetFolder,
    };
    if (nextLabel !== undefined) {
      updatedMeta.label = nextLabel;
    } else if ('label' in item && item.label === undefined) {
      delete updatedMeta.label;
    }

    if (binaryFile) {
      const targetBinPath = `${targetFolder}/${sub}/${item.id}.${ext}`;
      const wroteBin = await writeToLocalFolder(targetBinPath, binaryFile);
      if (!wroteBin) return false;
      updatedMeta.dataUrl = `__local__/${sub}/${item.id}.${ext}`;
      updatedMeta.size = binaryFile.size || meta.size || item.size;
    } else if (updatedMeta.isSynced) {
      updatedMeta.dataUrl = `/api/media/blob?sessionId=${encodeURIComponent(targetSessionId)}&mediaId=${encodeURIComponent(item.id)}`;
    } else {
      return false;
    }

    const metaBlob = new Blob([JSON.stringify(updatedMeta)], { type: 'application/json' });
    const wroteMeta = await writeToLocalFolder(`${targetFolder}/${item.id}.meta.json`, metaBlob);
    if (!wroteMeta) return false;

    if (sourceFolder !== targetFolder) {
      await deleteLocalMediaFiles(sourceFolder, item.id);
    }

    return true;
  } catch (err) {
    console.warn(`Failed to move local media item ${item.id}:`, err);
    return false;
  }
}

export async function migrateLocalStorageMedia(): Promise<void> {}
