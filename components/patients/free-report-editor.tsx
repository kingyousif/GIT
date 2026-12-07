'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, Save, Printer, Check } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { RichTextEditor } from '@/components/ui/rich-text-editor';
import { useLocale } from '@/hooks/use-locale';
import { AppSettings, Patient, ProcedureSession, Report } from '@/lib/types';
import { saveReport } from '@/lib/queries';
import { saveReportSnapshot } from '@/lib/report-snapshot';

interface Props {
  patient: Patient;
  session: ProcedureSession;
  report?: Report | null;
  settings: AppSettings;
  onAfterSave?: (saved: Report) => void | Promise<void>;
  onOpenPrint?: (saved: Report) => void | Promise<void>;
}

export function FreeReportEditor({ patient, session, report, settings, onAfterSave, onOpenPrint }: Props) {
  const { t } = useLocale();
  // Initialize with existing report HTML immediately (fixes blank editor when editing existing free report)
  const [content, setContent] = useState<string>(() => report?.freeReportHtml || '<p></p>');
  const [fullscreen, setFullscreen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastAutoSavedAt, setLastAutoSavedAt] = useState<Date | null>(null);

  const persistedReportRef = useRef<Report | null>(report ?? null);
  const propReportIdRef = useRef<string | undefined>(report?.id);
  const savingPromiseRef = useRef<Promise<void> | null>(null);
  const lastSavedContentRef = useRef<string>(report?.freeReportHtml || '');
  const contentRef = useRef<string>(content);
  contentRef.current = content;

  // Sync only when parent explicitly switches to a genuinely different report
  useEffect(() => {
    const incomingId = report?.id;
    const prevPropId = propReportIdRef.current;
    propReportIdRef.current = incomingId;

    if (incomingId !== prevPropId && incomingId !== persistedReportRef.current?.id) {
      persistedReportRef.current = report ?? null;
      const nextHtml = report?.freeReportHtml || '<p></p>';
      setContent(nextHtml);
      contentRef.current = nextHtml;
      lastSavedContentRef.current = report?.freeReportHtml || '';
    } else if (report) {
      // Keep print selections / printed docs fresh on ref without resetting editor content
      persistedReportRef.current = {
        ...persistedReportRef.current,
        ...report,
      };
    }
  }, [report]);

  const handleSave = useCallback(
    async (status: 'draft' | 'final', openPrint = false, isAutoSave = false) => {
      // Prevent overlapping autosave & manual save races
      if (savingPromiseRef.current) {
        if (isAutoSave) return;
        await savingPromiseRef.current.catch(() => null);
      }

      const runSave = async () => {
        if (!isAutoSave) setSaving(true);
        const savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
        const htmlToSave = contentRef.current;

        try {
          const currentReport = persistedReportRef.current;
          const saved = await saveReport({
            id: currentReport?.id,
            createdAt: currentReport?.createdAt,
            sessionId: session.id,
            doctorName: currentReport?.doctorName || session.doctorName,
            templateUsed: currentReport?.templateUsed ?? report?.templateUsed,
            sections: currentReport?.sections || report?.sections || [{ title: 'Free Report', content: 'See free-form report.' }],
            diagnosis: currentReport?.diagnosis || report?.diagnosis || [],
            recommendations: currentReport?.recommendations || report?.recommendations || [],
            followUp: currentReport?.followUp ?? report?.followUp,
            biopsy: currentReport?.biopsy ?? report?.biopsy ?? false,
            biopsyLocation: currentReport?.biopsyLocation ?? report?.biopsyLocation,
            biopsySentTo: currentReport?.biopsySentTo ?? report?.biopsySentTo,
            status,
            freeReportHtml: htmlToSave,
            selectedImages: currentReport?.selectedImages || report?.selectedImages,
            printMode: currentReport?.printMode || report?.printMode,
            printSelections: currentReport?.printSelections || report?.printSelections,
            printedDocuments: currentReport?.printedDocuments || report?.printedDocuments,
          });

          persistedReportRef.current = saved;
          lastSavedContentRef.current = htmlToSave;

          saveReportSnapshot({ patient, session, report: saved, settings }).catch((snapshotError) => {
            console.error('Snapshot failed:', snapshotError);
          });

          if (isAutoSave) {
            setLastAutoSavedAt(new Date());
            return;
          }

          await onAfterSave?.(saved);
          if (openPrint) await onOpenPrint?.(saved);
          toast.success(status === 'final' ? t.reportBuilder.reportFinalized : t.reportBuilder.draftSaved);

          if (typeof window !== 'undefined' && Math.abs(window.scrollY - savedScrollY) > 5) {
            window.scrollTo({ top: savedScrollY, behavior: 'instant' as ScrollBehavior });
          }
        } catch (err) {
          console.error(err);
          if (!isAutoSave) {
            toast.error('Failed to save report.');
          }
        } finally {
          if (!isAutoSave) setSaving(false);
        }
      };

      const promise = runSave();
      savingPromiseRef.current = promise;
      try {
        await promise;
      } finally {
        if (savingPromiseRef.current === promise) {
          savingPromiseRef.current = null;
        }
      }
    },
    [onAfterSave, onOpenPrint, patient, report, session, settings, t.reportBuilder.draftSaved, t.reportBuilder.reportFinalized],
  );

  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  // Stable 30-second autosave interval (doesn't reset on every keystroke)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (persistedReportRef.current?.status === 'final' || report?.status === 'final') return;
      const current = contentRef.current;
      if (!current || current === '<p></p>' || current === lastSavedContentRef.current) return;
      void handleSaveRef.current('draft', false, true);
    }, 30000);

    return () => window.clearInterval(timer);
  }, [report?.status]);

  const isLocked = report?.status === 'final';

  const editorElement = (
    <RichTextEditor
      value={content}
      onChange={setContent}
      disabled={isLocked}
      minHeight={fullscreen ? 'calc(100vh - 140px)' : '500px'}
      placeholder={t.freeReport.placeholder}
    />
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle>{t.freeReport.title}</CardTitle>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setFullscreen(true)}>
                <Maximize2 className="h-4 w-4" /> {t.freeReport.fullscreen}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => (isLocked && report ? onOpenPrint?.(report) : handleSave('draft', true))}
                disabled={saving}
              >
                <Printer className="h-4 w-4" /> {t.reportBuilder.printReport}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {editorElement}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button onClick={() => handleSave('draft')} disabled={saving || isLocked}>
              <Save className="h-4 w-4" /> {t.reportBuilder.saveDraft}
            </Button>
            <Button variant="outline" onClick={() => handleSave('final')} disabled={saving || isLocked}>
              {t.reportBuilder.finalizeReport}
            </Button>
            {lastAutoSavedAt && (
              <span className="text-xs text-muted-foreground flex items-center gap-1.5 ml-auto">
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                Draft autosaved ({lastAutoSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Fullscreen Modal */}
      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogContent className="h-[95vh] max-w-[95vw] flex flex-col p-4">
          <div className="flex items-center justify-between border-b border-card-border pb-3">
            <h2 className="text-lg font-semibold text-foreground">{t.freeReport.title} — {patient.fullName}</h2>
            <div className="flex items-center gap-2">
              {lastAutoSavedAt && (
                <span className="text-xs text-muted-foreground flex items-center gap-1 mr-2">
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                  Autosaved
                </span>
              )}
              <Button size="sm" onClick={() => handleSave('draft')} disabled={saving || isLocked}>
                <Save className="h-4 w-4" /> {t.reportBuilder.saveDraft}
              </Button>
              <Button size="sm" variant="outline" onClick={() => handleSave('final')} disabled={saving || isLocked}>
                {t.reportBuilder.finalizeReport}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setFullscreen(false)}>
                <Minimize2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <div className="flex-1 overflow-hidden">
            <RichTextEditor
              value={content}
              onChange={setContent}
              disabled={isLocked}
              minHeight="calc(95vh - 120px)"
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
