/**
 * Smart media & report transfer algorithms and atomic client/server orchestration.
 *
 * Solves the real-world endoscopy workflow mix-up where Patient #2's photos, videos,
 * or reports are accidentally captured inside Patient #1's session.
 */

import { apiFetch } from '@/lib/api-client';
import { STORAGE_KEYS } from '@/lib/constants';
import {
  addMediaItemAsync,
  deleteLocalMediaItemOnlyAsync,
  fetchServerMediaForSession,
  getMediaForSessionAsync,
  moveLocalMediaItemAsync,
  readLocalMediaBlobAsync,
  resolveMediaBlob,
  uploadMediaBlobToServer,
  type MediaContext,
  type SessionMediaCounts,
} from '@/lib/media-db';
import { hasLocalFolder } from '@/lib/local-folder-bridge';
import { pruneMediaIdsFromPrintCache } from '@/lib/print-selection';
import { getPatients, getReports, getSessionById, getSettings } from '@/lib/queries';
import { saveReportSnapshot } from '@/lib/report-snapshot';
import { getStorage, setStorageCache } from '@/lib/storage';
import type {
  AppSettings,
  MediaFile,
  Patient,
  PatientSessionJoined,
  ProcedureSession,
  Report,
} from '@/lib/types';
import { getProcedureLabel, isSameProcedureType } from '@/lib/utils';

// ===== Types =====

export type GapThresholdOption = 'auto' | 1 | 3 | 5 | 10;

export interface CaptureGroup {
  groupNumber: number;
  items: MediaFile[];
  startTime: string;
  endTime: string;
  imageCount: number;
  videoCount: number;
  gapBeforeMs: number | null;
  likelySeparatePatient: boolean;
}

export interface CaptureGroupAnalysis {
  orderedMedia: MediaFile[];
  groups: CaptureGroup[];
  effectiveThresholdMs: number;
  hasMultipleGroups: boolean;
}

export type TargetFilterMode = 'all' | 'today' | 'empty';

export interface RankedTargetSession {
  joined: PatientSessionJoined;
  score: number;
  isSuggested: boolean;
  isEmpty: boolean;
  isSameDay: boolean;
  isNextInQueue: boolean;
  isSamePatient: boolean;
  mediaCounts: SessionMediaCounts;
}

export interface RestoreMetadataEntry {
  filename?: string;
  label?: string | null;
}

export interface UndoTransferPayload {
  sourceSessionId: string;
  targetSessionId: string;
  sourcePatientName: string;
  targetPatientName: string;
  mediaIds: string[];
  reportIds: string[];
  restoreMetadata: Record<string, RestoreMetadataEntry>;
}

export interface TransferSessionDataParams {
  sourceSessionId: string;
  targetSessionId: string;
  sourcePatient: Patient;
  sourceSession: ProcedureSession;
  targetPatient: Patient;
  targetSession: ProcedureSession;
  selectedMedia: MediaFile[];
  selectedReportIds?: string[];
  renumberGenericLabels?: boolean;
  restoreMetadata?: Record<string, RestoreMetadataEntry>;
  settings?: AppSettings | null;
  /** Optional hook callback to settle queued/in-flight background uploads before moving */
  settleUploads?: (mediaIds: string[]) => Promise<MediaFile[]>;
}

export interface TransferSessionDataResult {
  success: boolean;
  transferId?: string;
  movedMediaIds: string[];
  movedImageCount: number;
  movedVideoCount: number;
  movedReports: Report[];
  failedMediaIds: string[];
  undoPayload: UndoTransferPayload | null;
  error?: string;
}

// ===== Algorithm 1: Temporal Capture-Batch Clustering =====

const GENERIC_IMAGE_LABEL_RE = /^Image\s+(\d+)$/i;
const GENERIC_VIDEO_LABEL_RE = /^Video\s+(\d+)$/i;
const GENERIC_IMAGE_FILENAME_RE = /^image-(\d+)\.([a-z0-9]+)$/i;
const GENERIC_VIDEO_FILENAME_RE = /^video-(\d+)\.([a-z0-9]+)$/i;

function safeTimestamp(iso?: string): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Chronologically sorts transferable media (images & videos) and clusters them into
 * capture batches separated by procedure turnaround time gaps.
 *
 * In an endoscopy suite, photos within a single procedure are taken seconds apart,
 * while switching patients leaves a noticeable gap (typically >= 2–3 minutes).
 */
export function detectCaptureGroups(
  media: MediaFile[],
  gapThreshold: GapThresholdOption = 'auto',
): CaptureGroupAnalysis {
  const orderedMedia = media
    .filter((item) => item.type === 'image' || item.type === 'video')
    .sort((a, b) => {
      const diff = safeTimestamp(a.capturedAt) - safeTimestamp(b.capturedAt);
      if (diff !== 0) return diff;
      const nameDiff = (a.filename || '').localeCompare(b.filename || '');
      if (nameDiff !== 0) return nameDiff;
      return a.id.localeCompare(b.id);
    });

  if (orderedMedia.length === 0) {
    return {
      orderedMedia: [],
      groups: [],
      effectiveThresholdMs: 3 * 60_000,
      hasMultipleGroups: false,
    };
  }

  const interGaps: number[] = [];
  for (let i = 1; i < orderedMedia.length; i++) {
    const gap = Math.max(
      0,
      safeTimestamp(orderedMedia[i].capturedAt) - safeTimestamp(orderedMedia[i - 1].capturedAt),
    );
    interGaps.push(gap);
  }

  let effectiveThresholdMs: number;
  if (gapThreshold === 'auto') {
    const DEFAULT_MS = 3 * 60_000; // 3 minutes clinical turnaround default
    const MIN_ADAPTIVE_MS = 90_000; // never auto-split on gaps shorter than 90 seconds
    const positiveGaps = interGaps.filter((g) => g > 0);
    const medGap = median(positiveGaps);
    if (orderedMedia.length >= 4 && medGap > 0 && medGap <= 30_000) {
      const adaptiveCandidate = Math.max(MIN_ADAPTIVE_MS, medGap * 6);
      effectiveThresholdMs = Math.min(DEFAULT_MS, adaptiveCandidate);
    } else {
      effectiveThresholdMs = DEFAULT_MS;
    }
  } else {
    effectiveThresholdMs = gapThreshold * 60_000;
  }

  const rawGroups: Array<{ items: MediaFile[]; gapBeforeMs: number | null }> = [
    { items: [orderedMedia[0]], gapBeforeMs: null },
  ];

  for (let i = 1; i < orderedMedia.length; i++) {
    const gap = interGaps[i - 1];
    if (gap >= effectiveThresholdMs) {
      rawGroups.push({ items: [orderedMedia[i]], gapBeforeMs: gap });
    } else {
      rawGroups[rawGroups.length - 1].items.push(orderedMedia[i]);
    }
  }

  const groups: CaptureGroup[] = rawGroups.map((group, idx) => {
    let imageCount = 0;
    let videoCount = 0;
    for (const item of group.items) {
      if (item.type === 'image') imageCount += 1;
      else if (item.type === 'video') videoCount += 1;
    }
    return {
      groupNumber: idx + 1,
      items: group.items,
      startTime: group.items[0].capturedAt,
      endTime: group.items[group.items.length - 1].capturedAt,
      imageCount,
      videoCount,
      gapBeforeMs: group.gapBeforeMs,
      likelySeparatePatient: idx > 0,
    };
  });

  return {
    orderedMedia,
    groups,
    effectiveThresholdMs,
    hasMultipleGroups: groups.length > 1,
  };
}

/**
 * Format a millisecond gap cleanly (e.g., "45s", "14m", "1h 20m", "2d 4h").
 */
export function formatGapDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds >= 15 && totalMinutes < 5 ? `${totalMinutes}m ${remSeconds}s` : `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Select an item and all media captured at or after it in chronological order.
 * Ideal when Patient #2's captures were appended after Patient #1's captures.
 */
export function selectFromItemOnwards(orderedMedia: MediaFile[], startMediaId: string): string[] {
  const index = orderedMedia.findIndex((item) => item.id === startMediaId);
  if (index < 0) return [];
  return orderedMedia.slice(index).map((item) => item.id);
}

/**
 * Select an inclusive chronological range between anchorId and targetId (Shift+Click).
 */
export function selectMediaRange(
  orderedMedia: MediaFile[],
  anchorId: string,
  targetId: string,
): string[] {
  const a = orderedMedia.findIndex((item) => item.id === anchorId);
  const b = orderedMedia.findIndex((item) => item.id === targetId);
  if (a < 0 || b < 0) return targetId ? [targetId] : [];
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  return orderedMedia.slice(start, end + 1).map((item) => item.id);
}

// ===== Algorithm 2: Multi-Signal Target Patient/Session Ranking =====

function isSameCalendarDay(dateA: Date, dateB: Date): boolean {
  return (
    dateA.getFullYear() === dateB.getFullYear() &&
    dateA.getMonth() === dateB.getMonth() &&
    dateA.getDate() === dateB.getDate()
  );
}

export function rankTargetSessions(params: {
  allSessions: PatientSessionJoined[];
  sourceSession: ProcedureSession;
  sourcePatient: Patient;
  selectedMedia: MediaFile[];
  mediaCounts: Record<string, SessionMediaCounts>;
  searchQuery?: string;
  filterMode?: TargetFilterMode;
}): RankedTargetSession[] {
  const {
    allSessions,
    sourceSession,
    sourcePatient,
    selectedMedia,
    mediaCounts,
    searchQuery = '',
    filterMode = 'all',
  } = params;

  const query = searchQuery.trim().toLowerCase();
  const today = new Date();

  // Reference timestamp: earliest selected media capture time if available, else source session scheduledAt
  const earliestSelectedMs =
    selectedMedia.length > 0
      ? Math.min(...selectedMedia.map((m) => safeTimestamp(m.capturedAt)).filter((t) => t > 0))
      : 0;
  const referenceDate =
    earliestSelectedMs > 0 && Number.isFinite(earliestSelectedMs)
      ? new Date(earliestSelectedMs)
      : new Date(sourceSession.scheduledAt);
  const sourceSchedMs = safeTimestamp(sourceSession.scheduledAt);

  const ranked: RankedTargetSession[] = [];

  for (const joined of allSessions) {
    if (joined.session.id === sourceSession.id) continue;

    const counts: SessionMediaCounts = mediaCounts[joined.session.id] ?? {
      images: 0,
      videos: 0,
      reports: 0,
      total: 0,
    };
    const isEmpty = counts.total === 0;
    const targetSchedDate = new Date(joined.session.scheduledAt);
    const targetSchedMs = safeTimestamp(joined.session.scheduledAt);
    const targetCreatedMs = safeTimestamp(joined.session.createdAt);
    const isTodaySession =
      !Number.isNaN(targetSchedDate.getTime()) && isSameCalendarDay(targetSchedDate, today);
    const isSameDay =
      !Number.isNaN(targetSchedDate.getTime()) &&
      !Number.isNaN(referenceDate.getTime()) &&
      isSameCalendarDay(targetSchedDate, referenceDate);

    if (filterMode === 'today' && !isTodaySession && !isSameDay) continue;
    if (filterMode === 'empty' && !isEmpty) continue;

    if (query) {
      const procLabel = getProcedureLabel(joined.session.procedureType).toLowerCase();
      const haystack = [
        joined.patient.fullName,
        joined.patient.patientCode,
        joined.patient.phone,
        joined.session.doctorName,
        joined.session.procedureType,
        procLabel,
        joined.session.scheduledAt.slice(0, 10),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }

    const deltaAfterSourceMs = targetSchedMs - sourceSchedMs;
    const createdDeltaMs = targetCreatedMs - safeTimestamp(sourceSession.createdAt);
    const isNextInQueue =
      isSameDay &&
      ((deltaAfterSourceMs >= -15 * 60_000 && deltaAfterSourceMs <= 4 * 3600_000) ||
        (createdDeltaMs > 0 && createdDeltaMs <= 4 * 3600_000));
    const isSamePatient = joined.patient.id === sourcePatient.id;

    let score = 0;
    if (isEmpty) score += 45;
    else score -= 8;

    if (isSameDay) score += 35;
    else if (isTodaySession) score += 20;

    if (isNextInQueue) score += 25;

    if (joined.session.status === 'waiting' || joined.session.status === 'in-progress') {
      score += 15;
    } else if (joined.session.status === 'cancelled') {
      score -= 25;
    }

    if (
      joined.session.doctorName &&
      sourceSession.doctorName &&
      joined.session.doctorName.toLowerCase() === sourceSession.doctorName.toLowerCase()
    ) {
      score += 12;
    }

    if (isSameProcedureType(joined.session.procedureType, sourceSession.procedureType)) {
      score += 6;
    }

    // Slight recency tie-breaker (newer sessions first)
    const isSuggested =
      joined.session.status !== 'cancelled' && isEmpty && isSameDay && score >= 80;

    ranked.push({
      joined,
      score,
      isSuggested,
      isEmpty,
      isSameDay,
      isNextInQueue,
      isSamePatient,
      mediaCounts: counts,
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return safeTimestamp(b.joined.session.scheduledAt) - safeTimestamp(a.joined.session.scheduledAt);
  });

  return ranked;
}

// ===== Local Generic Renumbering Helper (for unsynced local-only items) =====

interface LocalCounters {
  nextImageIndex: number;
  nextVideoIndex: number;
  existingFilenames: Set<string>;
}

function buildLocalCounters(existingMedia: MediaFile[], seed?: { nextImageIndex: number; nextVideoIndex: number }): LocalCounters {
  let imageCount = 0;
  let videoCount = 0;
  let maxImageNum = 0;
  let maxVideoNum = 0;
  const existingFilenames = new Set<string>();

  for (const m of existingMedia) {
    if (m.filename) existingFilenames.add(m.filename.toLowerCase());
    if (m.type === 'image') {
      imageCount += 1;
      const lbl = m.label?.match(GENERIC_IMAGE_LABEL_RE);
      if (lbl) maxImageNum = Math.max(maxImageNum, Number(lbl[1]) || 0);
      const fn = m.filename?.match(GENERIC_IMAGE_FILENAME_RE);
      if (fn) maxImageNum = Math.max(maxImageNum, Number(fn[1]) || 0);
    } else if (m.type === 'video') {
      videoCount += 1;
      const lbl = m.label?.match(GENERIC_VIDEO_LABEL_RE);
      if (lbl) maxVideoNum = Math.max(maxVideoNum, Number(lbl[1]) || 0);
      const fn = m.filename?.match(GENERIC_VIDEO_FILENAME_RE);
      if (fn) maxVideoNum = Math.max(maxVideoNum, Number(fn[1]) || 0);
    }
  }

  return {
    nextImageIndex: Math.max(imageCount + 1, maxImageNum + 1, seed?.nextImageIndex ?? 1),
    nextVideoIndex: Math.max(videoCount + 1, maxVideoNum + 1, seed?.nextVideoIndex ?? 1),
    existingFilenames,
  };
}

function computeLocalTransferredMeta(
  item: MediaFile,
  counters: LocalCounters,
  renumberGenericLabels: boolean,
  restoreOverride?: RestoreMetadataEntry,
): { filename: string; label?: string } {
  if (restoreOverride) {
    return {
      filename: restoreOverride.filename ?? item.filename,
      label: restoreOverride.label === null ? undefined : (restoreOverride.label ?? item.label),
    };
  }
  if (!renumberGenericLabels) {
    return { filename: item.filename, label: item.label };
  }

  if (item.type === 'image') {
    const labelIsGeneric = !item.label || GENERIC_IMAGE_LABEL_RE.test(item.label.trim());
    const fnMatch = item.filename?.match(GENERIC_IMAGE_FILENAME_RE);
    const filenameIsGeneric = Boolean(fnMatch);
    if (!labelIsGeneric && !filenameIsGeneric) return { filename: item.filename, label: item.label };

    const ext = fnMatch ? fnMatch[2].toLowerCase() : (item.filename.split('.').pop()?.toLowerCase() || 'jpg');
    let idx = counters.nextImageIndex;
    while (counters.existingFilenames.has(`image-${idx}.${ext}`)) idx += 1;
    counters.nextImageIndex = idx + 1;
    const nextFilename = filenameIsGeneric ? `image-${idx}.${ext}` : item.filename;
    counters.existingFilenames.add(nextFilename.toLowerCase());
    return {
      filename: nextFilename,
      label: labelIsGeneric ? `Image ${idx}` : item.label,
    };
  }

  if (item.type === 'video') {
    const labelIsGeneric = !item.label || GENERIC_VIDEO_LABEL_RE.test(item.label.trim());
    const fnMatch = item.filename?.match(GENERIC_VIDEO_FILENAME_RE);
    const filenameIsGeneric = Boolean(fnMatch);
    if (!labelIsGeneric && !filenameIsGeneric) return { filename: item.filename, label: item.label };

    const ext = fnMatch ? fnMatch[2].toLowerCase() : (item.filename.split('.').pop()?.toLowerCase() || 'webm');
    let idx = counters.nextVideoIndex;
    while (counters.existingFilenames.has(`video-${idx}.${ext}`)) idx += 1;
    counters.nextVideoIndex = idx + 1;
    const nextFilename = filenameIsGeneric ? `video-${idx}.${ext}` : item.filename;
    counters.existingFilenames.add(nextFilename.toLowerCase());
    return {
      filename: nextFilename,
      label: labelIsGeneric ? `Video ${idx}` : item.label,
    };
  }

  return { filename: item.filename, label: item.label };
}

// ===== Algorithm 3: Full Client/Server Atomic Transfer Orchestration =====

export async function transferSessionData(
  params: TransferSessionDataParams,
): Promise<TransferSessionDataResult> {
  const {
    sourceSessionId,
    targetSessionId,
    sourcePatient,
    sourceSession,
    targetPatient,
    targetSession,
    selectedReportIds = [],
    renumberGenericLabels = true,
    restoreMetadata,
    settleUploads,
  } = params;

  const uniqueReportIds = Array.from(new Set(selectedReportIds));
  const requestedMedia = params.selectedMedia.filter(
    (m) => m.type === 'image' || m.type === 'video',
  );
  const requestedMediaIds = Array.from(new Set(requestedMedia.map((m) => m.id)));

  if (sourceSessionId === targetSessionId) {
    return {
      success: false,
      movedMediaIds: [],
      movedImageCount: 0,
      movedVideoCount: 0,
      movedReports: [],
      failedMediaIds: requestedMediaIds,
      undoPayload: null,
      error: 'Source and target sessions must be different.',
    };
  }

  if (requestedMediaIds.length === 0 && uniqueReportIds.length === 0) {
    return {
      success: false,
      movedMediaIds: [],
      movedImageCount: 0,
      movedVideoCount: 0,
      movedReports: [],
      failedMediaIds: [],
      undoPayload: null,
      error: 'No items selected for transfer.',
    };
  }

  const sourceContext: MediaContext = {
    patientName: sourcePatient.fullName,
    patientCode: sourcePatient.patientCode,
    procedureType: sourceSession.procedureType,
    scheduledAt: sourceSession.scheduledAt,
  };
  const targetContext: MediaContext = {
    patientName: targetPatient.fullName,
    patientCode: targetPatient.patientCode,
    procedureType: targetSession.procedureType,
    scheduledAt: targetSession.scheduledAt,
  };

  // 1. Settle any queued/in-flight background uploads for selected items so we have zero race conditions
  let authoritativeMediaMap = new Map<string, MediaFile>(
    requestedMedia.map((m) => [m.id, m]),
  );
  if (settleUploads && requestedMediaIds.length > 0) {
    try {
      const freshList = await settleUploads(requestedMediaIds);
      for (const item of freshList) {
        if (authoritativeMediaMap.has(item.id)) {
          authoritativeMediaMap.set(item.id, item);
        }
      }
    } catch (err) {
      console.warn('Warning settling uploads before transfer:', err);
    }
  }

  const orderedSelected = Array.from(authoritativeMediaMap.values()).sort(
    (a, b) => safeTimestamp(a.capturedAt) - safeTimestamp(b.capturedAt),
  );

  const syncedItems = orderedSelected.filter((m) => m.isSynced);
  const unsyncedItems = orderedSelected.filter((m) => !m.isSynced);

  const movedMediaIds: string[] = [];
  const failedMediaIds: string[] = [];
  const undoRestoreMetadata: Record<string, RestoreMetadataEntry> = {};
  let movedImageCount = 0;
  let movedVideoCount = 0;
  let movedReports: Report[] = [];
  let updatedSourceReports: Report[] = [];
  let updatedTargetSession: ProcedureSession | null = null;
  let deletedSnapshotIds: string[] = [];
  let transferId: string | undefined;
  let serverTargetCounters: { nextImageIndex: number; nextVideoIndex: number } | undefined;

  // 2. Move server-synced media + selected reports atomically via backend endpoint
  if (syncedItems.length > 0 || uniqueReportIds.length > 0) {
    const res = await apiFetch('/api/media/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceSessionId,
        targetSessionId,
        mediaIds: syncedItems.map((m) => m.id),
        reportIds: uniqueReportIds,
        renumberGenericLabels,
        restoreMetadata,
      }),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        success: false,
        movedMediaIds: [],
        movedImageCount: 0,
        movedVideoCount: 0,
        movedReports: [],
        failedMediaIds: requestedMediaIds,
        undoPayload: null,
        error: data?.error || `Server transfer failed (HTTP ${res.status}).`,
      };
    }

    transferId = data?.transferId;
    serverTargetCounters = data?.targetCounters;
    movedReports = Array.isArray(data?.movedReports) ? data.movedReports : [];
    updatedSourceReports = Array.isArray(data?.updatedSourceReports)
      ? data.updatedSourceReports
      : [];
    updatedTargetSession = data?.updatedTargetSession ?? null;
    deletedSnapshotIds = Array.isArray(data?.deletedSnapshotIds)
      ? data.deletedSnapshotIds
      : [];

    const prevMeta = (data?.previousMetadata ?? {}) as Record<
      string,
      { filename?: string; label?: string | null }
    >;
    const serverMoved: MediaFile[] = Array.isArray(data?.movedMedia) ? data.movedMedia : [];

    for (const moved of serverMoved) {
      movedMediaIds.push(moved.id);
      if (moved.type === 'image') movedImageCount += 1;
      else if (moved.type === 'video') movedVideoCount += 1;

      const orig = prevMeta[moved.id];
      if (orig) {
        undoRestoreMetadata[moved.id] = {
          filename: orig.filename,
          label: orig.label ?? null,
        };
      }

      // 2b. Synchronize local folder copy (if configured) so source local cache never revives moved files!
      if (hasLocalFolder()) {
        await moveLocalMediaItemAsync({
          item: moved,
          sourceSessionId,
          targetSessionId,
          sourceContext,
          targetContext,
          nextFilename: moved.filename,
          nextLabel: moved.label,
          isSynced: true,
        }).catch(() => {});
      }
    }

    // If any item was marked isSynced in stale UI state but missing on server, fall back to unsynced upload path
    const notFoundIds: string[] = Array.isArray(data?.notFoundMediaIds) ? data.notFoundMediaIds : [];
    for (const missingId of notFoundIds) {
      const localCandidate = syncedItems.find((m) => m.id === missingId);
      if (localCandidate) unsyncedItems.push(localCandidate);
    }
  }

  // 3. Transfer local-only / unsynced media items safely (upload directly to target + move local folder)
  if (unsyncedItems.length > 0) {
    const existingTargetServer = await fetchServerMediaForSession(targetSessionId).catch(
      () => [] as MediaFile[],
    );
    const localCounters = buildLocalCounters(existingTargetServer, serverTargetCounters);

    for (const item of unsyncedItems) {
      try {
        const localBlob = await readLocalMediaBlobAsync(item.id, sourceSessionId, sourceContext);
        const blob = localBlob ?? (await resolveMediaBlob(item));
        if (!blob) {
          failedMediaIds.push(item.id);
          continue;
        }

        const nextMeta = computeLocalTransferredMeta(
          item,
          localCounters,
          renumberGenericLabels,
          restoreMetadata?.[item.id],
        );

        const targetItem: MediaFile = {
          ...item,
          sessionId: targetSessionId,
          filename: nextMeta.filename,
          label: nextMeta.label,
          size: blob.size || item.size,
        };

        // Upload directly to target session on server so cross-PC visibility & persistence are immediate
        const uploaded = await uploadMediaBlobToServer(targetItem, blob, targetContext, 2);
        let storedLocally = false;
        if (hasLocalFolder()) {
          await addMediaItemAsync(
            { ...targetItem, isSynced: uploaded.ok },
            targetContext,
            blob,
          );
          storedLocally = true;
        }

        if (uploaded.ok || storedLocally) {
          // Only delete from source local folder AFTER target save/upload succeeded
          if (hasLocalFolder()) {
            await deleteLocalMediaItemOnlyAsync(item.id, sourceSessionId, sourceContext);
          }
          movedMediaIds.push(item.id);
          if (item.type === 'image') movedImageCount += 1;
          else if (item.type === 'video') movedVideoCount += 1;
          undoRestoreMetadata[item.id] = {
            filename: item.filename,
            label: item.label ?? null,
          };
        } else {
          failedMediaIds.push(item.id);
        }
      } catch (err) {
        console.error(`Failed to transfer unsynced media ${item.id}:`, err);
        failedMediaIds.push(item.id);
      }
    }
  }

  // 4. Clean up old local report snapshots and regenerate fresh snapshots for moved reports
  if (hasLocalFolder() && deletedSnapshotIds.length > 0) {
    await Promise.all(
      deletedSnapshotIds.map((snapId) =>
        deleteLocalMediaItemOnlyAsync(snapId, sourceSessionId, sourceContext).catch(() => {}),
      ),
    );
  }

  const effectiveSettings = params.settings ?? getSettings();
  if (movedReports.length > 0 && effectiveSettings) {
    for (const rep of movedReports) {
      await saveReportSnapshot({
        patient: targetPatient,
        session: updatedTargetSession ?? targetSession,
        report: rep,
        settings: effectiveSettings,
      }).catch((err) => {
        console.warn(`Moved report ${rep.id}, but snapshot regeneration warned:`, err);
      });
    }
  }

  // 5. Update frontend in-memory caches (reports & sessions) + prune stale local print selection cache
  const currentReports = getReports();
  const replacementById = new Map<string, Report>();
  for (const r of updatedSourceReports) replacementById.set(r.id, r);
  for (const r of movedReports) replacementById.set(r.id, r);

  if (replacementById.size > 0) {
    const mergedReports = currentReports.map((r) => replacementById.get(r.id) ?? r);
    for (const r of movedReports) {
      if (!mergedReports.some((existing) => existing.id === r.id)) {
        mergedReports.push(r);
      }
    }
    setStorageCache(STORAGE_KEYS.reports, mergedReports);
  }

  if (updatedTargetSession) {
    const rawSessions = getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? [];
    const nextSessions = rawSessions.map((s) =>
      s.id === updatedTargetSession!.id
        ? { ...s, ...updatedTargetSession!, mediaFiles: [], report: undefined }
        : s,
    );
    setStorageCache(STORAGE_KEYS.sessions, nextSessions);
  }

  if (movedMediaIds.length > 0) {
    const remainingSourceReportIds = getReports()
      .filter((r) => r.sessionId === sourceSessionId)
      .map((r) => `rep_${r.id}`);
    pruneMediaIdsFromPrintCache(
      [sourceSessionId, ...remainingSourceReportIds],
      movedMediaIds,
    );
  }

  const didMoveAnything = movedMediaIds.length > 0 || movedReports.length > 0;
  const undoPayload: UndoTransferPayload | null = didMoveAnything
    ? {
        sourceSessionId: targetSessionId,
        targetSessionId: sourceSessionId,
        sourcePatientName: targetPatient.fullName,
        targetPatientName: sourcePatient.fullName,
        mediaIds: movedMediaIds,
        reportIds: movedReports.map((r) => r.id),
        restoreMetadata: undoRestoreMetadata,
      }
    : null;

  return {
    success: didMoveAnything && failedMediaIds.length === 0,
    transferId,
    movedMediaIds,
    movedImageCount,
    movedVideoCount,
    movedReports,
    failedMediaIds,
    undoPayload,
    error:
      failedMediaIds.length > 0
        ? `${failedMediaIds.length} item(s) could not be transferred and were kept safely in the source session.`
        : undefined,
  };
}

/**
 * Convenience helper to execute an UndoTransferPayload in 1 click,
 * moving items back to their original patient session with their original labels & filenames.
 */
export async function executeUndoTransfer(
  undo: UndoTransferPayload,
  settings?: AppSettings | null,
): Promise<TransferSessionDataResult> {
  const fromSession = getSessionById(undo.sourceSessionId);
  const toSession = getSessionById(undo.targetSessionId);
  const patients = getPatients();
  const fromPatient = fromSession ? patients.find((p) => p.id === fromSession.patientId) : null;
  const toPatient = toSession ? patients.find((p) => p.id === toSession.patientId) : null;

  if (!fromSession || !toSession || !fromPatient || !toPatient) {
    return {
      success: false,
      movedMediaIds: [],
      movedImageCount: 0,
      movedVideoCount: 0,
      movedReports: [],
      failedMediaIds: undo.mediaIds,
      undoPayload: null,
      error: 'Unable to locate original patient session for undo.',
    };
  }

  const currentMediaInTarget = await getMediaForSessionAsync(undo.sourceSessionId, {
    patientName: fromPatient.fullName,
    patientCode: fromPatient.patientCode,
    procedureType: fromSession.procedureType,
    scheduledAt: fromSession.scheduledAt,
  }).catch(() => [] as MediaFile[]);
  const selectedMedia = currentMediaInTarget.filter((m) => undo.mediaIds.includes(m.id));

  return transferSessionData({
    sourceSessionId: undo.sourceSessionId,
    targetSessionId: undo.targetSessionId,
    sourcePatient: fromPatient,
    sourceSession: fromSession,
    targetPatient: toPatient,
    targetSession: toSession,
    selectedMedia,
    selectedReportIds: undo.reportIds,
    renumberGenericLabels: false,
    restoreMetadata: undo.restoreMetadata,
    settings,
  });
}
