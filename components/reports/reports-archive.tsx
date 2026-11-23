'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { CheckCircle2, Download, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectItem } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState } from '@/components/shared/empty-state';
import { PageHeader } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { useAppState } from '@/components/app-provider';
import { exportAllData, getPatients, getReports, getSessions } from '@/lib/queries';
import { downloadJson, formatDateTime, getProcedureLabel, isSameProcedureType } from '@/lib/utils';
import { PRINT_MODE_SHORT_LABELS } from '@/lib/print-selection';
import { useLocale } from '@/hooks/use-locale';
import { Patient, ProcedureSession, Report } from '@/lib/types';

interface ArchivedReportRow {
  report: Report;
  session: ProcedureSession;
  patient: Patient;
}

export function ReportsArchive() {
  const { t } = useLocale();
  const { dataVersion, settings } = useAppState();
  const [search, setSearch] = useState('');
  const [doctor, setDoctor] = useState('all');
  const [procedure, setProcedure] = useState('all');
  const [status, setStatus] = useState<'all' | 'draft' | 'final'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // O(N) join of EVERY report (supports multiple reports per session!)
  const rows = useMemo<ArchivedReportRow[]>(() => {
    void dataVersion;
    const patientsById = new Map(getPatients().map((p) => [p.id, p]));
    const sessionsById = new Map(getSessions().map((s) => [s.id, s]));
    const reports = getReports();

    const list: ArchivedReportRow[] = [];
    for (const report of reports) {
      const session = sessionsById.get(report.sessionId);
      if (!session) continue;
      const patient = patientsById.get(session.patientId);
      if (!patient) continue;
      list.push({ report, session, patient });
    }
    list.sort(
      (a, b) =>
        new Date(b.report.updatedAt || b.session.scheduledAt).getTime() -
        new Date(a.report.updatedAt || a.session.scheduledAt).getTime(),
    );
    return list;
  }, [dataVersion]);

  const filtered = useMemo(() => {
    const term = search.toLowerCase().trim();
    return rows.filter((item) => {
      const diagnosisText = item.report.diagnosis.join(' ').toLowerCase();
      const matchesSearch =
        !term ||
        item.patient.fullName.toLowerCase().includes(term) ||
        item.patient.patientCode.toLowerCase().includes(term) ||
        diagnosisText.includes(term);
      const matchesDoctor =
        doctor === 'all' || item.report.doctorName === doctor || item.session.doctorName === doctor;
      const matchesProcedure =
        procedure === 'all' ||
        isSameProcedureType(item.session.procedureType, procedure, settings?.procedures);
      const matchesStatus = status === 'all' || item.report.status === status;
      const date = new Date(item.session.scheduledAt);
      const matchesFrom = !fromDate || date >= new Date(fromDate);
      const matchesTo = !toDate || date <= new Date(`${toDate}T23:59:59`);
      return matchesSearch && matchesDoctor && matchesProcedure && matchesStatus && matchesFrom && matchesTo;
    });
  }, [doctor, fromDate, procedure, rows, search, settings?.procedures, status, toDate]);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t.reports.eyebrow}
        title={t.reports.title}
        description={t.reports.description}
        actions={
          <Button variant="outline" onClick={async () => downloadJson('endo-backup.json', await exportAllData())}>
            <Download className="h-4 w-4" /> {t.reports.exportJson}
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>{t.reports.filters}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2 xl:grid-cols-6">
          <div className="space-y-2 xl:col-span-2">
            <Label>{t.common.search}</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="ps-9"
                placeholder={t.reports.searchPlaceholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label>{t.dashboard.doctor}</Label>
            <Select value={doctor} onValueChange={setDoctor}>
              <SelectItem value="all">{t.reports.allDoctors}</SelectItem>
              {settings?.doctors.map((item) => (
                <SelectItem key={item} value={item}>
                  {item}
                </SelectItem>
              ))}
            </Select>
          </div>
          <div className="space-y-2">
            <Label>{t.dashboard.procedure}</Label>
            <Select value={procedure} onValueChange={setProcedure}>
              <SelectItem value="all">{t.reports.allProcedures}</SelectItem>
              {settings?.procedures.map((proc) => (
                <SelectItem key={proc.id} value={proc.id}>
                  {proc.label}
                </SelectItem>
              ))}
            </Select>
          </div>
          <div className="space-y-2">
            <Label>{t.common.status}</Label>
            <Select value={status} onValueChange={(value) => setStatus(value as typeof status)}>
              <SelectItem value="all">{t.common.all}</SelectItem>
              <SelectItem value="draft">{t.reports.draft}</SelectItem>
              <SelectItem value="final">{t.reports.final}</SelectItem>
            </Select>
          </div>
          <div className="space-y-2">
            <Label>{t.common.from}</Label>
            <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label>{t.common.to}</Label>
            <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            {t.reports.archivedReports} ({filtered.length})
          </CardTitle>
        </CardHeader>
        <CardContent>
          {filtered.length === 0 ? (
            <EmptyState
              icon={<Search className="h-8 w-8" />}
              title={t.reports.noReports}
              description={t.reports.noReportsDesc}
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.common.date}</TableHead>
                    <TableHead>{t.reports.patient}</TableHead>
                    <TableHead>{t.dashboard.procedure}</TableHead>
                    <TableHead>{t.dashboard.doctor}</TableHead>
                    <TableHead>{t.reports.diagnosis}</TableHead>
                    <TableHead>{t.common.status}</TableHead>
                    <TableHead>Printed</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map(({ report, session, patient }) => {
                    const printedDocs = report.printedDocuments ?? [];
                    return (
                      <TableRow key={report.id}>
                        <TableCell className="whitespace-nowrap">
                          {formatDateTime(session.scheduledAt)}
                        </TableCell>
                        <TableCell className="font-medium">{patient.fullName}</TableCell>
                        <TableCell>{getProcedureLabel(session.procedureType)}</TableCell>
                        <TableCell>{report.doctorName || session.doctorName}</TableCell>
                        <TableCell>{report.diagnosis.join(', ') || '—'}</TableCell>
                        <TableCell>
                          <Badge variant={report.status === 'final' ? 'success' : 'warning'}>
                            {report.status}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          {printedDocs.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {printedDocs.map((doc) => (
                                <Link
                                  key={doc.mode}
                                  href={`/patients/${session.id}?tab=print&reportId=${encodeURIComponent(report.id)}&mode=${encodeURIComponent(doc.mode)}`}
                                  className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/20"
                                  title={`Printed ${doc.printCount}× · ${formatDateTime(doc.printedAt)}`}
                                >
                                  <CheckCircle2 className="h-3 w-3" />
                                  {PRINT_MODE_SHORT_LABELS[doc.mode]}
                                </Link>
                              ))}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <Link
                            href={`/patients/${session.id}?tab=report`}
                            className="text-sm font-medium text-primary hover:underline"
                          >
                            {t.reports.viewEdit}
                          </Link>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
