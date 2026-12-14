"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  FileText,
  HardDrive,
  Loader2,
  Play,
  Search,
  Sparkles,
  User,
  Video,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusBadge } from "@/components/shared/status-badge";
import { useAppState } from "@/components/app-provider";
import { useLocale } from "@/hooks/use-locale";
import { getJoinedSessions } from "@/lib/queries";
import { fetchServerMediaCounts, type SessionMediaCounts } from "@/lib/media-db";
import {
  detectCaptureGroups,
  formatGapDuration,
  rankTargetSessions,
  selectFromItemOnwards,
  selectMediaRange,
  transferSessionData,
  type GapThresholdOption,
  type RankedTargetSession,
  type TargetFilterMode,
  type TransferSessionDataResult,
} from "@/lib/media-transfer";
import type { MediaFile, Patient, ProcedureSession, Report } from "@/lib/types";
import { cn, formatDateTime, getProcedureLabel } from "@/lib/utils";
import { formatBytes } from "@/hooks/use-upload-to-server";

export interface TransferMediaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourcePatient: Patient;
  sourceSession: ProcedureSession;
  media: MediaFile[];
  reports?: Report[];
  initialSelectedMediaIds?: string[];
  initialSelectedReportIds?: string[];
  settleUploads?: (mediaIds: string[]) => Promise<MediaFile[]>;
  onTransferred?: (payload: {
    result: TransferSessionDataResult;
    targetPatient: Patient;
    targetSession: ProcedureSession;
  }) => void | Promise<void>;
}

const GAP_OPTIONS: GapThresholdOption[] = ["auto", 1, 3, 5, 10];

function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function TransferMediaDialog({
  open,
  onOpenChange,
  sourcePatient,
  sourceSession,
  media,
  reports = [],
  initialSelectedMediaIds,
  initialSelectedReportIds,
  settleUploads,
  onTransferred,
}: TransferMediaDialogProps) {
  const { t, dir } = useLocale();
  const { dataVersion, settings, refreshData } = useAppState();

  const [selectedMediaIds, setSelectedMediaIds] = useState<string[]>([]);
  const [selectedReportIds, setSelectedReportIds] = useState<string[]>([]);
  const [gapThreshold, setGapThreshold] = useState<GapThresholdOption>("auto");
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<TargetFilterMode>("today");
  const [selectedTargetSessionId, setSelectedTargetSessionId] = useState("");
  const [renumberGenericLabels, setRenumberGenericLabels] = useState(true);
  const [mediaCounts, setMediaCounts] = useState<Record<string, SessionMediaCounts>>({});
  const [loadingCounts, setLoadingCounts] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);

  const lastClickedIdRef = useRef<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const analysis = useMemo(
    () => detectCaptureGroups(media, gapThreshold),
    [media, gapThreshold],
  );
  const transferableMedia = analysis.orderedMedia;

  const selectedMediaSet = useMemo(() => new Set(selectedMediaIds), [selectedMediaIds]);
  const selectedReportSet = useMemo(() => new Set(selectedReportIds), [selectedReportIds]);

  const selectedMediaItems = useMemo(
    () => transferableMedia.filter((m) => selectedMediaSet.has(m.id)),
    [transferableMedia, selectedMediaSet],
  );

  const selectedImagesCount = useMemo(
    () => selectedMediaItems.filter((m) => m.type === "image").length,
    [selectedMediaItems],
  );
  const selectedVideosCount = useMemo(
    () => selectedMediaItems.filter((m) => m.type === "video").length,
    [selectedMediaItems],
  );
  const totalImagesCount = useMemo(
    () => transferableMedia.filter((m) => m.type === "image").length,
    [transferableMedia],
  );
  const totalVideosCount = useMemo(
    () => transferableMedia.filter((m) => m.type === "video").length,
    [transferableMedia],
  );

  // All sessions in system (live synced with AppProvider)
  const allJoinedSessions = useMemo(() => {
    void dataVersion;
    return getJoinedSessions();
  }, [dataVersion]);

  // Reset state whenever the dialog opens
  useEffect(() => {
    if (!open) return;

    const validMediaIdSet = new Set(transferableMedia.map((m) => m.id));
    const initMedia = (initialSelectedMediaIds ?? []).filter((id) => validMediaIdSet.has(id));
    const validReportIdSet = new Set(reports.map((r) => r.id));
    const initReports = (initialSelectedReportIds ?? []).filter((id) => validReportIdSet.has(id));

    setSelectedMediaIds(initMedia);
    setSelectedReportIds(initReports);
    setSelectedTargetSessionId("");
    setSearchQuery("");
    setGapThreshold("auto");
    setRenumberGenericLabels(true);
    lastClickedIdRef.current = initMedia[initMedia.length - 1] ?? null;

    // Smart initial tab: "today" if there are other sessions today/same day, else "all"
    const todayCandidates = rankTargetSessions({
      allSessions: allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMedia: [],
      mediaCounts: {},
      filterMode: "today",
    });
    setFilterMode(todayCandidates.length > 0 ? "today" : "all");

    let cancelled = false;
    setLoadingCounts(true);
    Promise.all([
      fetchServerMediaCounts(),
      refreshData({ refetch: true }).catch(() => {}),
    ])
      .then(([counts]) => {
        if (!cancelled) setMediaCounts(counts);
      })
      .finally(() => {
        if (!cancelled) setLoadingCounts(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Escape key handler
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isTransferring) {
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isTransferring, onOpenChange]);

  const rankedTargets = useMemo(
    () =>
      rankTargetSessions({
        allSessions: allJoinedSessions,
        sourceSession,
        sourcePatient,
        selectedMedia: selectedMediaItems,
        mediaCounts,
        searchQuery,
        filterMode,
      }),
    [
      allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMediaItems,
      mediaCounts,
      searchQuery,
      filterMode,
    ],
  );

  // Counts for the quick filter tabs
  const filterTabCounts = useMemo(() => {
    const all = rankTargetSessions({
      allSessions: allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMedia: selectedMediaItems,
      mediaCounts,
      searchQuery,
      filterMode: "all",
    });
    const today = rankTargetSessions({
      allSessions: allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMedia: selectedMediaItems,
      mediaCounts,
      searchQuery,
      filterMode: "today",
    });
    const empty = rankTargetSessions({
      allSessions: allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMedia: selectedMediaItems,
      mediaCounts,
      searchQuery,
      filterMode: "empty",
    });
    return { all: all.length, today: today.length, empty: empty.length };
  }, [allJoinedSessions, sourceSession, sourcePatient, selectedMediaItems, mediaCounts, searchQuery]);

  const selectedTarget: RankedTargetSession | null = useMemo(() => {
    if (!selectedTargetSessionId) return null;
    const inCurrent = rankedTargets.find(
      (r) => r.joined.session.id === selectedTargetSessionId,
    );
    if (inCurrent) return inCurrent;
    const all = rankTargetSessions({
      allSessions: allJoinedSessions,
      sourceSession,
      sourcePatient,
      selectedMedia: selectedMediaItems,
      mediaCounts,
      filterMode: "all",
    });
    return all.find((r) => r.joined.session.id === selectedTargetSessionId) ?? null;
  }, [
    selectedTargetSessionId,
    rankedTargets,
    allJoinedSessions,
    sourceSession,
    sourcePatient,
    selectedMediaItems,
    mediaCounts,
  ]);

  const toggleMediaItem = useCallback(
    (itemId: string, shiftKey: boolean) => {
      if (shiftKey && lastClickedIdRef.current) {
        const rangeIds = selectMediaRange(
          transferableMedia,
          lastClickedIdRef.current,
          itemId,
        );
        setSelectedMediaIds((prev) => Array.from(new Set([...prev, ...rangeIds])));
        lastClickedIdRef.current = itemId;
        return;
      }

      setSelectedMediaIds((prev) =>
        prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
      );
      lastClickedIdRef.current = itemId;
    },
    [transferableMedia],
  );

  const handleSelectBatch = useCallback(
    (batchItems: MediaFile[]) => {
      const batchIds = batchItems.map((i) => i.id);
      setSelectedMediaIds((prev) => {
        const prevSet = new Set(prev);
        const allSelected = batchIds.every((id) => prevSet.has(id));
        if (allSelected) {
          return prev.filter((id) => !batchIds.includes(id));
        }
        return Array.from(new Set([...prev, ...batchIds]));
      });
      if (batchIds.length > 0) {
        lastClickedIdRef.current = batchIds[batchIds.length - 1];
      }
    },
    [],
  );

  const handleSelectFromHere = useCallback(
    (startId: string) => {
      const tailIds = selectFromItemOnwards(transferableMedia, startId);
      setSelectedMediaIds(tailIds);
      lastClickedIdRef.current = startId;
    },
    [transferableMedia],
  );

  const toggleReport = useCallback((reportId: string) => {
    setSelectedReportIds((prev) =>
      prev.includes(reportId) ? prev.filter((id) => id !== reportId) : [...prev, reportId],
    );
  }, []);

  const totalSelectedCount = selectedMediaIds.length + selectedReportIds.length;
  const canSubmit = totalSelectedCount > 0 && Boolean(selectedTarget) && !isTransferring;

  const handleConfirmTransfer = async () => {
    if (!selectedTarget || totalSelectedCount === 0 || isTransferring) return;
    setIsTransferring(true);
    try {
      const result = await transferSessionData({
        sourceSessionId: sourceSession.id,
        targetSessionId: selectedTarget.joined.session.id,
        sourcePatient,
        sourceSession,
        targetPatient: selectedTarget.joined.patient,
        targetSession: selectedTarget.joined.session,
        selectedMedia: selectedMediaItems,
        selectedReportIds,
        renumberGenericLabels,
        settings,
        settleUploads,
      });

      if (!result.success && result.movedMediaIds.length === 0 && result.movedReports.length === 0) {
        toast.error(result.error || t.transfer.transferError);
        return;
      }

      if (result.failedMediaIds.length > 0) {
        toast.warning(result.error || t.transfer.transferPartialWarning);
      }

      await onTransferred?.({
        result,
        targetPatient: selectedTarget.joined.patient,
        targetSession: selectedTarget.joined.session,
      });
      onOpenChange(false);
    } catch (err) {
      console.error("Transfer error:", err);
      toast.error(err instanceof Error ? err.message : t.transfer.transferError);
    } finally {
      setIsTransferring(false);
    }
  };

  if (!open) return null;

  const FlowArrow = dir === "rtl" ? ArrowLeft : ArrowRight;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="transfer-dialog-title"
    >
      <div className="relative flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-card-border bg-card shadow-2xl">
        {/* Top Header */}
        <div className="flex items-start justify-between gap-4 border-b border-card-border bg-muted/30 px-5 py-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary shadow-xs">
              <ArrowRightLeft className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="transfer-dialog-title"
                className="text-base sm:text-lg font-bold text-foreground"
              >
                {t.transfer.dialogTitle}
              </h2>
              <p className="mt-0.5 text-xs sm:text-sm text-muted-foreground">
                {t.transfer.dialogDescription}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isTransferring}
            onClick={() => onOpenChange(false)}
            className="rounded-full p-2 text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-40"
            aria-label={t.common.close}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Source -> Target Patient Ribbon */}
        <div className="grid grid-cols-1 gap-2 border-b border-card-border bg-background/60 px-5 py-3 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
          <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/8 px-3 py-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-400">
              <User className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                {t.transfer.fromPatient}
              </p>
              <p className="truncate text-sm font-semibold text-foreground">
                {sourcePatient.fullName}{" "}
                <span className="font-mono text-xs font-normal text-muted-foreground">
                  · {sourcePatient.patientCode}
                </span>
              </p>
              <p className="truncate text-[11px] text-muted-foreground">
                {getProcedureLabel(sourceSession.procedureType)} ·{" "}
                {formatDateTime(sourceSession.scheduledAt)}
              </p>
            </div>
          </div>

          <div className="hidden sm:flex h-8 w-8 items-center justify-center rounded-full border border-card-border bg-muted text-primary">
            <FlowArrow className="h-4 w-4" />
          </div>

          <div
            className={cn(
              "flex items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors",
              selectedTarget
                ? "border-emerald-500/40 bg-emerald-500/10"
                : "border-dashed border-card-border bg-muted/30",
            )}
          >
            <div
              className={cn(
                "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg",
                selectedTarget
                  ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-400"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {selectedTarget ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <User className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p
                className={cn(
                  "text-[10px] font-bold uppercase tracking-wider",
                  selectedTarget
                    ? "text-emerald-700 dark:text-emerald-400"
                    : "text-muted-foreground",
                )}
              >
                {t.transfer.toPatient}
              </p>
              {selectedTarget ? (
                <>
                  <p className="truncate text-sm font-semibold text-foreground">
                    {selectedTarget.joined.patient.fullName}{" "}
                    <span className="font-mono text-xs font-normal text-muted-foreground">
                      · {selectedTarget.joined.patient.patientCode}
                    </span>
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {getProcedureLabel(selectedTarget.joined.session.procedureType)} ·{" "}
                    {formatDateTime(selectedTarget.joined.session.scheduledAt)}
                  </p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t.transfer.stepSelectTarget}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Main 2-Column Workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-card-border lg:grid-cols-[1.25fr_0.95fr] lg:divide-x lg:divide-y-0">
          {/* LEFT COLUMN: Step 1 — Select Media & Reports */}
          <div className="flex min-h-0 flex-col overflow-hidden">
            <div className="space-y-2.5 border-b border-card-border bg-muted/20 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {t.transfer.stepSelectItems}
                  </span>
                  <Badge variant={totalSelectedCount > 0 ? "default" : "secondary"}>
                    {totalSelectedCount} {t.transfer.selectedCount}
                  </Badge>
                </div>

                {/* Time-gap threshold selector */}
                {transferableMedia.length > 1 && (
                  <div className="flex items-center gap-1 rounded-lg border border-card-border bg-card p-0.5 text-[11px]">
                    <span className="px-1.5 text-muted-foreground flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {t.transfer.splitSensitivity}:
                    </span>
                    {GAP_OPTIONS.map((opt) => (
                      <button
                        key={String(opt)}
                        type="button"
                        onClick={() => setGapThreshold(opt)}
                        className={cn(
                          "rounded-md px-1.5 py-0.5 font-medium transition",
                          gapThreshold === opt
                            ? "bg-primary text-primary-foreground shadow-xs"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        {opt === "auto" ? t.transfer.autoThreshold : `${opt}m`}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Smart Capture Batches Banner */}
              {analysis.hasMultipleGroups && (
                <div className="rounded-xl border border-primary/25 bg-primary/8 p-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                    <Sparkles className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t.transfer.smartSplitTitle} ({analysis.groups.length})
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t.transfer.smartSplitHint}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {analysis.groups.map((group) => {
                      const batchAllSelected = group.items.every((i) =>
                        selectedMediaSet.has(i.id),
                      );
                      return (
                        <button
                          key={group.groupNumber}
                          type="button"
                          onClick={() => handleSelectBatch(group.items)}
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                            batchAllSelected
                              ? "border-primary bg-primary text-primary-foreground shadow-xs"
                              : group.likelySeparatePatient
                                ? "border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20"
                                : "border-card-border bg-card text-foreground hover:border-primary/40",
                          )}
                        >
                          {batchAllSelected && <Check className="h-3 w-3 shrink-0" />}
                          <span>
                            {t.transfer.batchLabel} #{group.groupNumber}
                          </span>
                          <span className="opacity-75 font-mono text-[10px]">
                            {formatShortTime(group.startTime)}–{formatShortTime(group.endTime)}
                          </span>
                          <span className="rounded-full bg-black/10 dark:bg-white/15 px-1.5 py-0.2 text-[10px] font-semibold">
                            {group.items.length}
                          </span>
                          {group.likelySeparatePatient && !batchAllSelected && (
                            <span className="text-[10px] font-semibold">
                              · {t.transfer.likelyOtherPatient}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Quick selection buttons */}
              {transferableMedia.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2.5 text-xs"
                      onClick={() =>
                        setSelectedMediaIds(transferableMedia.map((m) => m.id))
                      }
                    >
                      {t.transfer.selectAll} ({transferableMedia.length})
                    </Button>
                    {totalImagesCount > 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs gap-1"
                        onClick={() =>
                          setSelectedMediaIds(
                            transferableMedia
                              .filter((m) => m.type === "image")
                              .map((m) => m.id),
                          )
                        }
                      >
                        <Camera className="h-3 w-3 text-blue-500" />
                        {t.transfer.imagesOnly} ({totalImagesCount})
                      </Button>
                    )}
                    {totalVideosCount > 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs gap-1"
                        onClick={() =>
                          setSelectedMediaIds(
                            transferableMedia
                              .filter((m) => m.type === "video")
                              .map((m) => m.id),
                          )
                        }
                      >
                        <Video className="h-3 w-3 text-purple-500" />
                        {t.transfer.videosOnly} ({totalVideosCount})
                      </Button>
                    )}
                    {selectedMediaIds.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => setSelectedMediaIds([])}
                      >
                        {t.transfer.clearSelection}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Scrollable Media Grid + Optional Reports */}
            <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4">
              {transferableMedia.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-card-border bg-muted/20 py-10 px-4 text-center">
                  <Camera className="h-8 w-8 text-muted-foreground/50 mb-2" />
                  <p className="text-sm font-medium text-muted-foreground">
                    {t.transfer.noTransferableMedia}
                  </p>
                </div>
              ) : (
                <>
                  <p className="text-[11px] text-muted-foreground">
                    {t.transfer.shiftClickHint}
                  </p>
                  {analysis.groups.map((group) => {
                    const batchSelectedCount = group.items.filter((i) =>
                      selectedMediaSet.has(i.id),
                    ).length;
                    const batchAllSelected = batchSelectedCount === group.items.length;

                    return (
                      <div key={group.groupNumber} className="space-y-2.5">
                        {/* Time gap divider between batches */}
                        {group.gapBeforeMs !== null && (
                          <div className="flex items-center gap-2 py-1">
                            <div className="h-px flex-1 bg-amber-500/35" />
                            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                              <Clock className="h-3 w-3" />
                              {formatGapDuration(group.gapBeforeMs)} {t.transfer.gapLabel} ·{" "}
                              {t.transfer.likelyOtherPatient}
                            </span>
                            <div className="h-px flex-1 bg-amber-500/35" />
                          </div>
                        )}

                        {/* Batch header (when multiple batches exist) */}
                        {analysis.hasMultipleGroups && (
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                              <span>
                                {t.transfer.batchLabel} #{group.groupNumber}
                              </span>
                              <span className="font-mono text-[11px] font-normal text-muted-foreground">
                                {formatClockTime(group.startTime)} –{" "}
                                {formatClockTime(group.endTime)}
                              </span>
                            </div>
                            <Button
                              type="button"
                              variant={batchAllSelected ? "secondary" : "outline"}
                              size="sm"
                              className="h-6 px-2 text-[11px]"
                              onClick={() => handleSelectBatch(group.items)}
                            >
                              {batchAllSelected
                                ? t.transfer.clearSelection
                                : `${t.transfer.selectAll} (${group.items.length})`}
                            </Button>
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                          {group.items.map((item) => {
                            const isSelected = selectedMediaSet.has(item.id);
                            return (
                              <div
                                key={item.id}
                                onClick={(e) => toggleMediaItem(item.id, e.shiftKey)}
                                className={cn(
                                  "group relative cursor-pointer overflow-hidden rounded-xl border transition select-none",
                                  isSelected
                                    ? "border-primary ring-2 ring-primary/35 bg-primary/5 shadow-sm"
                                    : "border-card-border bg-card hover:border-primary/40",
                                )}
                              >
                                <div className="relative aspect-video overflow-hidden bg-muted">
                                  {item.type === "image" ? (
                                    <img
                                      src={item.dataUrl}
                                      alt={item.label || item.filename}
                                      className="h-full w-full object-cover"
                                      loading="lazy"
                                    />
                                  ) : (
                                    <div className="relative h-full w-full bg-slate-900">
                                      <video
                                        src={item.dataUrl}
                                        className="h-full w-full object-cover"
                                        muted
                                        preload="metadata"
                                      />
                                      <div className="absolute inset-0 flex items-center justify-center bg-black/25">
                                        <div className="rounded-full bg-background/85 p-1.5 shadow-xs">
                                          <Play className="h-3 w-3 text-primary fill-primary" />
                                        </div>
                                      </div>
                                    </div>
                                  )}

                                  {/* Selection checkmark overlay */}
                                  <div
                                    className={cn(
                                      "absolute top-1.5 start-1.5 flex h-5 w-5 items-center justify-center rounded-md border text-white shadow-xs transition",
                                      isSelected
                                        ? "border-primary bg-primary"
                                        : "border-white/80 bg-black/45 group-hover:bg-black/65",
                                    )}
                                  >
                                    {isSelected && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                                  </div>

                                  {/* Type & Sync pills */}
                                  <div className="absolute top-1.5 end-1.5 flex items-center gap-1">
                                    <span
                                      className={cn(
                                        "inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-semibold text-white shadow-xs",
                                        item.type === "video"
                                          ? "bg-purple-700/90"
                                          : "bg-blue-700/90",
                                      )}
                                    >
                                      {item.type === "video" ? (
                                        <Video className="h-2.5 w-2.5" />
                                      ) : (
                                        <Camera className="h-2.5 w-2.5" />
                                      )}
                                    </span>
                                    {!item.isSynced && (
                                      <span
                                        className="inline-flex items-center rounded px-1 py-0.5 text-[9px] font-medium bg-amber-600/90 text-white shadow-xs"
                                        title="Local only"
                                      >
                                        <HardDrive className="h-2.5 w-2.5" />
                                      </span>
                                    )}
                                  </div>

                                  {/* Timestamp chip */}
                                  <div className="absolute bottom-1 start-1 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9px] text-white">
                                    {formatClockTime(item.capturedAt)}
                                  </div>
                                </div>

                                <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                                  <div className="min-w-0 flex-1">
                                    <p
                                      className="truncate text-xs font-medium text-foreground"
                                      title={item.label || item.filename}
                                    >
                                      {item.label || item.filename}
                                    </p>
                                    {item.size ? (
                                      <p className="text-[10px] text-muted-foreground">
                                        {formatBytes(item.size)}
                                      </p>
                                    ) : null}
                                  </div>
                                  <button
                                    type="button"
                                    title={t.transfer.fromHereTitle}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSelectFromHere(item.id);
                                    }}
                                    className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-card-border bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
                                  >
                                    <ArrowDownToLine className="h-2.5 w-2.5" />
                                    <span className="hidden xl:inline">
                                      {t.transfer.fromHereOnwards}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}

              {/* Optional Reports Section */}
              {reports.length > 0 && (
                <div className="pt-2 border-t border-card-border space-y-2">
                  <div>
                    <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-foreground">
                      <FileText className="h-3.5 w-3.5 text-primary" />
                      {t.transfer.reportsSectionTitle} ({reports.length})
                    </h4>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {t.transfer.reportsSectionHint}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    {reports.map((rep, idx) => {
                      const checked = selectedReportSet.has(rep.id);
                      return (
                        <label
                          key={rep.id}
                          className={cn(
                            "flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-2.5 transition",
                            checked
                              ? "border-primary bg-primary/8"
                              : "border-card-border bg-card hover:border-primary/35",
                          )}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <Checkbox
                              checked={checked}
                              onChange={() => toggleReport(rep.id)}
                            />
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold text-foreground">
                                Report #{idx + 1} · {rep.doctorName}
                              </p>
                              <p className="truncate text-[11px] text-muted-foreground">
                                {rep.diagnosis?.length
                                  ? rep.diagnosis.join(", ")
                                  : formatDateTime(rep.updatedAt)}
                              </p>
                            </div>
                          </div>
                          <StatusBadge
                            status={rep.status === "final" ? "completed" : "in-progress"}
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* RIGHT COLUMN: Step 2 — Choose Target Patient Session */}
          <div className="flex min-h-0 flex-col overflow-hidden bg-muted/10">
            <div className="space-y-2.5 border-b border-card-border bg-muted/20 px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">
                  {t.transfer.stepSelectTarget}
                </span>
                {loadingCounts && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                  </span>
                )}
              </div>

              {/* Search box */}
              <div className="relative">
                <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={searchInputRef}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t.transfer.searchTargetPlaceholder}
                  className="h-9 ps-9 pe-8 text-sm"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="absolute end-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {/* Filter tabs */}
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: "today", label: t.transfer.filterToday, count: filterTabCounts.today },
                    { id: "empty", label: t.transfer.filterEmpty, count: filterTabCounts.empty },
                    { id: "all", label: t.transfer.filterAll, count: filterTabCounts.all },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setFilterMode(tab.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                      filterMode === tab.id
                        ? "border-primary bg-primary text-primary-foreground shadow-xs"
                        : "border-card-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                    )}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0.2 text-[10px]",
                        filterMode === tab.id
                          ? "bg-white/20 text-primary-foreground"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {tab.count}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Candidate Target Sessions List */}
            <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-2">
              {rankedTargets.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-card-border bg-card/60 py-10 px-4 text-center">
                  <User className="h-7 w-7 text-muted-foreground/50 mb-2" />
                  <p className="text-sm font-medium text-foreground">
                    {t.transfer.noTargetsFound}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t.transfer.noTargetsFoundDesc}
                  </p>
                  {filterMode !== "all" && filterTabCounts.all > 0 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-3"
                      onClick={() => setFilterMode("all")}
                    >
                      {t.transfer.searchInAllPatients} ({filterTabCounts.all})
                    </Button>
                  )}
                </div>
              ) : (
                rankedTargets.map((candidate) => {
                  const { joined, isSuggested, isEmpty, isSamePatient, isNextInQueue, mediaCounts: mc } =
                    candidate;
                  const isChosen = selectedTargetSessionId === joined.session.id;

                  return (
                    <button
                      key={joined.session.id}
                      type="button"
                      onClick={() => setSelectedTargetSessionId(joined.session.id)}
                      className={cn(
                        "w-full rounded-xl border p-3 text-start transition cursor-pointer",
                        isChosen
                          ? "border-emerald-500 bg-emerald-500/10 ring-2 ring-emerald-500/30 shadow-xs"
                          : isSuggested
                            ? "border-primary/35 bg-card hover:border-primary/60 hover:bg-primary/5"
                            : "border-card-border bg-card hover:border-primary/40 hover:bg-muted/30",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {joined.patient.fullName}
                            </span>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                              {joined.patient.patientCode}
                            </span>
                          </div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {getProcedureLabel(joined.session.procedureType)} ·{" "}
                            {joined.session.doctorName}
                          </p>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {formatDateTime(joined.session.scheduledAt)}
                          </p>
                        </div>

                        <div className="flex flex-col items-end gap-1.5 shrink-0">
                          <StatusBadge status={joined.session.status} />
                          {isChosen && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                              <Check className="h-3 w-3" /> {t.common.confirm}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Smart signal badges */}
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {isSuggested && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/12 px-2 py-0.5 text-[10px] font-semibold text-primary">
                            <Sparkles className="h-2.5 w-2.5" />
                            {t.transfer.suggestedBadge}
                          </span>
                        )}
                        {isEmpty ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                            {t.transfer.emptyBadge}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-card-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {mc.images > 0 && `${mc.images} ${t.transfer.imagesUnit}`}
                            {mc.images > 0 && mc.videos > 0 ? " · " : ""}
                            {mc.videos > 0 && `${mc.videos} ${t.transfer.videosUnit}`}
                          </span>
                        )}
                        {isNextInQueue && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-400">
                            {t.transfer.nextInQueueBadge}
                          </span>
                        )}
                        {isSamePatient && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                            {t.transfer.samePatientBadge}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Bottom Options & Confirmation Footer */}
        <div className="border-t border-card-border bg-muted/25 px-5 py-3.5 space-y-3">
          {/* Warning when target session already has media */}
          {selectedTarget && !selectedTarget.isEmpty && totalSelectedCount > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t.transfer.targetHasMediaWarning}</span>
            </div>
          )}

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            {/* Renumber option */}
            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={renumberGenericLabels}
                onChange={(e) => setRenumberGenericLabels(e.target.checked)}
                className="mt-0.5"
              />
              <span className="leading-tight">
                <span className="block text-xs font-medium text-foreground">
                  {t.transfer.renumberOption}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {t.transfer.renumberHint}
                </span>
              </span>
            </label>

            {/* Summary & CTA buttons */}
            <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
              {totalSelectedCount > 0 && (
                <div className="hidden md:flex items-center gap-1.5 rounded-lg border border-card-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground">
                  {selectedImagesCount > 0 && (
                    <span className="font-semibold text-foreground">
                      {selectedImagesCount} {t.transfer.imagesUnit}
                    </span>
                  )}
                  {selectedImagesCount > 0 && selectedVideosCount > 0 && <span>·</span>}
                  {selectedVideosCount > 0 && (
                    <span className="font-semibold text-foreground">
                      {selectedVideosCount} {t.transfer.videosUnit}
                    </span>
                  )}
                  {(selectedImagesCount > 0 || selectedVideosCount > 0) &&
                    selectedReportIds.length > 0 && <span>·</span>}
                  {selectedReportIds.length > 0 && (
                    <span className="font-semibold text-foreground">
                      {selectedReportIds.length} {t.transfer.reportsUnit}
                    </span>
                  )}
                </div>
              )}

              <Button
                type="button"
                variant="outline"
                disabled={isTransferring}
                onClick={() => onOpenChange(false)}
              >
                {t.common.cancel}
              </Button>
              <Button
                type="button"
                disabled={!canSubmit}
                onClick={handleConfirmTransfer}
                className="gap-2 min-w-[160px]"
              >
                {isTransferring ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t.transfer.transferring}
                  </>
                ) : (
                  <>
                    <ArrowRightLeft className="h-4 w-4" />
                    {t.transfer.confirmTransfer}
                    {totalSelectedCount > 0 ? ` (${totalSelectedCount})` : ""}
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

