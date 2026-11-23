// Persistent per-user crop configuration.
// Stored in both localStorage (instant sync, never cleared by storage cache init)
// and backend MongoDB (/api/storage/user_crop_<userId>) so the current user's crop
// settings never reset across refreshes, patient switches, or re-logins.

import { apiFetch } from '@/lib/api-client';
import { getSession } from '@/lib/auth';

export type CropShape = 'rect' | 'square' | 'circle';

export interface CropConfig {
  // All values are normalized 0..1 relative to the source video frame
  x: number;
  y: number;
  width: number;
  height: number;
  shape: CropShape;
  enabled: boolean;
}

export const DEFAULT_CROP: CropConfig = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  shape: 'rect',
  enabled: false,
};

const USER_KEY_PREFIX = 'endo_crop_user_';
export const GLOBAL_CROP_KEY = 'endo_crop_global';

function resolveUserId(userId?: string): string | null {
  if (userId) return userId;
  if (typeof window === 'undefined') return null;
  return getSession()?.id ?? null;
}

function userLocalKey(userId: string) {
  return `${USER_KEY_PREFIX}${userId}`;
}

function userServerKey(userId: string) {
  return `user_crop_${userId}`;
}

export function sanitizeCropConfig(raw: unknown): CropConfig {
  if (!raw || typeof raw !== 'object') return DEFAULT_CROP;
  const input = raw as Partial<CropConfig>;
  const shape: CropShape =
    input.shape === 'square' || input.shape === 'circle' || input.shape === 'rect'
      ? input.shape
      : 'rect';
  const width =
    typeof input.width === 'number' && Number.isFinite(input.width)
      ? Math.min(1, Math.max(0.05, input.width))
      : 1;
  const height =
    typeof input.height === 'number' && Number.isFinite(input.height)
      ? Math.min(1, Math.max(0.05, input.height))
      : 1;
  const x =
    typeof input.x === 'number' && Number.isFinite(input.x)
      ? Math.max(0, Math.min(1 - width, input.x))
      : 0;
  const y =
    typeof input.y === 'number' && Number.isFinite(input.y)
      ? Math.max(0, Math.min(1 - height, input.y))
      : 0;

  return {
    x,
    y,
    width,
    height,
    shape,
    enabled: Boolean(input.enabled),
  };
}

export function loadCropConfig(_sessionId?: string, userId?: string): CropConfig {
  if (typeof window === 'undefined') return DEFAULT_CROP;
  try {
    const uid = resolveUserId(userId);
    if (uid) {
      const userRaw = window.localStorage.getItem(userLocalKey(uid));
      if (userRaw) {
        return sanitizeCropConfig(JSON.parse(userRaw));
      }
    }
    const globalRaw = window.localStorage.getItem(GLOBAL_CROP_KEY);
    if (globalRaw) {
      return sanitizeCropConfig(JSON.parse(globalRaw));
    }
    return DEFAULT_CROP;
  } catch {
    return DEFAULT_CROP;
  }
}

export function saveCropConfig(_sessionId: string, config: CropConfig, userId?: string): void {
  if (typeof window === 'undefined') return;
  const clean = sanitizeCropConfig(config);
  const serialized = JSON.stringify(clean);
  const uid = resolveUserId(userId);

  try {
    if (uid) {
      window.localStorage.setItem(userLocalKey(uid), serialized);
    }
    window.localStorage.setItem(GLOBAL_CROP_KEY, serialized);

    window.dispatchEvent(new CustomEvent('endo_crop_changed', { detail: clean }));
  } catch {
    // ignore quota errors
  }

  // Persist to backend database for the current user so it survives cache clears & other PCs
  if (uid) {
    apiFetch(`/api/storage/${encodeURIComponent(userServerKey(uid))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: serialized,
    }).catch((err) => {
      console.warn('Failed to persist crop config to server:', err);
    });
  }
}

/**
 * Sync the current user's saved crop configuration from the server on login / app boot.
 * If server has saved crop settings, hydrate localStorage and notify active video capture hooks.
 * If local browser has saved crop settings that server doesn't have yet, push them to server.
 */
export async function syncCropConfigFromServer(userId?: string): Promise<CropConfig> {
  if (typeof window === 'undefined') return DEFAULT_CROP;
  const uid = resolveUserId(userId);
  if (!uid) return loadCropConfig(undefined, userId);

  try {
    const res = await apiFetch(`/api/storage/${encodeURIComponent(userServerKey(uid))}`);
    if (res.ok) {
      const serverVal = await res.json();
      if (serverVal && typeof serverVal === 'object') {
        const clean = sanitizeCropConfig(serverVal);
        const serialized = JSON.stringify(clean);
        try {
          window.localStorage.setItem(userLocalKey(uid), serialized);
          window.localStorage.setItem(GLOBAL_CROP_KEY, serialized);
        } catch {}
        window.dispatchEvent(new CustomEvent('endo_crop_changed', { detail: clean }));
        return clean;
      }
    }
  } catch (err) {
    console.warn('Failed to sync crop config from server:', err);
  }

  // Fallback: if local already has a user-configured crop, push it up to server once
  const local = loadCropConfig(undefined, uid);
  if (local.enabled || local.x !== 0 || local.y !== 0 || local.width !== 1 || local.height !== 1) {
    apiFetch(`/api/storage/${encodeURIComponent(userServerKey(uid))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(local),
    }).catch(() => {});
  }
  return local;
}

export function clearCropConfig(_sessionId: string, userId?: string): void {
  if (typeof window === 'undefined') return;
  const uid = resolveUserId(userId);
  try {
    if (uid) {
      window.localStorage.removeItem(userLocalKey(uid));
    }
    window.localStorage.removeItem(GLOBAL_CROP_KEY);
    window.dispatchEvent(new CustomEvent('endo_crop_changed', { detail: DEFAULT_CROP }));
  } catch {
    // ignore
  }

  if (uid) {
    apiFetch(`/api/storage/${encodeURIComponent(userServerKey(uid))}`, {
      method: 'DELETE',
    }).catch(() => {});
  }
}

/**
 * Compute pixel-space crop region for a given source frame size.
 * Enforces shape constraints (square/circle => equal width/height in pixels).
 */
export function computeCropRect(config: CropConfig, sourceWidth: number, sourceHeight: number) {
  const sw = Math.max(1, Math.round(sourceWidth));
  const sh = Math.max(1, Math.round(sourceHeight));
  let w = Math.max(1, Math.min(sw, Math.round(config.width * sw)));
  let h = Math.max(1, Math.min(sh, Math.round(config.height * sh)));
  if (config.shape === 'square' || config.shape === 'circle') {
    const side = Math.min(w, h);
    w = side;
    h = side;
  }
  const x = Math.max(0, Math.min(sw - w, Math.round(config.x * sw)));
  const y = Math.max(0, Math.min(sh - h, Math.round(config.y * sh)));
  return { x, y, width: w, height: h };
}

/**
 * Draw a video/image/bitmap source onto the destination canvas, applying the crop.
 * If the shape is 'circle' the corners are masked to transparent.
 * The destination canvas is resized to the crop's pixel size.
 */
export function drawCroppedFrame(
  source: HTMLVideoElement | HTMLCanvasElement | HTMLImageElement | ImageBitmap,
  destination: HTMLCanvasElement,
  config: CropConfig,
  sourceWidth?: number,
  sourceHeight?: number,
) {
  const sw =
    sourceWidth ??
    (source instanceof HTMLVideoElement
      ? source.videoWidth
      : source instanceof HTMLImageElement
        ? source.naturalWidth
        : source.width);
  const sh =
    sourceHeight ??
    (source instanceof HTMLVideoElement
      ? source.videoHeight
      : source instanceof HTMLImageElement
        ? source.naturalHeight
        : source.height);

  if (!sw || !sh) return;

  const rect = computeCropRect(config, sw, sh);

  if (destination.width !== rect.width) destination.width = rect.width;
  if (destination.height !== rect.height) destination.height = rect.height;

  const ctx = destination.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.clearRect(0, 0, destination.width, destination.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (config.shape === 'circle') {
    const radius = Math.min(rect.width, rect.height) / 2;
    ctx.beginPath();
    ctx.arc(rect.width / 2, rect.height / 2, radius, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
  }

  ctx.drawImage(
    source,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    rect.width,
    rect.height,
  );

  ctx.restore();
}

/**
 * Build a MediaStream that produces frames cropped from the source stream.
 * Returns the new stream plus a stop() function that cleans up resources.
 */
export function createCroppedStream(
  sourceVideo: HTMLVideoElement,
  config: CropConfig,
  fps = 30,
): { stream: MediaStream; stop: () => void } {
  const canvas = document.createElement('canvas');
  let stopped = false;
  let rafId = 0;

  const sw = sourceVideo.videoWidth || 1920;
  const sh = sourceVideo.videoHeight || 1080;
  const initialRect = computeCropRect(config, sw, sh);
  canvas.width = initialRect.width;
  canvas.height = initialRect.height;

  const draw = () => {
    if (stopped) return;
    if (sourceVideo.readyState >= 2) {
      drawCroppedFrame(sourceVideo, canvas, config);
    }
    rafId = requestAnimationFrame(draw);
  };

  draw();

  const stream = canvas.captureStream(fps);
  return {
    stream,
    stop: () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      stream.getTracks().forEach((t) => t.stop());
    },
  };
}
