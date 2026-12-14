"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownAZ,
  ArrowRightLeft,
  ArrowUpAZ,
  Camera,
  Check,
  CheckCircle2,
  CheckSquare,
  Cloud,
  CloudDownload,
  CloudUpload,
  Columns2,
  Crop,
  Download,
  ExternalLink,
  Eye,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  MonitorUp,
  Play,
  Plus,
  Printer,
  Rows2,
  RefreshCcw,
  Square,
  Trash2,
  Undo2,
  Upload,
  User,
  Video,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useVideoCapture } from "@/hooks/use-video-capture";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectItem } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { CropSettingsDialog } from "@/components/patients/crop-settings-dialog";
import { MediaLabelEditor } from "@/components/patients/media-label-editor";
import { TransferMediaDialog } from "@/components/patients/transfer-media-dialog";
import {
  executeUndoTransfer,
  type UndoTransferPayload,
} from "@/lib/media-transfer";
import type { MediaFile, Patient, ProcedureSession, Report } from "@/lib/types";
import { cn, formatDateTime } from "@/lib/utils";
import { convertWebmToMp4 } from "@/lib/convert-video";
import { saveCropConfig, computeCropRect, type CropConfig } from "@/lib/crop-config";
import { useAppState } from "@/components/app-provider";
import { apiFetch } from "@/lib/api-client";
import { useLocale } from "@/hooks/use-locale";
import {
  useUploadToServer,
  formatBytes,
  formatSpeed,
} from "@/hooks/use-upload-to-server";

const AUTO_SAVE_STORAGE_KEY = "app_auto_save_server";

export function MediaCapturePanel({
  sessionId,
  patientName,
  patientCode,
  procedureType,
  scheduledAt,
  sourcePatient,
  sourceSession,
  sessionReports = [],
  onMediaChanged,
  onMediaListChange,
  onSessionDataChanged,
  onOpenPrint,
  onOpenTargetSession,
  externalTransferTrigger,
}: {
  sessionId: string;
  patientName?: string;
  patientCode?: string;
  procedureType?: string;
  scheduledAt?: string;
  sourcePatient?: Patient;
  sourceSession?: ProcedureSession;
  sessionReports?: Report[];
  onMediaChanged?: () => void;
  onMediaListChange?: (items: MediaFile[]) => void;
  onSessionDataChanged?: () => void | Promise<void>;
  onOpenPrint?: () => void;
  onOpenTargetSession?: (targetSessionId: string) => void;
  externalTransferTrigger?: number;
}) {
  const { t, dir } = useLocale();
  const { currentUser, settings } = useAppState();
  const [layout, setLayout] = useState<"split" | "stacked">("split");
  const [splitPercent, setSplitPercent] = useState(55);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const [autoSaveToServer, setAutoSaveToServer] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    const saved = window.localStorage.getItem(AUTO_SAVE_STORAGE_KEY);
    return saved === null ? true : saved === "true";
  });

  const {
    devices,
    selectedDevice,
    setSelectedDevice,
    stream,
    videoRef,
    isRecording,
    capturedMedia,
    isBusy,
    serverHasData,
    autoUploadingIds,
    loadDevices,
    startStream,
    stopStream,
    captureScreenshot,
    startRecording,
    stopRecording,
    uploadFiles,
    updateMedia,
    deleteMedia,
    markItemSynced,
    settleUploadsForTransfer,
    removeTransferredMediaLocally,
    refreshMedia,
    pullFromServer,
    clearLocalMedia,
    cropConfig,
    setCropConfig,
    setMediaContext,
  } = useVideoCapture(sessionId, { autoSaveToServer });

  // Re-attach live stream to videoRef when toggling split/stacked layout
  useEffect(() => {
    if (videoRef.current && stream) {
      if (videoRef.current.srcObject !== stream) {
        videoRef.current.srcObject = stream;
        void videoRef.current.play().catch(() => undefined);
      }
    }
  }, [layout, stream, videoRef]);

  // Set media context so local folder uses the same organized structure as the backend
  useEffect(() => {
    setMediaContext({ patientName, patientCode, procedureType, scheduledAt });
  }, [patientName, patientCode, procedureType, scheduledAt, setMediaContext]);

  const { progress, uploadingIds, uploadMedia, uploadSingleMedia } = useUploadToServer();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [previewMedia, setPreviewMedia] = useState<MediaFile | null>(null);
  const [reportPreview, setReportPreview] = useState<MediaFile | null>(null);
  const [reportPreviewHtml, setReportPreviewHtml] = useState<string>("");
  const [deleteTarget, setDeleteTarget] = useState<MediaFile | null>(null);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftAnnotations, setDraftAnnotations] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [sortBy, setSortBy] = useState<"type" | "date" | "name">("type");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [videoFit, setVideoFit] = useState<"contain" | "cover" | "fill">(
    "contain",
  );
  const [cropDialogOpen, setCropDialogOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedForTransferIds, setSelectedForTransferIds] = useState<string[]>([]);
  const [transferDialogOpen, setTransferDialogOpen] = useState(false);
  const [transferPreselectedIds, setTransferPreselectedIds] = useState<string[]>([]);
  const [isUndoingTransfer, setIsUndoingTransfer] = useState(false);
  const [lastTransferBanner, setLastTransferBanner] = useState<{
    targetPatientName: string;
    targetPatientCode: string;
    targetSessionId: string;
    movedImageCount: number;
    movedVideoCount: number;
    movedReportCount: number;
    undoPayload: UndoTransferPayload | null;
  } | null>(null);

  const transferableMedia = useMemo(
    () => capturedMedia.filter((m) => m.type === "image" || m.type === "video"),
    [capturedMedia],
  );
  const selectedTransferSet = useMemo(
    () => new Set(selectedForTransferIds),
    [selectedForTransferIds],
  );
  const canTransferHere = Boolean(sourcePatient && sourceSession);

  // Keep selection pruned if items are deleted or moved
  useEffect(() => {
    const validIds = new Set(transferableMedia.map((m) => m.id));
    setSelectedForTransferIds((prev) => {
      const filtered = prev.filter((id) => validIds.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [transferableMedia]);

  const toggleSelectForTransfer = useCallback((mediaId: string) => {
    setSelectedForTransferIds((prev) =>
      prev.includes(mediaId) ? prev.filter((id) => id !== mediaId) : [...prev, mediaId],
    );
  }, []);

  const openTransferDialog = useCallback(
    (preselected?: string[]) => {
      if (!canTransferHere) return;
      if (isRecording) {
        toast.warning(t.transfer.stopRecordingFirst);
        return;
      }
      if (progress.isUploading) {
        toast.warning(t.transfer.waitForUploadFirst);
        return;
      }
      setTransferPreselectedIds(preselected ?? selectedForTransferIds);
      setTransferDialogOpen(true);
    },
    [
      canTransferHere,
      isRecording,
      progress.isUploading,
      selectedForTransferIds,
      t.transfer.stopRecordingFirst,
      t.transfer.waitForUploadFirst,
    ],
  );

  const openTransferDialogRef = useRef(openTransferDialog);
  openTransferDialogRef.current = openTransferDialog;
  const lastExternalTriggerRef = useRef<number | undefined>(externalTransferTrigger);
  useEffect(() => {
    if (
      externalTransferTrigger !== undefined &&
      externalTransferTrigger > 0 &&
      externalTransferTrigger !== lastExternalTriggerRef.current
    ) {
      lastExternalTriggerRef.current = externalTransferTrigger;
      openTransferDialogRef.current();
    }
  }, [externalTransferTrigger]);

  const handleUndoTransfer = useCallback(async () => {
    if (!lastTransferBanner?.undoPayload || isUndoingTransfer) return;
    setIsUndoingTransfer(true);
    try {
      const undoRes = await executeUndoTransfer(lastTransferBanner.undoPayload, settings);
      if (undoRes.movedMediaIds.length > 0 || undoRes.movedReports.length > 0) {
        await refreshMedia();
        await onSessionDataChanged?.();
        setLastTransferBanner(null);
        toast.success(t.transfer.undoSuccess);
      } else {
        toast.error(undoRes.error || t.transfer.undoFailed);
      }
    } catch (err) {
      console.error("Undo transfer error:", err);
      toast.error(t.transfer.undoFailed);
    } finally {
      setIsUndoingTransfer(false);
    }
  }, [
    lastTransferBanner,
    isUndoingTransfer,
    settings,
    refreshMedia,
    onSessionDataChanged,
    t.transfer.undoSuccess,
    t.transfer.undoFailed,
  ]);

  const allUploadingIds = useMemo(
    () => new Set([...uploadingIds, ...autoUploadingIds]),
    [uploadingIds, autoUploadingIds],
  );
  const unsyncedCount = useMemo(
    () => capturedMedia.filter((m) => !m.isSynced).length,
    [capturedMedia],
  );

  // Load report preview HTML cleanly whether stored as data: URL or streaming /api/media/blob URL
  useEffect(() => {
    let cancelled = false;
    if (!reportPreview) {
      setReportPreviewHtml("");
      return;
    }
    if (reportPreview.dataUrl.startsWith("data:text/html;charset=utf-8,")) {
      setReportPreviewHtml(
        decodeURIComponent(
          reportPreview.dataUrl.replace(/^data:text\/html;charset=utf-8,/, ""),
        ),
      );
    } else if (reportPreview.dataUrl.startsWith("/") || reportPreview.dataUrl.startsWith("http")) {
      apiFetch(reportPreview.dataUrl)
        .then((res) => (res.ok ? res.text() : ""))
        .then((html) => {
          if (!cancelled) setReportPreviewHtml(html);
        })
        .catch(() => {
          if (!cancelled) setReportPreviewHtml("");
        });
    } else {
      setReportPreviewHtml(reportPreview.dataUrl);
    }
    return () => {
      cancelled = true;
    };
  }, [reportPreview]);

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;
      await uploadFiles(files, autoSaveToServer);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      onMediaChanged?.();
    },
    [uploadFiles, autoSaveToServer, onMediaChanged],
  );

  const handleDropFiles = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      const files = e.dataTransfer.files;
      if (!files || files.length === 0) return;
      await uploadFiles(files, autoSaveToServer);
      onMediaChanged?.();
    },
    [uploadFiles, autoSaveToServer, onMediaChanged],
  );

  const handleUploadAll = useCallback(async () => {
    const res = await uploadMedia(
      capturedMedia,
      { patientName, patientCode, procedureType, scheduledAt },
      (syncedItem) => {
        markItemSynced(syncedItem.id, syncedItem);
      }
    );
    if (res.success) {
      onMediaChanged?.();
    }
  }, [capturedMedia, uploadMedia, patientName, patientCode, procedureType, scheduledAt, markItemSynced, onMediaChanged]);

  const handleUploadSingle = useCallback(
    async (item: MediaFile) => {
      await uploadSingleMedia(
        item,
        { patientName, patientCode, procedureType, scheduledAt },
        (syncedItem) => {
          markItemSynced(syncedItem.id, syncedItem);
          if (previewMedia?.id === syncedItem.id) {
            setPreviewMedia(syncedItem);
          }
          onMediaChanged?.();
        }
      );
    },
    [uploadSingleMedia, patientName, patientCode, procedureType, scheduledAt, markItemSynced, previewMedia, onMediaChanged],
  );

  const handleSaveCrop = useCallback(
    (config: CropConfig) => {
      setCropConfig(config);
      saveCropConfig(sessionId, config, currentUser?.id);
      toast.success(
        config.enabled
          ? "Crop settings saved for your account and applied automatically to all captures."
          : "Crop disabled for your account.",
      );
    },
    [sessionId, setCropConfig, currentUser?.id],
  );

  const sortedMedia = useMemo(() => {
    const sorted = [...capturedMedia];
    sorted.sort((a, b) => {
      let cmp = 0;
      if (sortBy === "type") {
        // images first, then videos
        cmp = a.type.localeCompare(b.type);
        if (cmp === 0) {
          cmp =
            new Date(a.capturedAt).getTime() - new Date(b.capturedAt).getTime();
        }
      } else if (sortBy === "date") {
        cmp =
          new Date(a.capturedAt).getTime() - new Date(b.capturedAt).getTime();
      } else {
        cmp = (a.label || a.filename).localeCompare(b.label || b.filename);
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return sorted;
  }, [capturedMedia, sortBy, sortDir]);

  useEffect(() => {
    loadDevices();
  }, [loadDevices]);

  const onMediaChangedRef = useRef(onMediaChanged);
  const onMediaListChangeRef = useRef(onMediaListChange);
  useEffect(() => {
    onMediaChangedRef.current = onMediaChanged;
    onMediaListChangeRef.current = onMediaListChange;
  });

  const prevMediaRef = useRef(capturedMedia);
  useEffect(() => {
    if (prevMediaRef.current !== capturedMedia) {
      prevMediaRef.current = capturedMedia;
      onMediaListChangeRef.current?.(capturedMedia);
      onMediaChangedRef.current?.();
    }
  }, [capturedMedia]);

  const splitScrollContainerRef = useRef<HTMLDivElement>(null);
  const splitMediaEndRef = useRef<HTMLDivElement>(null);
  const stackedMediaEndRef = useRef<HTMLDivElement>(null);

  const scrollToMediaEnd = useCallback(() => {
    setTimeout(() => {
      if (layout === "split") {
        if (splitScrollContainerRef.current) {
          splitScrollContainerRef.current.scrollTo({
            top: splitScrollContainerRef.current.scrollHeight,
            behavior: "smooth",
          });
        }
        splitMediaEndRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "end",
        });
      } else {
        stackedMediaEndRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "end",
        });
      }
    }, 100);
  }, [layout]);

  const handleCaptureScreenshot = useCallback(async () => {
    const res = await captureScreenshot();
    if (res) {
      scrollToMediaEnd();
    }
    return res;
  }, [captureScreenshot, scrollToMediaEnd]);

  // Whenever a new image is captured (or added), smoothly scroll the captured media list to the end
  const prevImageCountRef = useRef<number | null>(null);
  useEffect(() => {
    const currentImageCount = capturedMedia.filter((m) => m.type === "image").length;
    if (
      prevImageCountRef.current !== null &&
      currentImageCount > prevImageCountRef.current
    ) {
      scrollToMediaEnd();
    }
    prevImageCountRef.current = currentImageCount;
  }, [capturedMedia, scrollToMediaEnd]);

  useEffect(() => {
    if (previewMedia) {
      setDraftLabel(previewMedia.label ?? "");
      setDraftAnnotations(previewMedia.annotations ?? "");
    }
  }, [previewMedia]);

  // Drag resize handler for split view
  const handleDividerMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      isDragging.current = true;

      const onMouseMove = (ev: MouseEvent) => {
        if (!isDragging.current || !splitContainerRef.current) return;
        const rect = splitContainerRef.current.getBoundingClientRect();
        const x =
          dir === "rtl" ? rect.right - ev.clientX : ev.clientX - rect.left;
        const percent = Math.min(80, Math.max(20, (x / rect.width) * 100));
        setSplitPercent(percent);
      };

      const onMouseUp = () => {
        isDragging.current = false;
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
      };

      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [dir],
  );

  const [isConverting, setIsConverting] = useState(false);
  const [downloadTarget, setDownloadTarget] = useState<MediaFile | null>(null);

  const handleDownload = async (item: MediaFile, format: "mp4" | "webm") => {
    setDownloadTarget(null);
    if (format === "mp4" && item.filename.endsWith(".webm")) {
      try {
        setIsConverting(true);
        toast.info("Converting to MP4... This may take a moment.");
        const mp4Blob = await convertWebmToMp4(item.dataUrl);
        const url = URL.createObjectURL(mp4Blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = item.filename.replace(/\.webm$/, ".mp4");
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        toast.success("MP4 download started.");
      } catch (error) {
        console.error("Conversion failed:", error);
        toast.error("Failed to convert video. Downloading original WebM.");
        const link = document.createElement("a");
        link.href = item.dataUrl;
        link.download = item.filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setIsConverting(false);
      }
    } else {
      const link = document.createElement("a");
      link.href = item.dataUrl;
      link.download = item.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  const handleDownloadClick = (item: MediaFile) => {
    if (item.type === "video" && item.filename.endsWith(".webm")) {
      setDownloadTarget(item);
    } else {
      // Images or non-webm files download directly
      const link = document.createElement("a");
      link.href = item.dataUrl;
      link.download = item.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  // Keyboard shortcuts: A = screenshot, B = start recording, C = stop recording
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore modified key combos (Ctrl+A, Ctrl+C, Cmd+C, etc.) or open dialogs
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (previewMedia || reportPreview || cropDialogOpen || deleteTarget || transferDialogOpen) return;

      const target = e.target as HTMLElement;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }

      switch (e.key.toLowerCase()) {
        case "a":
          e.preventDefault();
          void handleCaptureScreenshot();
          break;
        case "b":
          e.preventDefault();
          startRecording();
          break;
        case "c":
          e.preventDefault();
          stopRecording();
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    handleCaptureScreenshot,
    startRecording,
    stopRecording,
    previewMedia,
    reportPreview,
    cropDialogOpen,
    deleteTarget,
    transferDialogOpen,
  ]);

  return (
    <div
      className="relative space-y-4"
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragEnter={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setIsDragOver(false);
      }}
      onDrop={handleDropFiles}
    >
      {/* Hidden file input for importing image or video */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,video/*"
        className="hidden"
        onChange={handleFileInputChange}
      />

      {/* Drag & Drop Visual Overlay */}
      {isDragOver && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-background/90 p-6 backdrop-blur-md animate-in fade-in-50 duration-200 shadow-2xl">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-primary/15 text-primary shadow-inner animate-bounce">
            <Upload className="h-8 w-8" />
          </div>
          <h3 className="text-xl font-bold text-foreground">Drop Images or Videos Here</h3>
          <p className="mt-1.5 max-w-md text-center text-sm text-muted-foreground">
            Files will be imported immediately into this session and {autoSaveToServer ? "saved to the main server" : "stored locally"}.
          </p>
          <div className="mt-4 flex items-center gap-2.5 text-xs font-medium text-muted-foreground">
            <span className="flex items-center gap-1 rounded-full bg-muted/80 px-3 py-1 shadow-sm">
              <ImageIcon className="h-3.5 w-3.5 text-blue-500" /> JPG, PNG, WEBP, GIF
            </span>
            <span className="flex items-center gap-1 rounded-full bg-muted/80 px-3 py-1 shadow-sm">
              <Video className="h-3.5 w-3.5 text-purple-500" /> MP4, WEBM, MOV, MKV
            </span>
          </div>
        </div>
      )}

      {/* Top Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-card-border/80 bg-card/60 p-2 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          {/* Layout buttons */}
          <div className="flex items-center rounded-lg border border-card-border bg-muted/40 p-0.5">
            <Button
              variant={layout === "stacked" ? "default" : "ghost"}
              size="sm"
              className="h-8 px-2.5"
              onClick={() => setLayout("stacked")}
              title="Stacked view"
            >
              <Rows2 className="h-4 w-4" />
            </Button>
            <Button
              variant={layout === "split" ? "default" : "ghost"}
              size="sm"
              className="h-8 px-2.5"
              onClick={() => setLayout("split")}
              title="Split view"
            >
              <Columns2 className="h-4 w-4" />
            </Button>
          </div>

          {/* Auto-save to Server toggle */}
          <Button
            variant={autoSaveToServer ? "secondary" : "outline"}
            size="sm"
            onClick={() => {
              const next = !autoSaveToServer;
              setAutoSaveToServer(next);
              try {
                window.localStorage.setItem(AUTO_SAVE_STORAGE_KEY, String(next));
              } catch {}
              toast.info(next ? "Auto-save to server enabled" : "Auto-save to server disabled");
            }}
            className={cn(
              "h-8 gap-1.5 text-xs transition-colors",
              autoSaveToServer && "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/15"
            )}
            title="When active, newly captured screenshots, recorded videos, and uploaded files are automatically saved to the main server."
          >
            <Cloud className={cn("h-3.5 w-3.5", autoSaveToServer ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")} />
            <span>Auto-Save to Server: <strong>{autoSaveToServer ? "ON" : "OFF"}</strong></span>
          </Button>

          {autoUploadingIds.length > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
              <Loader2 className="h-3 w-3 animate-spin" />
              Syncing {autoUploadingIds.length} to server...
            </span>
          )}

          {/* Active patient reminder pill to help prevent wrong-patient captures */}
          {patientName && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-card-border bg-muted/60 px-2.5 py-1 text-xs font-medium text-foreground">
              <User className="h-3 w-3 text-primary shrink-0" />
              <span className="text-muted-foreground hidden sm:inline">
                {t.transfer.capturingFor}:
              </span>
              <span className="font-semibold truncate max-w-[180px]">{patientName}</span>
              {patientCode ? (
                <span className="font-mono text-[10px] text-muted-foreground">
                  ({patientCode})
                </span>
              ) : null}
            </span>
          )}
        </div>

        {/* Add Media, Transfer & Sync Action Buttons */}
        <div className="flex flex-wrap items-center gap-2">
          {canTransferHere && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs font-medium border-primary/35 text-primary hover:bg-primary/10"
              onClick={() => openTransferDialog()}
              disabled={
                isBusy ||
                isRecording ||
                progress.isUploading ||
                (transferableMedia.length === 0 && sessionReports.length === 0)
              }
              title={
                isRecording
                  ? t.transfer.stopRecordingFirst
                  : t.transfer.dialogDescription
              }
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              <span>{t.transfer.buttonLabel}</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs font-medium"
            onClick={() => pullFromServer()}
            disabled={isBusy}
            title="Fetch latest images, videos, and reports from the main server"
          >
            <CloudDownload className="h-3.5 w-3.5 text-primary" />
            <span>Fetch from Server</span>
          </Button>
          <Button
            variant="default"
            size="sm"
            className="h-8 gap-1.5 shadow-sm font-medium"
            onClick={() => fileInputRef.current?.click()}
            disabled={isBusy}
          >
            <Plus className="h-4 w-4" />
            <span>Add Media (Image/Video)</span>
          </Button>
        </div>
      </div>

      {/* Post-transfer confirmation & instant Undo banner */}
      {lastTransferBanner && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2.5 text-sm shadow-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div className="min-w-0 text-xs sm:text-sm">
              <span className="font-semibold text-emerald-800 dark:text-emerald-300">
                {t.transfer.transferSuccessTitle}:
              </span>{" "}
              <span className="text-foreground">
                {[
                  lastTransferBanner.movedImageCount > 0
                    ? `${lastTransferBanner.movedImageCount} ${t.transfer.imagesUnit}`
                    : "",
                  lastTransferBanner.movedVideoCount > 0
                    ? `${lastTransferBanner.movedVideoCount} ${t.transfer.videosUnit}`
                    : "",
                  lastTransferBanner.movedReportCount > 0
                    ? `${lastTransferBanner.movedReportCount} ${t.transfer.reportsUnit}`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}{" "}
                → <strong>{lastTransferBanner.targetPatientName}</strong>{" "}
                <span className="font-mono text-xs text-muted-foreground">
                  ({lastTransferBanner.targetPatientCode})
                </span>
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onOpenTargetSession && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 text-xs bg-card"
                onClick={() => onOpenTargetSession(lastTransferBanner.targetSessionId)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t.transfer.openTargetPatient}
              </Button>
            )}
            {lastTransferBanner.undoPayload && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isUndoingTransfer}
                className="h-7 gap-1.5 text-xs border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/15"
                onClick={handleUndoTransfer}
              >
                {isUndoingTransfer ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Undo2 className="h-3.5 w-3.5" />
                )}
                {isUndoingTransfer ? t.transfer.undoing : t.transfer.undoTransfer}
              </Button>
            )}
            <button
              type="button"
              onClick={() => setLastTransferBanner(null)}
              className="rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t.common.close}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {layout === "split" ? (
        /* ===== SPLIT VIEW ===== */
        <div
          ref={splitContainerRef}
          className="flex h-[calc(100vh-200px)] min-h-[500px] gap-0 overflow-hidden rounded-2xl border border-card-border"
        >
          {/* Left panel: Live video + controls */}
          <div
            className="flex flex-col overflow-y-auto"
            style={{ width: `${splitPercent}%` }}
          >
            <div className="flex-1 space-y-4 p-4">
              <div className="grid gap-4 lg:grid-cols-[1fr_auto] lg:items-end">
                <div className="space-y-2">
                  <Label>{t.media.selectSource}</Label>
                  <Select
                    value={selectedDevice}
                    onValueChange={setSelectedDevice}
                  >
                    {devices.length === 0 ? (
                      <SelectItem value="">{t.media.noDevices}</SelectItem>
                    ) : null}
                    {devices.map((device) => (
                      <SelectItem key={device.deviceId} value={device.deviceId}>
                        {device.label ||
                          `Camera ${device.deviceId.slice(0, 5)}`}
                      </SelectItem>
                    ))}
                  </Select>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => loadDevices()}
                  >
                    <RefreshCcw className="h-4 w-4" />
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => startStream(selectedDevice)}
                    disabled={!selectedDevice}
                  >
                    <Play className="h-4 w-4" /> {t.media.start}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => stopStream()}
                  >
                    <Square className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              <div className="overflow-hidden rounded-2xl border border-card-border bg-slate-950 dark:bg-black/40">
                <div className="relative aspect-video w-full">
                  <video
                    ref={videoRef}
                    className={cn(
                      "h-full w-full",
                      videoFit === "contain"
                        ? "object-contain"
                        : videoFit === "cover"
                          ? "object-cover"
                          : "object-fill",
                    )}
                    autoPlay
                    muted
                    playsInline
                  />
                  {cropConfig.enabled && (
                    <LiveCropGuideOverlay cropConfig={cropConfig} videoEl={videoRef.current} />
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  onClick={() => handleCaptureScreenshot()}
                  disabled={isBusy}
                >
                  <Camera className="h-4 w-4" /> {t.media.screenshot}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => startRecording()}
                  disabled={isRecording || isBusy}
                >
                  <Video className="h-4 w-4" /> {t.media.recordVideo}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => stopRecording()}
                  disabled={!isRecording}
                >
                  <Square className="h-4 w-4" /> {t.media.stopRec}
                </Button>
                <Button
                  variant={cropConfig.enabled ? "default" : "outline"}
                  size="sm"
                  onClick={() => setCropDialogOpen(true)}
                  className={cn(
                    "ms-auto",
                    cropConfig.enabled && "bg-primary/90",
                  )}
                  title={t.media.cropEditButton}
                >
                  <Crop className="h-4 w-4" /> {t.media.cropEditButton}
                  {cropConfig.enabled && (
                    <span className="ms-1 rounded-full bg-white/25 px-1.5 py-0.5 text-[10px] font-semibold capitalize">
                      {cropConfig.shape}
                    </span>
                  )}
                </Button>
              </div>
              {isRecording && (
                <p className="animate-pulse text-sm text-rose-500">
                  {t.media.recording}
                </p>
              )}
            </div>
          </div>

          {/* Draggable divider */}
          <div
            className="flex w-2 cursor-col-resize items-center justify-center bg-muted hover:bg-primary/20 transition-colors"
            onMouseDown={handleDividerMouseDown}
          >
            <div className="h-8 w-0.5 rounded-full bg-muted-foreground/40" />
          </div>

          {/* Right panel: Captured media */}
          <div
            ref={splitScrollContainerRef}
            className="flex flex-col overflow-y-auto scroll-smooth"
            style={{ width: `${100 - splitPercent}%` }}
          >
            <div className="flex-1 space-y-3 p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-foreground">
                    {t.media.capturedMedia}
                  </h3>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground font-medium">
                    {capturedMedia.length}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {canTransferHere && transferableMedia.length > 0 && (
                    <Button
                      variant={selectMode ? "default" : "outline"}
                      size="sm"
                      onClick={() => {
                        setSelectMode((prev) => {
                          if (prev) setSelectedForTransferIds([]);
                          return !prev;
                        });
                      }}
                      className="gap-1 text-xs h-8"
                    >
                      <CheckSquare className="h-3.5 w-3.5" />
                      <span>{selectMode ? t.transfer.exitSelectMode : t.transfer.selectMode}</span>
                    </Button>
                  )}
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isBusy}
                    className="gap-1 shadow-xs text-xs h-8"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add</span>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleUploadAll}
                    disabled={progress.isUploading || unsyncedCount === 0}
                    className="gap-1 text-xs h-8"
                    title={unsyncedCount === 0 ? "All items are synced with server" : `Upload ${unsyncedCount} unsynced item(s)`}
                  >
                    {progress.isUploading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                    ) : (
                      <CloudUpload className="h-3.5 w-3.5 text-primary" />
                    )}
                    <span>
                      {progress.isUploading
                        ? t.media.uploading
                        : unsyncedCount > 0
                          ? `${t.media.uploadToServer} (${unsyncedCount})`
                          : "Synced"}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => clearLocalMedia()}
                    disabled={isBusy || capturedMedia.length === 0}
                    title="Clear local cache and re-fetch from server"
                    className="h-8 px-2"
                  >
                    <Trash2 className="h-4 w-4 text-rose-500" />
                  </Button>
                </div>
              </div>

              {canTransferHere && (selectMode || selectedForTransferIds.length > 0) && transferableMedia.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/8 px-3 py-2 text-xs">
                  <span className="font-semibold text-primary">
                    {selectedForTransferIds.length} / {transferableMedia.length} {t.transfer.selectedCount}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs bg-card"
                      onClick={() =>
                        setSelectedForTransferIds(transferableMedia.map((m) => m.id))
                      }
                    >
                      {t.transfer.selectAll}
                    </Button>
                    {selectedForTransferIds.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setSelectedForTransferIds([])}
                      >
                        {t.transfer.clearSelection}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 gap-1 px-2.5 text-xs"
                      disabled={selectedForTransferIds.length === 0 || isRecording || progress.isUploading}
                      onClick={() => openTransferDialog(selectedForTransferIds)}
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                      <span>
                        {t.transfer.transferSelected} ({selectedForTransferIds.length})
                      </span>
                    </Button>
                  </div>
                </div>
              )}

              {progress.isUploading && (
                <div className="rounded-xl border border-card-border bg-muted p-2.5 text-xs shadow-xs">
                  <div className="flex justify-between text-muted-foreground font-medium">
                    <span>
                      Uploading {progress.uploadedFiles}/{progress.totalFiles} ({progress.currentFile})
                    </span>
                    <span>{formatSpeed(progress.speed)}</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-card-border">
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-300"
                      style={{
                        width: `${progress.totalBytes > 0 ? (progress.uploadedBytes / progress.totalBytes) * 100 : 0}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {capturedMedia.length === 0 && serverHasData ? (
                <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 text-center text-sm">
                  <p className="font-medium">{t.media.serverHasData}</p>
                  <Button
                    size="sm"
                    className="mt-2"
                    onClick={pullFromServer}
                    disabled={isBusy}
                  >
                    {isBusy ? t.common.loading : t.media.fetchFromServer}
                  </Button>
                </div>
              ) : capturedMedia.length === 0 ? (
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className="group flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-card-border/80 bg-muted/20 p-8 text-center cursor-pointer transition-all hover:border-primary/50 hover:bg-primary/5"
                >
                  <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary transition-transform group-hover:scale-110">
                    <Upload className="h-6 w-6" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">Add Images or Videos</p>
                  <p className="mt-1 text-xs text-muted-foreground max-w-[200px]">
                    Click to browse files or drag & drop directly here
                  </p>
                  <div className="mt-3 flex flex-wrap justify-center gap-1.5 text-[10px] text-muted-foreground">
                    <span className="rounded-md bg-muted px-2 py-0.5">JPG, PNG, WEBP</span>
                    <span className="rounded-md bg-muted px-2 py-0.5">MP4, WEBM, MOV</span>
                  </div>
                </div>
              ) : (
                <div className="grid gap-3 grid-cols-2">
                  {sortedMedia.map((item) => {
                    const isTransferable = item.type === "image" || item.type === "video";
                    const isPicked = isTransferable && selectedTransferSet.has(item.id);
                    return (
                    <div
                      key={item.id}
                      className={cn(
                        "group relative overflow-hidden rounded-xl border bg-card shadow-xs transition hover:shadow-md",
                        isPicked
                          ? "border-primary ring-2 ring-primary/35"
                          : "border-card-border hover:border-primary/40",
                      )}
                    >
                      {/* Thumbnail button */}
                      <button
                        type="button"
                        className="relative block w-full text-left"
                        onClick={() => {
                          if (selectMode && isTransferable) {
                            toggleSelectForTransfer(item.id);
                            return;
                          }
                          if (item.type === "report") setReportPreview(item);
                          else setPreviewMedia(item);
                        }}
                      >
                        <div className="aspect-video overflow-hidden bg-muted relative">
                          {item.type === "image" ? (
                            <img
                              src={item.dataUrl}
                              alt={item.label || item.filename}
                              className="h-full w-full object-cover transition-transform group-hover:scale-105 duration-200"
                              loading="lazy"
                            />
                          ) : item.type === "video" ? (
                            <div className="relative h-full w-full">
                              <video
                                src={item.dataUrl}
                                className="h-full w-full object-cover"
                              />
                              <div className="absolute inset-0 flex items-center justify-center bg-black/20 group-hover:bg-black/35 transition-colors">
                                <div className="rounded-full bg-background/80 p-1.5 backdrop-blur-xs shadow-xs">
                                  <Play className="h-3.5 w-3.5 text-primary fill-primary" />
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="flex h-full w-full items-center justify-center bg-primary/5 text-primary">
                              <FileText className="h-6 w-6" />
                            </div>
                          )}

                          {/* Multi-select checkbox overlay */}
                          {canTransferHere && isTransferable && (selectMode || isPicked) && (
                            <div
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleSelectForTransfer(item.id);
                              }}
                              className={cn(
                                "absolute bottom-1.5 start-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-md border text-white shadow-sm transition",
                                isPicked
                                  ? "border-primary bg-primary"
                                  : "border-white/90 bg-black/55 hover:bg-black/75",
                              )}
                            >
                              {isPicked && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                            </div>
                          )}

                          {/* Type tag */}
                          <div className="absolute top-1 left-1">
                            {item.type === "video" ? (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-semibold bg-purple-700/90 text-white shadow-xs">
                                <Video className="h-2.5 w-2.5" /> Video
                              </span>
                            ) : item.type === "image" ? (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-semibold bg-blue-700/90 text-white shadow-xs">
                                <Camera className="h-2.5 w-2.5" /> Image
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-semibold bg-emerald-700/90 text-white shadow-xs">
                                <FileText className="h-2.5 w-2.5" /> Report
                              </span>
                            )}
                          </div>

                          {/* Server Sync badge */}
                          <div className="absolute top-1 right-1">
                            {item.isSynced ? (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-medium bg-emerald-700/90 text-white shadow-xs" title="Saved on main server">
                                <CheckCircle2 className="h-2.5 w-2.5" /> Server
                              </span>
                            ) : allUploadingIds.has(item.id) ? (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-medium bg-blue-600/90 text-white shadow-xs" title="Uploading to server...">
                                <Loader2 className="h-2.5 w-2.5 animate-spin" /> Saving
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[9px] font-medium bg-amber-600/90 text-white shadow-xs" title="Local only">
                                <HardDrive className="h-2.5 w-2.5" /> Local
                              </span>
                            )}
                          </div>
                        </div>
                      </button>

                      {/* Card Content & Action Buttons */}
                      <div className="p-2 space-y-1">
                        {item.type === "report" ? (
                          <p className="truncate text-xs font-medium text-foreground" title={item.label || item.filename}>
                            {item.label || item.filename}
                          </p>
                        ) : (
                          <MediaLabelEditor
                            compact
                            label={item.label}
                            filename={item.filename}
                            onSave={async (nextLabel) => {
                              await updateMedia(item.id, { label: nextLabel });
                              onMediaChanged?.();
                            }}
                          />
                        )}
                        <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                          <span>{formatDateTime(item.capturedAt)}</span>
                          {item.size ? <span>{formatBytes(item.size)}</span> : null}
                        </div>

                        {/* Quick action bar */}
                        <div className="flex items-center justify-end gap-1 pt-1 border-t border-card-border/50">
                          {!item.isSynced && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6 text-primary hover:bg-primary/10"
                              onClick={() => handleUploadSingle(item)}
                              disabled={allUploadingIds.has(item.id)}
                              title="Save to main server"
                            >
                              {allUploadingIds.has(item.id) ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <CloudUpload className="h-3.5 w-3.5" />
                              )}
                            </Button>
                          )}
                          {canTransferHere && isTransferable && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6 text-muted-foreground hover:text-primary"
                              onClick={() => openTransferDialog([item.id])}
                              disabled={isRecording || progress.isUploading}
                              title={t.transfer.moveSingleTitle}
                            >
                              <ArrowRightLeft className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-muted-foreground hover:text-foreground"
                            onClick={() => item.type === "report" ? setReportPreview(item) : setPreviewMedia(item)}
                            title="Preview"
                          >
                            <Eye className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-muted-foreground hover:text-foreground"
                            onClick={() => handleDownloadClick(item)}
                            title="Download"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-muted-foreground hover:text-rose-500"
                            onClick={() => setDeleteTarget(item)}
                            title="Delete"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                  })}
                </div>
              )}
              <div ref={splitMediaEndRef} className="h-2 w-full" />
            </div>
          </div>
        </div>
      ) : (
        /* ===== STACKED VIEW (original) ===== */
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>{t.media.liveVideoFeed}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 lg:grid-cols-[1fr_auto] lg:items-end">
                <div className="space-y-2">
                  <Label>{t.media.selectSource}</Label>
                  <Select
                    value={selectedDevice}
                    onValueChange={setSelectedDevice}
                  >
                    {devices.length === 0 ? (
                      <SelectItem value="">{t.media.noDevices}</SelectItem>
                    ) : null}
                    {devices.map((device) => (
                      <SelectItem key={device.deviceId} value={device.deviceId}>
                        {device.label ||
                          `Camera ${device.deviceId.slice(0, 5)}`}
                      </SelectItem>
                    ))}
                  </Select>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => loadDevices()}>
                    <RefreshCcw className="h-4 w-4" /> {t.media.refreshDevices}
                  </Button>
                  <Button
                    onClick={() => startStream(selectedDevice)}
                    disabled={!selectedDevice}
                  >
                    <Play className="h-4 w-4" /> {t.media.start}
                  </Button>
                  <Button variant="outline" onClick={() => stopStream()}>
                    <Square className="h-4 w-4" /> {t.media.stop}
                  </Button>
                </div>
              </div>

              <div className="overflow-hidden rounded-2xl border border-card-border bg-slate-950 p-4 text-white dark:bg-black/40">
                <div className="mb-2 flex items-center gap-1">
                  <span className="text-xs text-white/50 me-2">Fit:</span>
                  <button
                    type="button"
                    onClick={() => setVideoFit("contain")}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition ${videoFit === "contain" ? "bg-primary text-primary-foreground" : "bg-white/10 text-white/70 hover:bg-white/20"}`}
                  >
                    Contain
                  </button>
                  <button
                    type="button"
                    onClick={() => setVideoFit("cover")}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition ${videoFit === "cover" ? "bg-primary text-primary-foreground" : "bg-white/10 text-white/70 hover:bg-white/20"}`}
                  >
                    Cover
                  </button>
                  <button
                    type="button"
                    onClick={() => setVideoFit("fill")}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition ${videoFit === "fill" ? "bg-primary text-primary-foreground" : "bg-white/10 text-white/70 hover:bg-white/20"}`}
                  >
                    Fill
                  </button>
                </div>
                <div
                  className="relative overflow-hidden rounded-2xl border border-white/10 bg-slate-900 dark:bg-black/60 resize min-h-[150px] min-w-[200px] max-h-full max-w-full"
                  style={{ height: "360px", width: "100%" }}
                >
                  <video
                    ref={videoRef}
                    className={cn(
                      "h-full w-full",
                      videoFit === "contain"
                        ? "object-contain"
                        : videoFit === "cover"
                          ? "object-cover"
                          : "object-fill",
                    )}
                    autoPlay
                    muted
                    playsInline
                  />
                  {cropConfig.enabled && (
                    <LiveCropGuideOverlay cropConfig={cropConfig} videoEl={videoRef.current} />
                  )}
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button onClick={() => handleCaptureScreenshot()} disabled={isBusy}>
                    <Camera className="h-4 w-4" /> {t.media.screenshot}
                  </Button>
                  <Button
                    variant="outline"
                    className="border-white/20 bg-white/10 text-white hover:bg-white/15"
                    onClick={() => startRecording()}
                    disabled={isRecording || isBusy}
                  >
                    <Video className="h-4 w-4" /> {t.media.recordVideo}
                  </Button>
                  <Button
                    variant="destructive"
                    onClick={() => stopRecording()}
                    disabled={!isRecording}
                  >
                    <Square className="h-4 w-4" /> {t.media.stopRec}
                  </Button>
                  <Button
                    variant={cropConfig.enabled ? "default" : "outline"}
                    onClick={() => setCropDialogOpen(true)}
                    className={cn(
                      "ms-auto",
                      !cropConfig.enabled &&
                        "border-white/20 bg-white/10 text-white hover:bg-white/15",
                    )}
                  >
                    <Crop className="h-4 w-4" /> {t.media.cropEditButton}
                    {cropConfig.enabled && (
                      <span className="ms-1 rounded-full bg-white/25 px-1.5 py-0.5 text-[10px] font-semibold capitalize">
                        {cropConfig.shape}
                      </span>
                    )}
                  </Button>
                </div>
                {isRecording ? (
                  <p className="mt-3 animate-pulse text-sm text-rose-300">
                    {t.media.recording}
                  </p>
                ) : null}
              </div>

              <div
                onClick={() => fileInputRef.current?.click()}
                className="group relative flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-card-border/80 bg-muted/20 p-6 text-center cursor-pointer transition-all hover:border-primary/50 hover:bg-primary/5"
              >
                <div className="mb-2 flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary transition-transform group-hover:scale-110">
                  <Upload className="h-5 w-5" />
                </div>
                <p className="text-sm font-semibold text-foreground">
                  {t.media.uploadFromUsb}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t.media.dragDrop}
                </p>
                <Button
                  className="mt-3 gap-1.5 shadow-xs"
                  variant="outline"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                >
                  <Plus className="h-4 w-4" /> Add Image or Video
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-4">
              <div className="flex items-center gap-2">
                <CardTitle>{t.media.capturedMedia}</CardTitle>
                <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground font-medium">
                  {capturedMedia.length}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canTransferHere && transferableMedia.length > 0 && (
                  <Button
                    variant={selectMode ? "default" : "outline"}
                    size="sm"
                    onClick={() => {
                      setSelectMode((prev) => {
                        if (prev) setSelectedForTransferIds([]);
                        return !prev;
                      });
                    }}
                    className="gap-1.5 text-xs h-8"
                  >
                    <CheckSquare className="h-3.5 w-3.5" />
                    <span>{selectMode ? t.transfer.exitSelectMode : t.transfer.selectMode}</span>
                  </Button>
                )}
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isBusy}
                  className="gap-1.5 shadow-xs text-xs h-8"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Media</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleUploadAll}
                  disabled={progress.isUploading || unsyncedCount === 0}
                  className="gap-1.5 text-xs h-8"
                >
                  {progress.isUploading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                  ) : (
                    <CloudUpload className="h-3.5 w-3.5 text-primary" />
                  )}
                  <span>
                    {progress.isUploading
                      ? t.media.uploading
                      : unsyncedCount > 0
                        ? `${t.media.uploadToServer} (${unsyncedCount})`
                        : "Synced"}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => clearLocalMedia()}
                  disabled={isBusy || capturedMedia.length === 0}
                  title="Clear local cache and re-fetch from server"
                  className="h-8 px-2 text-rose-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/20"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {capturedMedia.length === 0 && serverHasData ? (
                <div className="rounded-2xl border border-primary/30 bg-primary/5 p-6 text-center">
                  <p className="font-medium text-foreground">
                    {t.media.serverHasData}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t.media.serverHasDataDesc}
                  </p>
                  <div className="mt-4 flex justify-center gap-3">
                    <Button onClick={pullFromServer} disabled={isBusy}>
                      {isBusy ? t.common.loading : t.media.fetchFromServer}
                    </Button>
                  </div>
                </div>
              ) : capturedMedia.length === 0 ? (
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className="group flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-card-border/80 bg-muted/20 p-8 text-center cursor-pointer transition-all hover:border-primary/50 hover:bg-primary/5"
                >
                  <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary transition-transform group-hover:scale-110">
                    <Upload className="h-6 w-6" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">Add Images or Videos</p>
                  <p className="mt-1 text-xs text-muted-foreground max-w-[220px]">
                    Click to browse files or drag & drop directly into this session
                  </p>
                  <div className="mt-3 flex flex-wrap justify-center gap-1.5 text-[10px] text-muted-foreground">
                    <span className="rounded-md bg-muted px-2 py-0.5">JPG, PNG, WEBP</span>
                    <span className="rounded-md bg-muted px-2 py-0.5">MP4, WEBM, MOV</span>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-muted-foreground">
                      {t.media.sortBy}
                    </span>
                    <Button
                      variant={sortBy === "type" ? "default" : "outline"}
                      size="sm"
                      onClick={() => setSortBy("type")}
                    >
                      Type
                    </Button>
                    <Button
                      variant={sortBy === "date" ? "default" : "outline"}
                      size="sm"
                      onClick={() => setSortBy("date")}
                    >
                      Date
                    </Button>
                    <Button
                      variant={sortBy === "name" ? "default" : "outline"}
                      size="sm"
                      onClick={() => setSortBy("name")}
                    >
                      Name
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setSortDir((d) => (d === "asc" ? "desc" : "asc"))
                      }
                      title={
                        sortDir === "asc"
                          ? t.media.ascending
                          : t.media.descending
                      }
                    >
                      {sortDir === "asc" ? (
                        <ArrowDownAZ className="h-4 w-4" />
                      ) : (
                        <ArrowUpAZ className="h-4 w-4" />
                      )}
                    </Button>
                  </div>

                  {canTransferHere && (selectMode || selectedForTransferIds.length > 0) && transferableMedia.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/8 px-3 py-2 text-xs">
                      <span className="font-semibold text-primary">
                        {selectedForTransferIds.length} / {transferableMedia.length} {t.transfer.selectedCount}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs bg-card"
                          onClick={() =>
                            setSelectedForTransferIds(transferableMedia.map((m) => m.id))
                          }
                        >
                          {t.transfer.selectAll}
                        </Button>
                        {selectedForTransferIds.length > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            onClick={() => setSelectedForTransferIds([])}
                          >
                            {t.transfer.clearSelection}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          className="h-7 gap-1.5 px-3 text-xs"
                          disabled={selectedForTransferIds.length === 0 || isRecording || progress.isUploading}
                          onClick={() => openTransferDialog(selectedForTransferIds)}
                        >
                          <ArrowRightLeft className="h-3.5 w-3.5" />
                          <span>
                            {t.transfer.transferSelected} ({selectedForTransferIds.length})
                          </span>
                        </Button>
                      </div>
                    </div>
                  )}

                  {progress.isUploading && (
                    <div className="rounded-xl border border-card-border bg-muted p-3 text-sm">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>
                          {progress.uploadedFiles}/{progress.totalFiles} files
                        </span>
                        <span>{formatSpeed(progress.speed)}</span>
                      </div>
                      <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-card-border">
                        <div
                          className="h-full rounded-full bg-primary transition-all duration-300"
                          style={{
                            width: `${progress.totalBytes > 0 ? (progress.uploadedBytes / progress.totalBytes) * 100 : 0}%`,
                          }}
                        />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                        <span>
                          {formatBytes(progress.uploadedBytes)} /{" "}
                          {formatBytes(progress.totalBytes)}
                        </span>
                        <span>{progress.currentFile}</span>
                      </div>
                    </div>
                  )}

                  <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {sortedMedia.map((item) => {
                      const isTransferable = item.type === "image" || item.type === "video";
                      const isPicked = isTransferable && selectedTransferSet.has(item.id);
                      return (
                      <div
                        key={item.id}
                        className={cn(
                          "group relative overflow-hidden rounded-2xl border bg-card shadow-xs transition hover:shadow-md",
                          isPicked
                            ? "border-primary ring-2 ring-primary/35"
                            : "border-card-border hover:border-primary/40",
                        )}
                      >
                        <button
                          type="button"
                          className="relative block w-full text-left"
                          onClick={() => {
                            if (selectMode && isTransferable) {
                              toggleSelectForTransfer(item.id);
                              return;
                            }
                            if (item.type === "report") setReportPreview(item);
                            else setPreviewMedia(item);
                          }}
                        >
                          <div className="aspect-video overflow-hidden bg-muted relative">
                            {item.type === "image" ? (
                              <img
                                src={item.dataUrl}
                                alt={item.label || item.filename}
                                className="h-full w-full object-cover transition-transform group-hover:scale-105 duration-200"
                                loading="lazy"
                              />
                            ) : item.type === "video" ? (
                              <div className="relative h-full w-full">
                                <video
                                  src={item.dataUrl}
                                  className="h-full w-full object-cover"
                                />
                                <div className="absolute inset-0 flex items-center justify-center bg-black/20 group-hover:bg-black/35 transition-colors">
                                  <div className="rounded-full bg-background/80 p-2 backdrop-blur-xs shadow-xs">
                                    <Play className="h-4 w-4 text-primary fill-primary" />
                                  </div>
                                </div>
                              </div>
                            ) : (
                              <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-primary/10 to-primary/5 text-primary">
                                <FileText className="h-10 w-10" />
                                <span className="text-xs font-medium uppercase tracking-wider">
                                  Report
                                </span>
                              </div>
                            )}

                            {/* Multi-select checkbox overlay */}
                            {canTransferHere && isTransferable && (selectMode || isPicked) && (
                              <div
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelectForTransfer(item.id);
                                }}
                                className={cn(
                                  "absolute bottom-2 start-2 z-10 flex h-5 w-5 items-center justify-center rounded-md border text-white shadow-sm transition",
                                  isPicked
                                    ? "border-primary bg-primary"
                                    : "border-white/90 bg-black/55 hover:bg-black/75",
                                )}
                              >
                                {isPicked && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                              </div>
                            )}

                            {/* Type tag */}
                            <div className="absolute top-2 left-2">
                              {item.type === "video" ? (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold bg-purple-700/90 text-white shadow-xs">
                                  <Video className="h-3 w-3" /> Video
                                </span>
                              ) : item.type === "image" ? (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold bg-blue-700/90 text-white shadow-xs">
                                  <Camera className="h-3 w-3" /> Image
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-700/90 text-white shadow-xs">
                                  <FileText className="h-3 w-3" /> Report
                                </span>
                              )}
                            </div>

                            {/* Server Sync badge */}
                            <div className="absolute top-2 right-2">
                              {item.isSynced ? (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-emerald-700/90 text-white shadow-xs" title="Saved on main server">
                                  <CheckCircle2 className="h-3 w-3" /> Server
                                </span>
                              ) : allUploadingIds.has(item.id) ? (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-blue-600/90 text-white shadow-xs" title="Uploading to server...">
                                  <Loader2 className="h-3 w-3 animate-spin" /> Saving
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-amber-600/90 text-white shadow-xs" title="Local only">
                                  <HardDrive className="h-3 w-3" /> Local
                                </span>
                              )}
                            </div>
                          </div>
                        </button>
                        <div className="space-y-2 p-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex-1 min-w-0">
                              {item.type === "report" ? (
                                <p className="truncate font-medium text-foreground text-sm" title={item.label || item.filename}>
                                  {item.label || item.filename}
                                </p>
                              ) : (
                                <MediaLabelEditor
                                  label={item.label}
                                  filename={item.filename}
                                  onSave={async (nextLabel) => {
                                    await updateMedia(item.id, { label: nextLabel });
                                    onMediaChanged?.();
                                  }}
                                />
                              )}
                              <div className="flex items-center justify-between text-xs text-muted-foreground mt-0.5">
                                <span>{formatDateTime(item.capturedAt)}</span>
                                {item.size ? <span>{formatBytes(item.size)}</span> : null}
                              </div>
                            </div>
                            <div className="flex gap-1 shrink-0">
                              {!item.isSynced && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => handleUploadSingle(item)}
                                  disabled={allUploadingIds.has(item.id)}
                                  title="Save to main server"
                                  className="text-primary hover:bg-primary/10"
                                >
                                  {allUploadingIds.has(item.id) ? (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  ) : (
                                    <CloudUpload className="h-4 w-4" />
                                  )}
                                </Button>
                              )}
                              {canTransferHere && isTransferable && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => openTransferDialog([item.id])}
                                  disabled={isRecording || progress.isUploading}
                                  title={t.transfer.moveSingleTitle}
                                  className="text-muted-foreground hover:text-primary"
                                >
                                  <ArrowRightLeft className="h-4 w-4" />
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleDownloadClick(item)}
                                disabled={isConverting}
                                title="Download"
                              >
                                <Download className="h-4 w-4 text-primary" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setDeleteTarget(item)}
                              >
                                <Trash2 className="h-4 w-4 text-rose-500" />
                              </Button>
                            </div>
                          </div>
                          {item.annotations ? (
                            <p className="line-clamp-2 text-xs text-muted-foreground">
                              {item.annotations}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    );
                    })}
                  </div>
                  <div ref={stackedMediaEndRef} className="h-2 w-full" />
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      <Dialog
        open={Boolean(previewMedia)}
        onOpenChange={(open) => !open && setPreviewMedia(null)}
      >
        <DialogContent className="max-w-4xl">
          {previewMedia ? (
            <>
              <DialogHeader>
                <DialogTitle>{t.media.previewAnnotation}</DialogTitle>
              </DialogHeader>
              <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
                <div className="overflow-hidden rounded-2xl border border-card-border bg-muted">
                  {previewMedia.type === "image" ? (
                    <img
                      src={previewMedia.dataUrl}
                      alt={previewMedia.label || previewMedia.filename}
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <video
                      src={previewMedia.dataUrl}
                      controls
                      className="h-full w-full"
                    />
                  )}
                </div>
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label>{t.media.label}</Label>
                    <div className="relative">
                      <Input
                        value={draftLabel}
                        placeholder={t.media.labelPlaceholder}
                        onChange={(event) => setDraftLabel(event.target.value)}
                        className="pe-9"
                      />
                      {draftLabel ? (
                        <button
                          type="button"
                          className="absolute end-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          title={t.media.clearLabel}
                          aria-label={t.media.clearLabel}
                          onClick={() => setDraftLabel("")}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label>{t.media.annotations}</Label>
                    <Textarea
                      value={draftAnnotations}
                      onChange={(event) =>
                        setDraftAnnotations(event.target.value)
                      }
                    />
                  </div>
                  <div className="rounded-2xl bg-muted p-4 text-sm text-muted-foreground space-y-2">
                    <p>
                      <span className="font-medium text-foreground">
                        {t.media.filename}:
                      </span>{" "}
                      {previewMedia.filename}
                    </p>
                    <p>
                      <span className="font-medium text-foreground">
                        {t.media.source}:
                      </span>{" "}
                      {previewMedia.source}
                    </p>
                    <p>
                      <span className="font-medium text-foreground">
                        {t.media.captured}:
                      </span>{" "}
                      {formatDateTime(previewMedia.capturedAt)}
                    </p>
                    {previewMedia.size ? (
                      <p>
                        <span className="font-medium text-foreground">Size:</span>{" "}
                        {formatBytes(previewMedia.size)}
                      </p>
                    ) : null}
                    <div className="pt-1 flex items-center gap-2">
                      <span className="font-medium text-foreground">Server Storage:</span>
                      {previewMedia.isSynced ? (
                        <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                          <CheckCircle2 className="h-3.5 w-3.5" /> Saved on Server
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                          <HardDrive className="h-3.5 w-3.5" /> Local Only (Unsaved)
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <DialogFooter className="flex-wrap gap-2 sm:gap-0">
                {!previewMedia.isSynced && (
                  <Button
                    variant="default"
                    className="gap-1.5 me-auto"
                    onClick={() => handleUploadSingle(previewMedia)}
                    disabled={uploadingIds.includes(previewMedia.id)}
                  >
                    {uploadingIds.includes(previewMedia.id) ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <CloudUpload className="h-4 w-4" />
                    )}
                    Save to Server
                  </Button>
                )}
                {canTransferHere &&
                  (previewMedia.type === "image" || previewMedia.type === "video") && (
                    <Button
                      variant="outline"
                      className="gap-1.5"
                      disabled={isRecording || progress.isUploading}
                      onClick={() => {
                        const targetId = previewMedia.id;
                        setPreviewMedia(null);
                        openTransferDialog([targetId]);
                      }}
                    >
                      <ArrowRightLeft className="h-4 w-4 text-primary" />
                      {t.transfer.buttonLabel}
                    </Button>
                  )}
                <Button variant="outline" onClick={() => setPreviewMedia(null)}>
                  {t.common.close}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => handleDownloadClick(previewMedia)}
                  disabled={isConverting}
                >
                  <Download className="h-4 w-4" />{" "}
                  {isConverting ? t.media.converting : t.common.download}
                </Button>
                <Button
                  onClick={async () => {
                    const nextLabel = draftLabel.trim();
                    await updateMedia(previewMedia.id, {
                      label: nextLabel,
                      annotations: draftAnnotations,
                    });
                    toast.success("Annotation saved.");
                    onMediaChanged?.();
                    setPreviewMedia({
                      ...previewMedia,
                      label: nextLabel,
                      annotations: draftAnnotations,
                    });
                    setDraftLabel(nextLabel);
                  }}
                >
                  {t.media.saveChanges}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(reportPreview)}
        onOpenChange={(open) => !open && setReportPreview(null)}
      >
        <DialogContent className="max-w-4xl">
          {reportPreview ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <FileText className="h-5 w-5 text-primary" />
                  {reportPreview.label || reportPreview.filename}
                </DialogTitle>
              </DialogHeader>
              <div className="rounded-xl border border-card-border bg-white p-4 text-slate-900">
                <iframe
                  srcDoc={`<html><head><style>
                    body { font-family: 'IBM Plex Sans', system-ui, sans-serif; font-size: 12px; color: #0f172a; padding: 12px; margin: 0; }
                    .print-header { padding-bottom: 12px; border-bottom: 2px solid #0f766e; margin-bottom: 14px; }
                    .header-row { display: flex; justify-content: space-between; gap: 16px; }
                    .hospital-info { display: flex; align-items: center; gap: 12px; }
                    .hospital-logo { width: 48px; height: 48px; border-radius: 8px; background: #f0fdfa; display: flex; align-items: center; justify-content: center; font-size: 24px; }
                    .hospital-logo img { width: 100%; height: 100%; object-fit: contain; border-radius: 8px; }
                    .hospital-name { font-size: 15px; font-weight: 700; }
                    .hospital-dept, .hospital-addr { font-size: 11px; color: #64748b; }
                    .report-title { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; }
                    .report-status { font-size: 10px; color: #64748b; }
                    .patient-bar { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 12px; padding: 10px 12px; border: 1px solid #e2e8f0; border-radius: 8px; background: #f8fafc; }
                    .info-cell-label { font-size: 9px; font-weight: 600; text-transform: uppercase; color: #64748b; }
                    .info-cell-value { font-size: 11px; font-weight: 500; }
                    .section { margin-top: 14px; margin-bottom: 8px; }
                    .section-title { font-size: 11.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #0f172a; margin-top: 12px; margin-bottom: 4px; padding-bottom: 2px; border-bottom: 2px solid #0f766e; display: inline-block; }
                    .section-text p { margin: 0 0 4px 0; }
                    .section-text h1 { font-size: 14px; font-weight: 800; color: #0f172a; margin: 14px 0 5px; }
                    .section-text h2 { font-size: 12.5px; font-weight: 800; color: #0f172a; margin: 12px 0 4px; }
                    .section-text h3 { font-size: 11.5px; font-weight: 700; color: #0f172a; margin: 10px 0 3px; }
                    .section-text ul, .section-text ol { padding-left: 16px; margin: 3px 0; }
                    .section-text ul { list-style: disc; }
                    .section-text ol { list-style: decimal; }
                    .section-text blockquote { border-left: 2px solid #cbd5e1; padding-left: 8px; margin: 4px 0; font-style: italic; color: #475569; }
                    .section-text mark { background: #fef08a; padding: 0 2px; }
                    .section-list { padding-left: 16px; }
                    .signature-line { width: 220px; border-top: 2px solid #0f172a; padding-top: 8px; text-align: center; }
                    .doctor-name-print { font-size: 15px; font-weight: 800; color: #0f172a; margin-bottom: 2px; }
                    .signature-block { display: flex; justify-content: flex-start; }
                    .signature-label { font-size: 9.5px; color: #64748b; font-weight: 500; text-transform: uppercase; letter-spacing: 0.05em; }
                    .footer-text { font-size: 9px; color: #64748b; text-align: right; max-width: 60%; word-break: break-word; }
                    .print-footer { margin-top: 20px; padding-top: 12px; border-top: 1px solid #e2e8f0; display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
                  </style></head><body>${reportPreviewHtml}</body></html>`}
                  className="h-[60vh] w-full rounded-md border border-card-border bg-white"
                  title="Report preview"
                />
              </div>
              <p className="text-sm text-muted-foreground">
                {t.media.reportPreviewHint}
              </p>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setReportPreview(null)}
                >
                  {t.common.close}
                </Button>
                <Button
                  onClick={() => {
                    setReportPreview(null);
                    onOpenPrint?.();
                  }}
                >
                  <Printer className="h-4 w-4" /> {t.reportBuilder.printReport}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t.media.deleteMedia}</AlertDialogTitle>
            <AlertDialogDescription>
              {t.media.deleteMediaDesc}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              {t.common.cancel}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (!deleteTarget) return;
                deleteMedia(deleteTarget.id);
                setDeleteTarget(null);
              }}
            >
              {t.common.delete}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={Boolean(downloadTarget)}
        onOpenChange={(open) => !open && setDownloadTarget(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t.media.chooseFormat}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {t.media.chooseFormatDesc}
          </p>
          <div className="flex gap-3 pt-2">
            <Button
              className="flex-1"
              onClick={() =>
                downloadTarget && handleDownload(downloadTarget, "mp4")
              }
              disabled={isConverting}
            >
              {isConverting ? t.media.converting : "MP4"}
            </Button>
            <Button
              className="flex-1"
              variant="outline"
              onClick={() =>
                downloadTarget && handleDownload(downloadTarget, "webm")
              }
              disabled={isConverting}
            >
              {t.media.webmOriginal}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <CropSettingsDialog
        open={cropDialogOpen}
        onOpenChange={setCropDialogOpen}
        liveVideo={videoRef.current}
        initialConfig={cropConfig}
        onSave={handleSaveCrop}
      />

      {sourcePatient && sourceSession && (
        <TransferMediaDialog
          open={transferDialogOpen}
          onOpenChange={setTransferDialogOpen}
          sourcePatient={sourcePatient}
          sourceSession={sourceSession}
          media={capturedMedia}
          reports={sessionReports}
          initialSelectedMediaIds={transferPreselectedIds}
          settleUploads={settleUploadsForTransfer}
          onTransferred={async ({ result, targetPatient, targetSession }) => {
            if (result.movedMediaIds.length > 0) {
              removeTransferredMediaLocally(result.movedMediaIds);
            }
            if (result.movedReports.length > 0) {
              await refreshMedia();
            }
            setSelectedForTransferIds([]);
            setSelectMode(false);
            if (previewMedia && result.movedMediaIds.includes(previewMedia.id)) {
              setPreviewMedia(null);
            }
            setLastTransferBanner({
              targetPatientName: targetPatient.fullName,
              targetPatientCode: targetPatient.patientCode,
              targetSessionId: targetSession.id,
              movedImageCount: result.movedImageCount,
              movedVideoCount: result.movedVideoCount,
              movedReportCount: result.movedReports.length,
              undoPayload: result.undoPayload,
            });
            await onSessionDataChanged?.();
            toast.success(
              `${t.transfer.transferSuccessTitle} → ${targetPatient.fullName} (${targetPatient.patientCode})`,
            );
          }}
        />
      )}
    </div>
  );
}

function LiveCropGuideOverlay({
  cropConfig,
  videoEl,
}: {
  cropConfig: CropConfig;
  videoEl: HTMLVideoElement | null;
}) {
  const aspect =
    videoEl && videoEl.videoWidth && videoEl.videoHeight
      ? videoEl.videoWidth / videoEl.videoHeight
      : 16 / 9;
  const refW = 1000;
  const refH = 1000 / aspect;
  const rect = computeCropRect(cropConfig, refW, refH);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      <div
        className={cn(
          "absolute border-2 border-dashed border-emerald-400/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]",
          cropConfig.shape === "circle" ? "rounded-full" : "rounded-sm",
        )}
        style={{
          left: `${(rect.x / refW) * 100}%`,
          top: `${(rect.y / refH) * 100}%`,
          width: `${(rect.width / refW) * 100}%`,
          height: `${(rect.height / refH) * 100}%`,
        }}
      >
        <span className="absolute left-1.5 top-1 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-white shadow">
          Crop active ({cropConfig.shape})
        </span>
      </div>
    </div>
  );
}
