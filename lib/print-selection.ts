import type { MediaFile, PrintMode, PrintedDocumentRecord, Report } from '@/lib/types';

export type { PrintMode };

export const PRINT_MODES: PrintMode[] = ['report-5', 'report-6', 'images-only', 'images-15'];

export const PRINT_MODE_SHORT_LABELS: Record<PrintMode, string> = {
  'report-5': 'Report + 5',
  'report-6': 'Report + 6',
  'images-only': '12 Images',
  'images-15': '15 Images',
};

export type PrintPick = {
  id: string;
  filename: string;
};

export type StoredPrintVisit = {
  version: 4;
  mode: PrintMode;
  selections: Partial<Record<PrintMode, PrintPick[]>>;
  allPicks?: PrintPick[];
  updatedAt: string;
};

const memory = new Map<string, StoredPrintVisit>();

function visitKey(id: string) {
  return `endo_print_visit_${id}`;
}

function modeKey(id: string, mode: string) {
  return `endo_print_sel_${id}_${mode}`;
}

export function isPrintMode(value: unknown): value is PrintMode {
  return (
    value === 'report-5' ||
    value === 'report-6' ||
    value === 'images-only' ||
    value === 'images-15'
  );
}

function readJson(key: string): unknown {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota / private mode — in-memory map still holds the visit */
  }
}

export function idsToPicks(ids: unknown, media: MediaFile[] = []): PrintPick[] {
  if (!Array.isArray(ids)) return [];
  return ids
    .map((id) => {
      if (typeof id !== 'string' || !id) return null;
      const match = media.find((item) => item.id === id);
      return { id, filename: match?.filename ?? '' };
    })
    .filter((item): item is PrintPick => Boolean(item));
}

export function getModeLimit(mode: PrintMode) {
  switch (mode) {
    case 'report-5':
      return 5;
    case 'report-6':
      return 6;
    case 'images-15':
      return 15;
    case 'images-only':
    default:
      return 12;
  }
}

/**
 * Extract per-mode saved selections from a server Report document.
 * Merges `report.printSelections`, `report.printedDocuments`, and legacy `report.selectedImages`.
 */
export function extractServerPrintSelections(
  report?: Report | null,
): Partial<Record<PrintMode, string[]>> {
  const result: Partial<Record<PrintMode, string[]>> = {};
  if (!report) return result;

  if (report.printSelections && typeof report.printSelections === 'object') {
    for (const mode of PRINT_MODES) {
      const ids = report.printSelections[mode];
      if (Array.isArray(ids)) {
        result[mode] = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
      }
    }
  }

  // Backfill from printedDocuments if a mode was printed but not in printSelections
  if (Array.isArray(report.printedDocuments)) {
    for (const doc of report.printedDocuments) {
      if (isPrintMode(doc.mode) && result[doc.mode] === undefined && Array.isArray(doc.selectedImages)) {
        result[doc.mode] = doc.selectedImages.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        );
      }
    }
  }

  // Backfill legacy single `selectedImages` + `printMode`
  if (Array.isArray(report.selectedImages) && report.selectedImages.length > 0) {
    const legacyMode: PrintMode = isPrintMode(report.printMode) ? report.printMode : 'report-5';
    if (result[legacyMode] === undefined) {
      result[legacyMode] = report.selectedImages;
    }
  }

  return result;
}

export function getPrintedDocumentForMode(
  report: Report | null | undefined,
  mode: PrintMode,
): PrintedDocumentRecord | undefined {
  return report?.printedDocuments?.find((doc) => doc.mode === mode);
}

export function loadPrintVisit(
  contextId: string,
  media: MediaFile[] = [],
  initialImageIds?: string[],
  initialMode?: string,
  serverSelections?: Partial<Record<PrintMode, string[]>>,
): StoredPrintVisit {
  const cached = memory.get(contextId);
  if (cached) {
    // Hydrate any server selections not yet present locally
    if (serverSelections) {
      for (const m of PRINT_MODES) {
        if (serverSelections[m] !== undefined) {
          cached.selections[m] = idsToPicks(serverSelections[m], media);
        }
      }
    }
    return cached;
  }

  const stored = readJson(visitKey(contextId));
  let mode: PrintMode = isPrintMode(initialMode) ? initialMode : 'report-5';
  const selections: StoredPrintVisit['selections'] = {};
  let allPicks: PrintPick[] = [];
  let updatedAt = new Date().toISOString();

  if (stored && typeof stored === 'object' && Number((stored as any).version) >= 2) {
    const visit = stored as StoredPrintVisit;
    if (!isPrintMode(initialMode) && isPrintMode(visit.mode)) {
      mode = visit.mode;
    }
    if (visit.selections) {
      for (const m of PRINT_MODES) {
        if (Array.isArray(visit.selections[m])) {
          selections[m] = visit.selections[m];
        }
      }
    }
    if (Array.isArray(visit.allPicks)) {
      allPicks = visit.allPicks;
    }
    if (visit.updatedAt) updatedAt = visit.updatedAt;
  } else {
    // Legacy per-mode localStorage keys
    const storedMode = readJson(`endo_print_mode_${contextId}`);
    if (!isPrintMode(initialMode) && isPrintMode(storedMode)) {
      mode = storedMode;
    }
    for (const nextMode of PRINT_MODES) {
      const raw = readJson(modeKey(contextId, nextMode));
      if (Array.isArray(raw)) selections[nextMode] = idsToPicks(raw, media);
    }
  }

  // Server selections ALWAYS take precedence so all PCs see the shared saved choices
  if (serverSelections) {
    for (const m of PRINT_MODES) {
      if (serverSelections[m] !== undefined) {
        selections[m] = idsToPicks(serverSelections[m], media);
      }
    }
  }

  if (initialImageIds?.length && allPicks.length === 0) {
    allPicks = idsToPicks(initialImageIds, media);
    if (selections[mode] === undefined) {
      selections[mode] = allPicks.slice(0, getModeLimit(mode));
    }
  }

  const next: StoredPrintVisit = {
    version: 4,
    mode,
    selections,
    allPicks,
    updatedAt,
  };
  memory.set(contextId, next);
  return next;
}

export function savePrintVisit(contextId: string, visit: StoredPrintVisit) {
  const next: StoredPrintVisit = {
    ...visit,
    version: 4,
    updatedAt: new Date().toISOString(),
  };
  memory.set(contextId, next);
  writeJson(visitKey(contextId), next);
  writeJson(`endo_print_mode_${contextId}`, next.mode);
  const picks = next.selections[next.mode] ?? [];
  writeJson(modeKey(contextId, next.mode), picks.map((item) => item.id));
}

export function resolvePrintPicks(
  picks: PrintPick[] | undefined,
  media: MediaFile[],
  limit: number,
) {
  if (!picks?.length || media.length === 0) return [];
  const used = new Set<string>();
  const resolved: string[] = [];

  for (const pick of picks) {
    if (resolved.length >= limit) break;
    const byId = media.find((item) => item.id === pick.id);
    if (byId && !used.has(byId.id)) {
      used.add(byId.id);
      resolved.push(byId.id);
      continue;
    }
    if (pick.filename) {
      const byName = media.find((item) => item.filename === pick.filename && !used.has(item.id));
      if (byName) {
        used.add(byName.id);
        resolved.push(byName.id);
      }
    }
  }

  return resolved;
}

export function hasStoredPrintPicks(
  contextId: string,
  mode: PrintMode,
  serverSelections?: Partial<Record<PrintMode, string[]>>,
) {
  if (serverSelections && serverSelections[mode] && serverSelections[mode]!.length > 0) {
    return true;
  }
  const visit = loadPrintVisit(contextId);
  return Boolean(visit.selections[mode] && visit.selections[mode]!.length > 0);
}

export function toPrintPicks(ids: string[], media: MediaFile[]): PrintPick[] {
  return ids.map((id) => {
    const match = media.find((item) => item.id === id);
    return { id, filename: match?.filename ?? '' };
  });
}

/**
 * Remember the user's chosen images for THIS specific print mode WITHOUT clobbering
 * the user's explicitly saved selections for the other 3 print modes!
 */
export function rememberPrintSelection(
  contextId: string,
  mode: PrintMode,
  ids: string[],
  media: MediaFile[],
  secondaryContextId?: string,
) {
  const visit = loadPrintVisit(contextId, media);
  visit.mode = mode;
  const newPicks = toPrintPicks(ids, media);
  visit.selections[mode] = newPicks;

  // Keep allPicks as a convenient pool for modes that have NOT been configured yet
  const chosenIds = new Set(ids);
  const mergedPicks = [...newPicks];
  if (visit.allPicks) {
    for (const p of visit.allPicks) {
      if (!chosenIds.has(p.id) && !mergedPicks.some((x) => x.id === p.id)) {
        mergedPicks.push(p);
      }
    }
  }
  visit.allPicks = mergedPicks;

  savePrintVisit(contextId, visit);
  if (secondaryContextId && secondaryContextId !== contextId) {
    savePrintVisit(secondaryContextId, visit);
  }
}

export function restorePrintSelection(
  contextId: string,
  mode: PrintMode,
  media: MediaFile[],
  limit: number,
  initialImageIds?: string[],
  secondaryContextId?: string,
  serverSelections?: Partial<Record<PrintMode, string[]>>,
): string[] {
  const visit = loadPrintVisit(contextId, media, initialImageIds, undefined, serverSelections);
  if (visit.mode !== mode) {
    visit.mode = mode;
    savePrintVisit(contextId, visit);
  }

  // 1. Explicit server-persisted picks for THIS exact mode (shared across all PCs!)
  if (serverSelections && serverSelections[mode] !== undefined) {
    if (serverSelections[mode]!.length === 0) return [];
    const resolved = resolvePrintPicks(idsToPicks(serverSelections[mode], media), media, limit);
    if (resolved.length > 0) return resolved;
  }

  // 2. Explicit local picks for THIS exact mode
  if (visit.selections[mode] !== undefined) {
    if (visit.selections[mode]!.length === 0) return [];
    const resolved = resolvePrintPicks(visit.selections[mode], media, limit);
    if (resolved.length > 0) return resolved;
  }

  // 3. Fallback to initialImageIds (legacy report.selectedImages)
  if (initialImageIds?.length) {
    const picks = idsToPicks(initialImageIds, media);
    const resolved = resolvePrintPicks(picks, media, limit);
    if (resolved.length > 0) return resolved;
  }

  // 4. Fallback to accumulated allPicks if this mode has never been explicitly configured
  if (visit.allPicks?.length) {
    const resolved = resolvePrintPicks(visit.allPicks, media, limit);
    if (resolved.length > 0) return resolved;
  }

  // 5. Fallback to secondaryContextId (session-level cache)
  if (secondaryContextId && secondaryContextId !== contextId) {
    const secVisit = loadPrintVisit(secondaryContextId, media);
    if (secVisit.selections[mode]?.length) {
      const resolved = resolvePrintPicks(secVisit.selections[mode], media, limit);
      if (resolved.length > 0) return resolved;
    }
  }

  // 6. Default to first N images from media gallery
  return media.slice(0, limit).map((item) => item.id);
}

/**
 * Remove transferred/deleted media IDs from both in-memory and localStorage print
 * selection caches so source session reports never retain stale image references.
 */
export function pruneMediaIdsFromPrintCache(contextIds: string[], removedMediaIds: string[]) {
  if (contextIds.length === 0 || removedMediaIds.length === 0) return;
  const removed = new Set(removedMediaIds);

  for (const contextId of contextIds) {
    const cached = memory.get(contextId);
    const stored = (cached ?? readJson(visitKey(contextId))) as StoredPrintVisit | null;
    if (stored && typeof stored === 'object') {
      let changed = false;
      const nextSelections: StoredPrintVisit['selections'] = { ...(stored.selections ?? {}) };
      for (const mode of PRINT_MODES) {
        const list = nextSelections[mode];
        if (Array.isArray(list)) {
          const filtered = list.filter((p) => !removed.has(p.id));
          if (filtered.length !== list.length) {
            nextSelections[mode] = filtered;
            changed = true;
          }
        }
      }
      let nextAllPicks = stored.allPicks;
      if (Array.isArray(stored.allPicks)) {
        const filteredAll = stored.allPicks.filter((p) => !removed.has(p.id));
        if (filteredAll.length !== stored.allPicks.length) {
          nextAllPicks = filteredAll;
          changed = true;
        }
      }
      if (changed) {
        savePrintVisit(contextId, {
          ...stored,
          selections: nextSelections,
          allPicks: nextAllPicks,
        });
      }
    }

    for (const mode of PRINT_MODES) {
      const legacy = readJson(modeKey(contextId, mode));
      if (Array.isArray(legacy)) {
        const filtered = legacy.filter((id) => typeof id === 'string' && !removed.has(id));
        if (filtered.length !== legacy.length) {
          writeJson(modeKey(contextId, mode), filtered);
        }
      }
    }
  }
}
