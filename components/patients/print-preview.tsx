"use client";

import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { useLocale } from "@/hooks/use-locale";
import { REPORT_HEADER_IMAGE } from "@/lib/header-image";
import {
  AppSettings,
  MediaFile,
  Patient,
  ProcedureSession,
  Report,
} from "@/lib/types";
import { formatDateTime, formatSedation, getProcedureLabel } from "@/lib/utils";
import { formatDateOfBirth } from "@/lib/age";
import { displayMediaLabel, getPrintableMediaLabel } from "@/lib/media-label";
import {
  extractServerPrintSelections,
  getModeLimit,
  getPrintedDocumentForMode,
  hasStoredPrintPicks,
  isPrintMode,
  loadPrintVisit,
  PRINT_MODES,
  PRINT_MODE_SHORT_LABELS,
  rememberPrintSelection,
  restorePrintSelection,
  toPrintPicks,
  resolvePrintPicks,
  type PrintMode,
} from "@/lib/print-selection";
import {
  BookmarkCheck,
  CheckCircle2,
  Clock,
  FileText,
  ImageIcon,
  Printer,
  User,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { patchReportPrintData } from "@/lib/queries";
import { useAppState } from "@/components/app-provider";

function byCapturedAt(a: MediaFile, b: MediaFile) {
  const aTime = new Date(a.capturedAt).getTime();
  const bTime = new Date(b.capturedAt).getTime();
  return (Number.isNaN(aTime) ? 0 : aTime) - (Number.isNaN(bTime) ? 0 : bTime);
}

function hasSectionContent(content?: string | null): boolean {
  if (!content) return false;
  const text = content
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#160;/gi, " ")
    .trim();
  const hasMedia = /<img\s/i.test(content);
  return text.length > 0 || hasMedia;
}

export function PrintPreview({
  patient,
  session,
  report,
  media,
  settings,
  initialMode,
  onReportUpdated,
}: {
  patient: Patient;
  session: ProcedureSession;
  report?: Report | null;
  media: MediaFile[];
  settings: AppSettings;
  initialMode?: PrintMode;
  onReportUpdated?: (updated: Report) => void;
}) {
  const { t } = useLocale();
  const { currentUser } = useAppState();
  const imageMedia = useMemo(
    () =>
      media
        .filter((item) => item.type === "image")
        .sort(byCapturedAt),
    [media],
  );
  const reportContextId = report?.id ? `rep_${report.id}` : session.id;
  const sessionContextId = session.id;

  const [liveReport, setLiveReport] = useState<Report | null | undefined>(report);
  useEffect(() => {
    setLiveReport(report);
  }, [report]);

  const serverSelections = useMemo(
    () => extractServerPrintSelections(liveReport),
    [liveReport],
  );
  const printedDocuments = useMemo(
    () => liveReport?.printedDocuments ?? [],
    [liveReport?.printedDocuments],
  );

  const [printMode, setPrintMode] = useState<PrintMode>(() => {
    if (isPrintMode(initialMode)) return initialMode;
    if (isPrintMode(report?.printMode)) return report.printMode;
    return loadPrintVisit(
      reportContextId,
      imageMedia,
      report?.selectedImages,
      report?.printMode,
      extractServerPrintSelections(report),
    ).mode;
  });

  // React to explicit mode deep-link changes (e.g., clicking a printed document badge from Report Writing tab)
  const prevInitialModeRef = useRef<PrintMode | undefined>(initialMode);
  useEffect(() => {
    if (isPrintMode(initialMode) && initialMode !== prevInitialModeRef.current) {
      prevInitialModeRef.current = initialMode;
      setPrintMode(initialMode);
      const limit = getModeLimit(initialMode);
      const nextIds = restorePrintSelection(
        reportContextId,
        initialMode,
        imageMedia,
        limit,
        liveReport?.selectedImages,
        sessionContextId,
        serverSelections,
      );
      setSelectedIds(nextIds);
    }
  }, [initialMode, reportContextId, imageMedia, liveReport?.selectedImages, sessionContextId, serverSelections]);

  const maxImages = getModeLimit(printMode);

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const startMode: PrintMode = isPrintMode(initialMode)
      ? initialMode
      : isPrintMode(report?.printMode)
        ? report.printMode
        : loadPrintVisit(
            reportContextId,
            imageMedia,
            report?.selectedImages,
            report?.printMode,
            extractServerPrintSelections(report),
          ).mode;
    return restorePrintSelection(
      reportContextId,
      startMode,
      imageMedia,
      getModeLimit(startMode),
      report?.selectedImages,
      sessionContextId,
      extractServerPrintSelections(report),
    );
  });

  // Local mirror of all 4 modes' selections so switching modes is instantaneous and never loses edits
  const selectionsByModeRef = useRef<Partial<Record<PrintMode, string[]>>>({
    ...serverSelections,
  });
  useEffect(() => {
    selectionsByModeRef.current = {
      ...selectionsByModeRef.current,
      ...serverSelections,
    };
  }, [serverSelections]);

  const [imagesCollapsed, setImagesCollapsed] = useState(false);
  const [savingPrintMeta, setSavingPrintMeta] = useState(false);
  const printRef = useRef<HTMLDivElement>(null);
  const pendingSavePromiseRef = useRef<Promise<void>>(Promise.resolve());

  const selectionRemembered =
    (hasStoredPrintPicks(reportContextId, printMode, serverSelections) ||
      Boolean(liveReport?.selectedImages && liveReport.selectedImages.length > 0)) &&
    selectedIds.length > 0;

  // When media finishes loading asynchronously (e.g. from another PC), resolve saved IDs cleanly
  const hasHydratedForModeRef = useRef<string>("");
  useEffect(() => {
    if (imageMedia.length === 0) return;
    const hydrateKey = `${reportContextId}:${printMode}:${JSON.stringify(serverSelections[printMode] ?? null)}`;
    setSelectedIds((current) => {
      if (hasHydratedForModeRef.current !== hydrateKey) {
        hasHydratedForModeRef.current = hydrateKey;
        return restorePrintSelection(
          reportContextId,
          printMode,
          imageMedia,
          maxImages,
          liveReport?.selectedImages,
          sessionContextId,
          serverSelections,
        );
      }
      const stillValid = resolvePrintPicks(
        toPrintPicks(current, imageMedia),
        imageMedia,
        maxImages,
      );
      if (current.length > 0) {
        const unchanged =
          stillValid.length === current.length &&
          stillValid.every((id, index) => id === current[index]);
        return unchanged ? current : stillValid;
      }
      return current;
    });
  }, [
    reportContextId,
    sessionContextId,
    printMode,
    imageMedia,
    maxImages,
    liveReport?.selectedImages,
    serverSelections,
  ]);

  const selectedImages = selectedIds
    .map((id) => imageMedia.find((item) => item.id === id))
    .filter((item): item is MediaFile => Boolean(item))
    .slice(0, maxImages);

  const isReportWithImages =
    printMode === "report-5" || printMode === "report-6";
  const is12Images = printMode === "images-only";
  const is15Images = printMode === "images-15";
  const isImagesOnlyMode = is12Images || is15Images;

  const validSections = useMemo(
    () => liveReport?.sections?.filter((s) => hasSectionContent(s.content)) ?? [],
    [liveReport?.sections],
  );
  const validDiagnoses = useMemo(
    () => liveReport?.diagnosis?.filter((d) => d && d.trim().length > 0) ?? [],
    [liveReport?.diagnosis],
  );
  const validRecs = useMemo(
    () =>
      liveReport?.recommendations?.filter((r) => r && r.trim().length > 0) ?? [],
    [liveReport?.recommendations],
  );
  const hasFollowUp = hasSectionContent(liveReport?.followUp);
  const hasBiopsy = Boolean(liveReport?.biopsy);

  // Serialized server persistence helper — saves per-mode image selection to MongoDB so all PCs see it
  const persistSelectionToServer = useCallback(
    (mode: PrintMode, ids: string[], recordPrint = false) => {
      selectionsByModeRef.current = {
        ...selectionsByModeRef.current,
        [mode]: ids,
      };
      if (!liveReport?.id) return;

      const reportId = liveReport.id;
      const allSelections = { ...selectionsByModeRef.current };
      const printedBy = currentUser?.displayName || currentUser?.username || liveReport.doctorName;

      pendingSavePromiseRef.current = pendingSavePromiseRef.current
        .then(async () => {
          setSavingPrintMeta(true);
          const updated = await patchReportPrintData(reportId, {
            printMode: mode,
            selectedImages: ids,
            printSelections: allSelections,
            ...(recordPrint
              ? {
                  recordPrint: {
                    mode,
                    selectedImages: ids,
                    printedAt: new Date().toISOString(),
                    printedBy,
                  },
                }
              : {}),
          });
          setLiveReport(updated);
          onReportUpdated?.(updated);
        })
        .catch((err) => {
          console.error("Failed to save print configuration to server:", err);
        })
        .finally(() => {
          setSavingPrintMeta(false);
        });
    },
    [liveReport?.id, liveReport?.doctorName, currentUser?.displayName, currentUser?.username, onReportUpdated],
  );

  const toggleImage = (id: string) => {
    let next: string[];
    if (selectedIds.includes(id)) {
      next = selectedIds.filter((x) => x !== id);
    } else if (selectedIds.length >= maxImages) {
      toast.warning(
        `Maximum of ${maxImages} images already selected. Please uncheck an image first to choose another.`,
      );
      return;
    } else {
      next = [...selectedIds, id];
    }

    setSelectedIds(next);
    rememberPrintSelection(
      reportContextId,
      printMode,
      next,
      imageMedia,
      sessionContextId,
    );
    persistSelectionToServer(printMode, next, false);
  };

  const handleSelectFirst = () => {
    const topImages = imageMedia.slice(0, maxImages).map((m) => m.id);
    setSelectedIds(topImages);
    rememberPrintSelection(
      reportContextId,
      printMode,
      topImages,
      imageMedia,
      sessionContextId,
    );
    persistSelectionToServer(printMode, topImages, false);
    toast.success(`Selected first ${topImages.length} image(s) and saved.`);
  };

  const handleClearAll = () => {
    setSelectedIds([]);
    rememberPrintSelection(
      reportContextId,
      printMode,
      [],
      imageMedia,
      sessionContextId,
    );
    persistSelectionToServer(printMode, [], false);
  };

  const handleModeChange = (newMode: PrintMode) => {
    // Preserve current mode's picks locally before switching
    rememberPrintSelection(
      reportContextId,
      printMode,
      selectedIds,
      imageMedia,
      sessionContextId,
    );
    selectionsByModeRef.current = {
      ...selectionsByModeRef.current,
      [printMode]: selectedIds,
    };

    setPrintMode(newMode);
    const limit = getModeLimit(newMode);
    const nextIds = restorePrintSelection(
      reportContextId,
      newMode,
      imageMedia,
      limit,
      liveReport?.selectedImages,
      sessionContextId,
      selectionsByModeRef.current,
    );
    hasHydratedForModeRef.current = `${reportContextId}:${newMode}:${JSON.stringify(selectionsByModeRef.current[newMode] ?? null)}`;
    setSelectedIds(nextIds);
    persistSelectionToServer(newMode, nextIds, false);
  };

  const handlePrint = () => {
    if (!printRef.current) return;

    // Save this mode's chosen images AND record the print event in MongoDB
    // so anyone returning to this patient sees which document(s) were printed!
    rememberPrintSelection(
      reportContextId,
      printMode,
      selectedIds,
      imageMedia,
      sessionContextId,
    );
    persistSelectionToServer(printMode, selectedIds, true);

    const printContent = printRef.current.innerHTML;

    const htmlDocument = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <base href="${typeof window !== "undefined" ? window.location.origin : ""}/" />
  <title>Endoscopy Report - ${patient.fullName}</title>
  <style>
    @page { size: A4; margin: ${isImagesOnlyMode ? "4mm" : "8mm"}; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'IBM Plex Sans', 'Segoe UI', system-ui, sans-serif;
      font-size: 11px;
      line-height: 1.5;
      color: #0f172a;
      background: white;
      padding: ${isImagesOnlyMode ? "3mm 6mm" : "10mm 14mm"};
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    .print-header {
      padding-bottom: ${isImagesOnlyMode ? "4px" : "12px"};
      border-bottom: ${isImagesOnlyMode ? "2px solid #0f766e" : "2.5px solid #0f766e"};
      margin-bottom: ${isImagesOnlyMode ? "4px" : "14px"};
    }
    .header-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
    }
    .hospital-info { display: flex; align-items: center; gap: 12px; }
    .hospital-logo {
      width: ${isImagesOnlyMode ? "36px" : "52px"}; height: ${isImagesOnlyMode ? "36px" : "52px"};
      border-radius: 8px;
      display: flex; align-items: center; justify-content: center;
      background: #f0fdfa;
      font-size: 24px;
    }
    .hospital-logo img { width: 100%; height: 100%; object-fit: contain; border-radius: 8px; }
    .hospital-name { font-size: ${isImagesOnlyMode ? "15px" : "17.5px"}; font-weight: 800; color: #0f172a; }
    .hospital-dept { font-size: 12px; color: #475569; }
    .hospital-addr { font-size: 10.5px; color: #64748b; }
    .report-title { font-size: 14px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #0f172a; text-align: right; }
    .report-status { font-size: 10px; color: #64748b; text-align: right; }
    .patient-bar {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px 12px;
      margin-top: 12px;
      padding: 10px 14px;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      background: #f8fafc;
    }
    .info-cell-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 2px; }
    .info-cell-value { font-size: 12.5px; font-weight: 600; color: #0f172a; }
    .body-with-images {
      display: grid;
      grid-template-columns: 1fr 50mm;
      gap: 12px;
      margin-top: 4px;
    }
    .body-images-only { margin-top: 2px; }
    .section { margin-top: 14px; margin-bottom: 8px; }
    .section:first-child { margin-top: 4px; }
    .section-title {
      font-size: 11.5px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      margin-top: 12px;
      margin-bottom: 4px;
      padding-bottom: 2px;
      display: inline-block;
    }
    .section-text { font-size: 11px; color: #1e293b; line-height: 1.55; }
    .section-text p { margin: 0 0 5px 0; }
    .section-text p:last-child { margin-bottom: 0; }
    .section-text h1 { font-size: 14px; font-weight: 800; color: #0f172a; margin: 14px 0 5px; }
    .section-text h2 { font-size: 12.5px; font-weight: 800; color: #0f172a; margin: 12px 0 4px; }
    .section-text h3 { font-size: 11.5px; font-weight: 700; color: #0f172a; margin: 10px 0 3px; }
    .section-text ul, .section-text ol { padding-left: 16px; margin: 3px 0; }
    .section-text ul { list-style: disc; }
    .section-text ol { list-style: decimal; }
    .section-text li { margin: 1px 0; }
    .section-text blockquote { border-left: 2px solid #cbd5e1; padding-left: 8px; margin: 4px 0; font-style: italic; color: #475569; }
    .section-text strong { font-weight: 700; }
    .section-text em { font-style: italic; }
    .section-text u { text-decoration: underline; }
    .section-text s { text-decoration: line-through; }
    .section-text mark { background: #fef08a; padding: 0 2px; }
    .section-text code { background: #f1f5f9; padding: 1px 4px; border-radius: 2px; font-family: monospace; font-size: 10px; }
    .section-text hr { border: none; border-top: 1px solid #e2e8f0; margin: 6px 0; }
    .section-list { padding-left: 16px; font-size: 11px; color: #1e293b; line-height: 1.55; }
    .section-list li { margin-bottom: 2px; }
    .images-sidebar {
      display: flex;
      flex-direction: column;
      gap: ${selectedImages.length >= 6 ? "3px" : "5px"};
    }
    .images-sidebar figure {
      overflow: hidden;
      border-radius: 4px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .images-sidebar img {
      width: 100%;
      height: 31mm;
      object-fit: cover;
      display: block;
    }
    .images-sidebar figcaption {
      background: #f8fafc;
      padding: 2px 4px;
      text-align: center;
      font-size: 7.5px;
      font-weight: 600;
      color: #334155;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .images-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 8px; }
    .images-grid figure { overflow: hidden; border-radius: 6px; border: 1px solid #e2e8f0; }
    .images-grid img { width: 100%; aspect-ratio: 1; object-fit: cover; display: block; }
    .images-grid figcaption { background: #f8fafc; padding: 3px 4px; text-align: center; font-size: 8px; font-weight: 500; color: #475569; }
    .images-grid-title { font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.1em; color: #0f766e; margin-bottom: 6px; }

    /* 12 Images single-page A4 print grid: 3 images per row, 4 rows */
    .images-grid-12 {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 3.5mm;
      margin-top: 3mm;
      page-break-inside: avoid;
    }
    .images-grid-12 figure {
      overflow: hidden;
      border-radius: 5px;
      border: 1px solid #94a3b8;
      background: #0f172a;
      page-break-inside: avoid;
      break-inside: avoid;
      box-shadow: 0 1px 2px rgba(0,0,0,0.06);
    }
    .images-grid-12 img {
      width: 100%;
      height: 58mm;
      object-fit: cover;
      display: block;
    }
    .images-grid-12 figcaption {
      background: #f8fafc;
      padding: 2px 4px;
      text-align: center;
      font-size: 8px;
      font-weight: 700;
      color: #0f172a;
      border-top: 1px solid #cbd5e1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      height: 3.5mm;
      line-height: 3.5mm;
    }

    /* 15 Images single-page A4 print grid: 3 images per row, 5 rows */
    .images-grid-15 {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 2.5mm;
      margin-top: 2mm;
      page-break-inside: avoid;
    }
    .images-grid-15 figure {
      overflow: hidden;
      border-radius: 4px;
      border: 1px solid #94a3b8;
      background: #0f172a;
      page-break-inside: avoid;
      break-inside: avoid;
      box-shadow: 0 1px 2px rgba(0,0,0,0.06);
    }
    .images-grid-15 img {
      width: 100%;
      height: 46mm;
      object-fit: cover;
      display: block;
    }
    .images-grid-15 figcaption {
      background: #f8fafc;
      padding: 1.5px 3px;
      text-align: center;
      font-size: 7.5px;
      font-weight: 700;
      color: #0f172a;
      border-top: 1px solid #cbd5e1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      height: 3mm;
      line-height: 3mm;
    }

    .print-footer { 
      margin-top: 24px; 
      padding-top: 12px; 
      border-top: 1px solid #e2e8f0; 
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
    }
    .signature-block { display: flex; justify-content: flex-start; }
    .signature-line {
      width: 220px;
      border-top: 2px solid #0f172a;
      padding-top: 8px;
      text-align: center;
    }
    .doctor-name-print {
      font-size: 15px;
      font-weight: 800;
      color: #0f172a;
      letter-spacing: 0.02em;
      margin-bottom: 2px;
    }
    .signature-label {
      font-size: 9.5px;
      font-weight: 500;
      color: #64748b;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .footer-text { 
      font-size: 9px; 
      color: #64748b; 
      text-align: right; 
      max-width: 60%;
      word-break: break-word;
    }

    @media print {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
      color-adjust: exact !important;
      .no-print {
        display: none !important;
      }
      body {
        padding: ${isImagesOnlyMode ? "3mm 6mm" : "10mm 14mm"} !important;
      }
      html, body {
        ${isImagesOnlyMode || selectedImages.length >= 6 ? "height: 100%; overflow: hidden; page-break-inside: avoid;" : ""}
      }
      .images-grid-15, .images-grid-15 figure, .images-grid-12, .images-grid-12 figure, .images-sidebar, .images-sidebar figure {
        page-break-inside: avoid !important;
        break-inside: avoid !important;
      }
    }
  </style>
</head>
<body>
  ${printContent}
  <script>
    window.addEventListener('load', function() {
      var imgs = Array.from(document.images || []);
      var pending = imgs.filter(function(img) { return !img.complete; });
      function doPrint() {
        setTimeout(function() {
          try {
            window.print();
          } catch (err) {
            console.error(err);
          }
        }, 300);
      }
      if (pending.length === 0) {
        doPrint();
      } else {
        var remaining = pending.length;
        var finished = false;
        function checkDone() {
          remaining--;
          if (remaining <= 0 && !finished) {
            finished = true;
            doPrint();
          }
        }
        pending.forEach(function(img) {
          img.addEventListener('load', checkDone);
          img.addEventListener('error', checkDone);
        });
        setTimeout(function() {
          if (!finished) {
            finished = true;
            doPrint();
          }
        }, 5000);
      }
    });
  </script>
</body>
</html>`;

    try {
      const blob = new Blob([htmlDocument], {
        type: "text/html;charset=utf-8",
      });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
      toast.success(
        "Print report opened in a new tab. You can continue working in this window.",
      );
    } catch (err) {
      console.error(err);
      toast.error(t.printPreview.unavailable);
    }
  };

  if (!liveReport) {
    return (
      <EmptyState
        icon={<Printer className="h-8 w-8" />}
        title={t.printPreview.unavailable}
        description={t.printPreview.unavailableDesc}
      />
    );
  }

  const modeCards: Array<{
    mode: PrintMode;
    title: string;
    desc: string;
    icon: "file" | "image";
  }> = [
    {
      mode: "report-5",
      title: t.printPreview.report5Images,
      desc: t.printPreview.report5ImagesDesc,
      icon: "file",
    },
    {
      mode: "report-6",
      title: t.printPreview.report6Images,
      desc: t.printPreview.report6ImagesDesc,
      icon: "file",
    },
    {
      mode: "images-only",
      title: t.printPreview.imagesOnly12,
      desc: t.printPreview.imagesOnly12Desc,
      icon: "image",
    },
    {
      mode: "images-15",
      title: (t.printPreview as any).imagesOnly15 || "Images Only (15 Images)",
      desc:
        (t.printPreview as any).imagesOnly15Desc ||
        "15 images across 5 rows (3 per row) on single A4",
      icon: "image",
    },
  ];

  return (
    <div className="space-y-6">
      {/* Print Options Panel */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <Printer className="h-5 w-5 text-primary" />
              {t.printPreview.title}
            </CardTitle>
            {savingPrintMeta ? (
              <span className="text-xs font-medium text-muted-foreground">
                Saving to system...
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Saved to server (shared with all PCs)
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Mode Selection — All 4 Print Layouts with Saved & Printed Badges */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {modeCards.map((card) => {
              const printedInfo = getPrintedDocumentForMode(liveReport, card.mode);
              const savedCount =
                card.mode === printMode
                  ? selectedIds.length
                  : (selectionsByModeRef.current[card.mode]?.length ??
                    serverSelections[card.mode]?.length ??
                    0);
              const isActive = printMode === card.mode;
              return (
                <button
                  key={card.mode}
                  type="button"
                  onClick={() => handleModeChange(card.mode)}
                  className={`flex flex-col justify-between gap-2.5 rounded-xl border-2 p-3.5 text-left transition ${
                    isActive
                      ? "border-primary bg-primary/5 shadow-xs"
                      : "border-card-border hover:border-primary/50"
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      {card.icon === "file" ? (
                        <FileText className="h-4.5 w-4.5" />
                      ) : (
                        <ImageIcon className="h-4.5 w-4.5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-foreground text-sm">
                        {card.title}
                      </p>
                      <p className="text-xs text-muted-foreground line-clamp-2">
                        {card.desc}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-card-border/60">
                    {printedInfo ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-400"
                        title={`Last printed ${formatDateTime(printedInfo.printedAt)}${printedInfo.printedBy ? ` by ${printedInfo.printedBy}` : ""}`}
                      >
                        <CheckCircle2 className="h-3 w-3" />
                        Printed{printedInfo.printCount > 1 ? ` ×${printedInfo.printCount}` : ""}
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                        Not printed
                      </span>
                    )}
                    {savedCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">
                        {savedCount}/{getModeLimit(card.mode)} imgs
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Printed Documents History Bar — shows which of the 4 documents had Print clicked */}
          {printedDocuments.length > 0 && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Printed Documents History ({printedDocuments.length} of 4 layouts printed)
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {PRINT_MODES.map((m) => {
                  const doc = printedDocuments.find((d) => d.mode === m);
                  if (!doc) return null;
                  const active = printMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => handleModeChange(m)}
                      className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs transition ${
                        active
                          ? "border-emerald-600 bg-emerald-600 text-white shadow-xs"
                          : "border-emerald-500/30 bg-card text-foreground hover:border-emerald-500"
                      }`}
                    >
                      <Printer className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-semibold">{PRINT_MODE_SHORT_LABELS[m]}</span>
                      <span className={active ? "text-white/90" : "text-muted-foreground"}>
                        ({doc.selectedImages.length} imgs · ×{doc.printCount})
                      </span>
                      <span className={`hidden sm:inline-flex items-center gap-1 ${active ? "text-white/85" : "text-muted-foreground"}`}>
                        <Clock className="h-3 w-3" />
                        {formatDateTime(doc.printedAt, "MMM d, p")}
                      </span>
                      {doc.printedBy && (
                        <span className={`hidden md:inline-flex items-center gap-1 ${active ? "text-white/85" : "text-muted-foreground"}`}>
                          <User className="h-3 w-3" />
                          {doc.printedBy}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Image Selection — Collapsible with Sticky Floating Counter */}
          <div className="space-y-3">
            {/* Sticky Floating Status Bar for Image Selection */}
            <div className="sticky top-2 z-30 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-primary/30 bg-card/95 p-3.5 shadow-lg backdrop-blur-md transition-all">
              <div className="flex items-center gap-3">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold transition-transform ${selectedIds.length === maxImages
                    ? "bg-amber-500/20 text-amber-600 dark:text-amber-400 scale-105 ring-2 ring-amber-500/30"
                    : "bg-primary/15 text-primary"
                    }`}
                >
                  {selectedIds.length}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">
                      {selectedIds.length} / {maxImages} Images Selected
                    </span>
                    {selectionRemembered && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                        <BookmarkCheck className="h-3 w-3" />
                        {t.printPreview.remembered}
                      </span>
                    )}
                    {selectedIds.length === maxImages && (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                        Max reached
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {selectionRemembered
                      ? t.printPreview.rememberedDesc
                      : printMode === "report-5"
                      ? "Selected 5 images appear in the right column beside the text"
                      : printMode === "report-6"
                        ? "Selected 6 images appear in the right column beside the text"
                        : printMode === "images-15"
                          ? "15 images: 5 rows of 3 images on single A4 page layout"
                          : "12 images: single A4 page layout (header patient info & footer automatically hidden)"}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleSelectFirst}
                  disabled={imageMedia.length === 0}
                  className="h-8 text-xs"
                >
                  Select First {maxImages}
                </Button>
                {selectedIds.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleClearAll}
                    className="h-8 text-xs text-rose-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/20"
                  >
                    {t.printPreview.clearAll}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setImagesCollapsed((v) => !v)}
                  className="h-8 text-xs"
                >
                  {imagesCollapsed ? "Show Images" : "Hide Images"}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  onClick={handlePrint}
                  className="h-8 text-xs gap-1.5 shadow-sm"
                >
                  <Printer className="h-3.5 w-3.5" />
                  Print ({selectedIds.length})
                </Button>
              </div>
            </div>

            {!imagesCollapsed &&
              (imageMedia.length === 0 ? (
                <p className="rounded-xl border border-dashed border-card-border p-4 text-sm text-muted-foreground">
                  {t.printPreview.noImages}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {imageMedia.map((item) => {
                    const printIdx = selectedImages.findIndex(
                      (image) => image.id === item.id,
                    );
                    const checked = printIdx !== -1;
                    return (
                      <div
                        key={item.id}
                        onClick={() => toggleImage(item.id)}
                        className={`group relative cursor-pointer overflow-hidden rounded-xl border-2 transition ${checked
                          ? "border-primary ring-2 ring-primary/25 bg-primary/5 shadow-xs"
                          : "border-card-border hover:border-primary/50 hover:shadow-xs"
                          }`}
                      >
                        {/* Numbered order badge for selected images */}
                        {checked && (
                          <div className="absolute right-2 top-2 z-10 flex h-6 min-w-[24px] items-center justify-center rounded-full bg-primary px-1.5 text-xs font-bold text-primary-foreground shadow-md animate-in zoom-in-75 duration-150">
                            #{printIdx + 1}
                          </div>
                        )}
                        <div className="absolute left-2 top-2 z-10">
                          <Checkbox
                            checked={checked}
                            className="pointer-events-none data-[state=checked]:bg-primary"
                          />
                        </div>
                        <div className="aspect-video w-full overflow-hidden bg-muted">
                          <img
                            src={item.dataUrl}
                            alt={item.label || item.filename}
                            className="h-full w-full object-cover transition-transform group-hover:scale-105 duration-200"
                            loading="lazy"
                          />
                        </div>
                        <div className="p-2 flex items-center justify-between gap-2">
                          <p className="truncate text-xs font-medium text-foreground">
                            {getPrintableMediaLabel(item) || displayMediaLabel(item)}
                          </p>
                          {checked && (
                            <span className="text-[10px] text-primary font-bold">
                              Selected
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
          </div>

          <div className="flex justify-end border-t border-card-border pt-4">
            <Button onClick={handlePrint} size="lg" className="gap-2 shadow-sm">
              <Printer className="h-4 w-4" /> {t.printPreview.printReport} (
              {selectedIds.length}{" "}
              {selectedIds.length === 1 ? "image" : "images"})
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* A4 Preview (visible on screen, also used as print source) */}
      <div
        className={`print-page mx-auto ${isImagesOnlyMode ? "print-page-images-only" : ""}`}
        ref={printRef}
        style={isImagesOnlyMode ? { padding: "4mm 6mm" } : undefined}
      >
        {/* Page Header */}
        <div
          className="print-header"
          style={{
            paddingBottom: isImagesOnlyMode ? "4px" : "12px",
            borderBottom: isImagesOnlyMode ? "2px solid #0f766e" : "2.5px solid #0f766e",
            marginBottom: isImagesOnlyMode ? "4px" : "14px",
          }}
        >
          <div
            className="header-row"
            style={{
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: "16px",
            }}
          >
            <div
              className="hospital-info"
              style={{ display: "flex", alignItems: "center", gap: "12px" }}
            >
              {settings.hospitalLogo ? (
                <div
                  className="hospital-logo"
                  style={
                    isImagesOnlyMode
                      ? { width: "36px", height: "36px" }
                      : undefined
                  }
                >
                  <img
                    src={settings.hospitalLogo}
                    alt="Logo"
                    width={isImagesOnlyMode ? "36px" : "70px"}
                    height={isImagesOnlyMode ? "36px" : "70px"}
                  />
                </div>
              ) : (
                <div className="hospital-logo">🏥</div>
              )}
              <div>
                <div
                  className="hospital-name"
                  style={{
                    fontSize: isImagesOnlyMode ? "15px" : "17.5px",
                    fontWeight: 800,
                  }}
                >
                  {settings.hospitalName}
                </div>
                <div
                  className="hospital-dept"
                  style={{ fontSize: "12px", color: "#475569" }}
                >
                  {settings.departmentName}
                </div>
                <div
                  className="hospital-addr"
                  style={{ fontSize: "10.5px", color: "#64748b" }}
                >
                  {settings.address} · {settings.phone}
                </div>
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div className="report-title">
                <img
                  src={REPORT_HEADER_IMAGE}
                  alt={t.printPreview.endoscopyReport}
                  style={{
                    height: isImagesOnlyMode ? "30px" : "40px",
                    objectFit: "contain",
                    display: "inline-block",
                  }}
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).src = "/image/image.png";
                  }}
                />
              </div>
            </div>
          </div>

          {/* Patient Info Bar — for reports with text */}
          {!isImagesOnlyMode && (
            <div
              className="patient-bar"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, 1fr)",
                gap: "8px 12px",
                marginTop: "12px",
                padding: "10px 14px",
                border: "1px solid #cbd5e1",
                borderRadius: "8px",
                background: "#f8fafc",
              }}
            >
              <InfoCell label="Patient" value={patient.fullName} />
              <InfoCell label="Code" value={patient.patientCode} />
              <InfoCell
                label="Age / Gender"
                value={`${patient.age} years / ${patient.gender}${formatDateOfBirth(patient.dateOfBirth) ? ` · ${formatDateOfBirth(patient.dateOfBirth)}` : ""}`}
              />
              <InfoCell
                label="Date"
                value={formatDateTime(session.scheduledAt)}
              />
              <InfoCell
                label="Procedure"
                value={getProcedureLabel(session.procedureType)}
              />
              <InfoCell
                label="Doctor"
                value={report?.doctorName || session.doctorName || "—"}
              />
              <InfoCell
                label="Anesthesia"
                value={formatSedation(session.sedation)}
              />
              <InfoCell
                label="Referred Doctor"
                value={patient.referredBy || "—"}
              />
            </div>
          )}

          {/* Compact Patient & Doctor Strip for 12/15 Images Mode */}
          {isImagesOnlyMode && (
            <div
              className="images-mode-patient-strip"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "8px",
                marginTop: "4px",
                padding: "4px 10px",
                borderRadius: "4px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                fontSize: "10px",
                color: "#475569",
              }}
            >
              <div>
                <strong style={{ color: "#0f172a" }}>Patient:</strong>{" "}
                {patient.fullName}{" "}
                <span style={{ color: "#94a3b8" }}>({patient.patientCode})</span>
              </div>
              <div>
                <strong style={{ color: "#0f172a" }}>Procedure:</strong>{" "}
                {getProcedureLabel(session.procedureType)}
              </div>
              <div>
                <strong style={{ color: "#0f172a" }}>Doctor:</strong>{" "}
                {report?.doctorName || session.doctorName || "—"}
              </div>
              <div>
                <strong style={{ color: "#0f172a" }}>Anesthesia:</strong>{" "}
                {formatSedation(session.sedation)}
              </div>
              <div>
                <strong style={{ color: "#0f172a" }}>Referred:</strong>{" "}
                {patient.referredBy || "—"}
              </div>
              <div>
                <strong style={{ color: "#0f172a" }}>Date:</strong>{" "}
                {formatDateTime(session.scheduledAt)}
              </div>
            </div>
          )}
        </div>

        {/* Content Area */}
        {isReportWithImages ? (
          <div
            className="body-with-images"
            style={{
              display: "grid",
              gridTemplateColumns:
                selectedImages.length > 0 ? "1fr 188px" : "1fr",
              gap: "14px",
            }}
          >
            {/* Left: Report Content */}
            <div className="print-content">
              {liveReport.freeReportHtml ? (
                <div
                  className="section-text tiptap-display"
                  dangerouslySetInnerHTML={{ __html: liveReport.freeReportHtml }}
                />
              ) : (
                <>
                  {validSections.map((section, idx) => {
                    const titleCol = section.titleColor || "#0f172a";
                    const borderCol = section.titleColor || "#0f766e";
                    return (
                      <div
                        key={section.title}
                        className="section"
                        style={{
                          marginTop: idx === 0 ? "4px" : "14px",
                          marginBottom: "8px",
                        }}
                      >
                        <div
                          className="section-title"
                          style={{
                            fontSize: "11.5px",
                            fontWeight: 800,
                            textTransform: "uppercase",
                            letterSpacing: "0.08em",
                            color: titleCol,
                            marginBottom: "4px",
                            paddingBottom: "2px",
                            borderBottom: `2px solid ${borderCol}`,
                            display: "inline-block",
                          }}
                        >
                          {section.title}
                        </div>
                        <div
                          className="section-text tiptap-display"
                          style={{
                            fontSize: "11px",
                            color: "#1e293b",
                            lineHeight: 1.55,
                          }}
                          dangerouslySetInnerHTML={{
                            __html: section.content || "",
                          }}
                        />
                      </div>
                    );
                  })}

                  {validDiagnoses.length > 0 && (
                    <div
                      className="section"
                      style={{ marginTop: "14px", marginBottom: "8px" }}
                    >
                      <div
                        className="section-title"
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 800,
                          textTransform: "uppercase",
                          letterSpacing: "0.08em",
                          color: "#0f172a",
                          marginBottom: "4px",
                          paddingBottom: "2px",
                          borderBottom: "2px solid #0f766e",
                          display: "inline-block",
                        }}
                      >
                        Diagnosis
                      </div>
                      <ol
                        className="section-list"
                        style={{
                          paddingLeft: "16px",
                          fontSize: "11px",
                          color: "#1e293b",
                          lineHeight: 1.55,
                        }}
                      >
                        {validDiagnoses.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ol>
                    </div>
                  )}

                  {validRecs.length > 0 && (
                    <div
                      className="section"
                      style={{ marginTop: "14px", marginBottom: "8px" }}
                    >
                      <div
                        className="section-title"
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 800,
                          textTransform: "uppercase",
                          letterSpacing: "0.08em",
                          color: "#0f172a",
                          marginBottom: "4px",
                          paddingBottom: "2px",
                          borderBottom: "2px solid #0f766e",
                          display: "inline-block",
                        }}
                      >
                        Recommendations
                      </div>
                      <ol
                        className="section-list"
                        style={{
                          paddingLeft: "16px",
                          fontSize: "11px",
                          color: "#1e293b",
                          lineHeight: 1.55,
                        }}
                      >
                        {validRecs.map((item, idx) => (
                          <li
                            key={idx}
                            style={{ marginBottom: "4px" }}
                            dangerouslySetInnerHTML={{ __html: item }}
                          />
                        ))}
                      </ol>
                    </div>
                  )}

                  {hasFollowUp && (
                    <div
                      className="section"
                      style={{ marginTop: "14px", marginBottom: "8px" }}
                    >
                      <div
                        className="section-title"
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 800,
                          textTransform: "uppercase",
                          letterSpacing: "0.08em",
                          color: "#0f172a",
                          marginBottom: "4px",
                          paddingBottom: "2px",
                          borderBottom: "2px solid #0f766e",
                          display: "inline-block",
                        }}
                      >
                        Follow-up
                      </div>
                      <div
                        className="section-text tiptap-display"
                        style={{
                          fontSize: "11px",
                          color: "#1e293b",
                          lineHeight: 1.55,
                        }}
                        dangerouslySetInnerHTML={{ __html: liveReport.followUp! }}
                      />
                    </div>
                  )}

                  {hasBiopsy && (
                    <div
                      className="section"
                      style={{ marginTop: "14px", marginBottom: "8px" }}
                    >
                      <div
                        className="section-title"
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 800,
                          textTransform: "uppercase",
                          letterSpacing: "0.08em",
                          color: "#0f172a",
                          marginBottom: "4px",
                          paddingBottom: "2px",
                          borderBottom: "2px solid #0f766e",
                          display: "inline-block",
                        }}
                      >
                        Biopsy
                      </div>
                      <div
                        className="section-text"
                        style={{
                          fontSize: "11px",
                          color: "#1e293b",
                          lineHeight: 1.55,
                        }}
                      >
                        Taken from{" "}
                        <strong>
                          {liveReport.biopsyLocation || "unspecified"}
                        </strong>
                        {liveReport.biopsySentTo
                          ? `, sent to ${liveReport.biopsySentTo}`
                          : ""}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Right: Images Column */}
            {selectedImages.length > 0 && (
              <div
                className="images-sidebar"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: selectedImages.length >= 6 ? "3px" : "5px",
                }}
              >
                {selectedImages.map((item) => (
                  <figure
                    key={item.id}
                    style={{
                      overflow: "hidden",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                    }}
                  >
                    <img
                      src={item.dataUrl}
                      alt={getPrintableMediaLabel(item) || item.filename}
                      style={{
                        width: "100%",
                        height: getPrintableMediaLabel(item) ? "31mm" : "34mm",
                        objectFit: "cover",
                        display: "block",
                      }}
                    />
                    {getPrintableMediaLabel(item) ? (
                    <figcaption
                      style={{
                        background: "#f8fafc",
                        padding: "2px 4px",
                        textAlign: "center",
                        fontSize: "7.5px",
                        fontWeight: 600,
                        color: "#334155",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {getPrintableMediaLabel(item)}
                    </figcaption>
                    ) : null}
                  </figure>
                ))}
              </div>
            )}
          </div>
        ) : (
          /* Images Only Mode */
          <div className="body-images-only">
            {is15Images ? (
              /* 15 Images single-page A4 layout: 3 columns x 5 rows */
              <div
                className="images-grid-15"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 1fr)",
                  gap: "2.5mm",
                  marginTop: "2mm",
                }}
              >
                {selectedImages.map((item) => (
                  <figure
                    key={item.id}
                    style={{
                      overflow: "hidden",
                      borderRadius: "4px",
                      border: "1px solid #94a3b8",
                      background: "#0f172a",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
                    }}
                  >
                    <img
                      src={item.dataUrl}
                      alt={getPrintableMediaLabel(item) || item.filename}
                      style={{
                        width: "100%",
                        height: getPrintableMediaLabel(item) ? "46mm" : "49mm",
                        objectFit: "cover",
                        display: "block",
                      }}
                    />
                    {getPrintableMediaLabel(item) ? (
                    <figcaption
                      style={{
                        background: "#f8fafc",
                        padding: "1.5px 3px",
                        textAlign: "center",
                        fontSize: "7.5px",
                        fontWeight: 700,
                        color: "#0f172a",
                        borderTop: "1px solid #cbd5e1",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        height: "3mm",
                        lineHeight: "3mm",
                      }}
                    >
                      {getPrintableMediaLabel(item)}
                    </figcaption>
                    ) : null}
                  </figure>
                ))}
              </div>
            ) : is12Images ? (
              /* 12 Images single-page A4 layout: 3 columns x 4 rows */
              <div
                className="images-grid-12"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 1fr)",
                  gap: "3.5mm",
                  marginTop: "3mm",
                }}
              >
                {selectedImages.map((item) => (
                  <figure
                    key={item.id}
                    style={{
                      overflow: "hidden",
                      borderRadius: "5px",
                      border: "1px solid #94a3b8",
                      background: "#0f172a",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
                    }}
                  >
                    <img
                      src={item.dataUrl}
                      alt={getPrintableMediaLabel(item) || item.filename}
                      style={{
                        width: "100%",
                        height: getPrintableMediaLabel(item) ? "58mm" : "61.5mm",
                        objectFit: "cover",
                        display: "block",
                      }}
                    />
                    {getPrintableMediaLabel(item) ? (
                    <figcaption
                      style={{
                        background: "#f8fafc",
                        padding: "2px 4px",
                        textAlign: "center",
                        fontSize: "8px",
                        fontWeight: 700,
                        color: "#0f172a",
                        borderTop: "1px solid #cbd5e1",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        height: "3.5mm",
                        lineHeight: "3.5mm",
                      }}
                    >
                      {getPrintableMediaLabel(item)}
                    </figcaption>
                    ) : null}
                  </figure>
                ))}
              </div>
            ) : (
              /* 3-column grid for < 12 images */
              <div>
                <div
                  className="images-grid-title"
                  style={{
                    fontSize: "10px",
                    fontWeight: 800,
                    textTransform: "uppercase",
                    letterSpacing: "0.1em",
                    color: "#0f766e",
                    marginBottom: "8px",
                  }}
                >
                  {t.printPreview.procedureImages}
                </div>
                <div
                  className="images-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, 1fr)",
                    gap: "8px",
                  }}
                >
                  {selectedImages.map((item) => (
                    <figure
                      key={item.id}
                      style={{
                        overflow: "hidden",
                        borderRadius: "6px",
                        border: "1px solid #e2e8f0",
                      }}
                    >
                      <img
                        src={item.dataUrl}
                        alt={getPrintableMediaLabel(item) || item.filename}
                        style={{
                          width: "100%",
                          aspectRatio: "1",
                          objectFit: "cover",
                          display: "block",
                        }}
                      />
                      {getPrintableMediaLabel(item) ? (
                      <figcaption
                        style={{
                          background: "#f8fafc",
                          padding: "3px 4px",
                          textAlign: "center",
                          fontSize: "8px",
                          fontWeight: 500,
                          color: "#475569",
                        }}
                      >
                        {getPrintableMediaLabel(item)}
                      </figcaption>
                      ) : null}
                    </figure>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer — removed on images-only selection */}
        {!isImagesOnlyMode && (
          <div
            className="print-footer"
            style={{
              marginTop: "24px",
              paddingTop: "12px",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "space-between",
              gap: "16px",
            }}
          >
            {/* Left: Doctor Name and Signature */}
            <div
              className="signature-block"
              style={{
                display: "flex",
                justifyContent: "flex-start",
              }}
            >
              <div
                className="signature-line"
                style={{
                  width: "220px",
                  borderTop: "2px solid #0f172a",
                  paddingTop: "8px",
                  textAlign: "center",
                }}
              >
                <div
                  className="doctor-name-print"
                  style={{
                    fontSize: "15px",
                    fontWeight: 800,
                    color: "#0f172a",
                    letterSpacing: "0.02em",
                    marginBottom: "2px",
                  }}
                >
                  {liveReport.doctorName}
                </div>
                <span
                  className="signature-label"
                  style={{
                    fontSize: "9.5px",
                    fontWeight: 500,
                    color: "#64748b",
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  {t.printPreview.signature}
                </span>
              </div>
            </div>

            {/* Right: Footer Setting */}
            <div
              className="footer-text"
              style={{
                fontSize: "9px",
                color: "#64748b",
                textAlign: "right",
                maxWidth: "60%",
                wordBreak: "break-word",
              }}
            >
              {settings.reportFooter}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function InfoCell({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div
        className="info-cell-label"
        style={{
          fontSize: "10px",
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: "0.05em",
          color: "#64748b",
          marginBottom: "2px",
        }}
      >
        {label}
      </div>
      <div
        className="info-cell-value"
        style={{ fontSize: "12.5px", fontWeight: 600, color: "#0f172a" }}
      >
        {value}
      </div>
    </div>
  );
}
