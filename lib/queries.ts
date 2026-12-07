import { isSameMonth, parseISO } from 'date-fns';
import { STORAGE_KEYS, DEFAULT_SETTINGS, DEFAULT_TEMPLATES } from '@/lib/constants';
import {
  clearEndoStorage,
  getMediaStorageKey,
  getStorage,
  getStorageAsync,
  removeStorage,
  setStorage,
  setStorageCache,
} from '@/lib/storage';
import { apiFetch } from '@/lib/api-client';
import {
  addMediaItemAsync,
  clearAllMediaAsync,
  deleteMediaForSessionAsync,
  deleteMediaItemAsync,
  getAllMediaAsync,
  importMediaAsync,
  updateMediaItemAsync,
} from '@/lib/media-db';
import {
  AppBackup,
  AppSettings,
  MediaFile,
  Patient,
  PatientRegistrationFormValues,
  PatientSessionJoined,
  PrintMode,
  PrintedDocumentRecord,
  ProcedureSession,
  Report,
  ReportTemplate,
  Role,
} from '@/lib/types';
import { seedAppData } from '@/lib/seed';

function uuid() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function getPatients() {
  return getStorage<Patient[]>(STORAGE_KEYS.patients) ?? [];
}

export function getReports() {
  return getStorage<Report[]>(STORAGE_KEYS.reports) ?? [];
}

function buildReportsBySessionMap(): Map<string, Report[]> {
  const map = new Map<string, Report[]>();
  for (const report of getReports()) {
    const list = map.get(report.sessionId);
    if (list) list.push(report);
    else map.set(report.sessionId, [report]);
  }
  return map;
}

export function getSessions() {
  const sessions = getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? [];
  const reportsBySession = buildReportsBySessionMap();
  return sessions.map((session) => ({
    ...session,
    mediaFiles: session.mediaFiles ?? [],
    report: reportsBySession.get(session.id)?.[0],
  }));
}

export function getTemplates() {
  return getStorage<ReportTemplate[]>(STORAGE_KEYS.templates) ?? DEFAULT_TEMPLATES;
}

export function getSettings() {
  const stored = getStorage<AppSettings>(STORAGE_KEYS.settings);
  if (!stored) return DEFAULT_SETTINGS;
  if (!stored.procedures || stored.procedures.length === 0) {
    return { ...stored, procedures: DEFAULT_SETTINGS.procedures };
  }
  return stored;
}

export function getRole() {
  return getStorage<Role>(STORAGE_KEYS.role);
}

export function getMediaForSession(sessionId: string): MediaFile[] {
  return getStorage<MediaFile[]>(getMediaStorageKey(sessionId)) ?? [];
}

export function setRole(role: Role) {
  return setStorage(STORAGE_KEYS.role, role);
}

export function generatePatientCode() {
  const year = new Date().getFullYear();
  const currentYearPatients = getPatients().filter((patient) => patient.patientCode.includes(`ENT-${year}-`));
  const maxIndex = currentYearPatients.reduce((max, patient) => {
    const segment = Number(patient.patientCode.split('-').pop() ?? 0);
    return segment > max ? segment : max;
  }, 0);
  return `ENT-${year}-${String(maxIndex + 1).padStart(4, '0')}`;
}

async function persistCreatedPatient(patient: Patient) {
  const response = await apiFetch('/api/patients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patient),
  });
  if (response.ok) {
    setStorageCache(STORAGE_KEYS.patients, [...getPatients(), patient]);
    return;
  }
  await setStorage(STORAGE_KEYS.patients, [...getPatients(), patient]);
}

async function persistCreatedSession(session: ProcedureSession) {
  const payload = stripSessionRuntimeFields(session);
  const response = await apiFetch('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (response.ok) {
    setStorageCache(STORAGE_KEYS.sessions, [...getSessions().map(stripSessionRuntimeFields), payload]);
    return;
  }
  await setStorage(STORAGE_KEYS.sessions, [...getSessions().map(stripSessionRuntimeFields), payload]);
}

export async function createPatientWithSession(values: PatientRegistrationFormValues) {
  const patient: Patient = {
    id: uuid(),
    patientCode: values.patientCode,
    fullName: values.fullName,
    age: values.age,
    dateOfBirth: values.dateOfBirth || undefined,
    gender: values.gender,
    phone: values.phone,
    address: values.address,
    referredBy: values.referredBy,
    createdAt: new Date().toISOString(),
  };

  const session: ProcedureSession = {
    id: uuid(),
    patientId: patient.id,
    procedureType: values.procedureType,
    doctorName: values.doctorName,
    scheduledAt: new Date(values.scheduledAt).toISOString(),
    status: 'waiting',
    indication: values.indication,
    preparation: values.preparation,
    sedation: values.sedation,
    findings: '',
    mediaFiles: [],
    createdAt: new Date().toISOString(),
  };

  await persistCreatedPatient(patient);
  await persistCreatedSession(session);

  return { patient, session };
}

/**
 * Create a new procedure session for an existing patient (returning patient).
 */
export async function createSessionForExistingPatient(
  patientId: string,
  values: Omit<
    PatientRegistrationFormValues,
    'patientCode' | 'fullName' | 'age' | 'dateOfBirth' | 'gender' | 'phone' | 'address' | 'referredBy'
  >,
) {
  const patient = getPatientById(patientId);
  if (!patient) throw new Error('Patient not found.');

  const session: ProcedureSession = {
    id: uuid(),
    patientId: patient.id,
    procedureType: values.procedureType,
    doctorName: values.doctorName,
    scheduledAt: new Date(values.scheduledAt).toISOString(),
    status: 'waiting',
    indication: values.indication,
    preparation: values.preparation,
    sedation: values.sedation,
    findings: '',
    mediaFiles: [],
    createdAt: new Date().toISOString(),
  };

  await persistCreatedSession(session);

  return { patient, session };
}

export function getPatientByCode(code: string): Patient | null {
  const target = code.toLowerCase();
  return getPatients().find((p) => p.patientCode.toLowerCase() === target) ?? null;
}

function stripSessionRuntimeFields(session: ProcedureSession): ProcedureSession {
  return {
    ...session,
    mediaFiles: [],
    report: undefined,
  };
}

export async function updatePatient(patientId: string, updates: Partial<Patient>) {
  const next = getPatients().map((patient) => (patient.id === patientId ? { ...patient, ...updates } : patient));
  const patched = await apiFetch(`/api/patients/${encodeURIComponent(patientId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  if (patched.ok) {
    setStorageCache(STORAGE_KEYS.patients, next);
  } else {
    await setStorage(STORAGE_KEYS.patients, next);
  }
  return next.find((patient) => patient.id === patientId) ?? null;
}

export async function updateSession(sessionId: string, updates: Partial<ProcedureSession>) {
  const rawSessions = getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? [];
  const next = rawSessions.map((session) =>
    session.id === sessionId ? { ...session, ...updates } : session,
  );
  const stored = next.map(stripSessionRuntimeFields);

  // Send only the changed fields to PATCH so we never overwrite unrelated concurrent edits
  const patchPayload: Record<string, unknown> = { ...updates };
  delete patchPayload.mediaFiles;
  delete patchPayload.report;

  const patched = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patchPayload),
  });
  if (patched.ok) {
    setStorageCache(STORAGE_KEYS.sessions, stored);
  } else {
    await setStorage(STORAGE_KEYS.sessions, stored);
  }
  return getSessionById(sessionId);
}

export function getPatientById(patientId: string) {
  return getPatients().find((patient) => patient.id === patientId) ?? null;
}

export function getSessionById(sessionId: string) {
  return getSessions().find((session) => session.id === sessionId) ?? null;
}

export function getReportBySessionId(sessionId: string) {
  return getReports().find((report) => report.sessionId === sessionId) ?? null;
}

export function getSessionsForPatient(patientId: string) {
  return getSessions()
    .filter((session) => session.patientId === patientId)
    .sort((a, b) => new Date(b.scheduledAt).getTime() - new Date(a.scheduledAt).getTime());
}

export function getJoinedSessions(): PatientSessionJoined[] {
  const patientsById = new Map<string, Patient>();
  for (const patient of getPatients()) {
    patientsById.set(patient.id, patient);
  }

  const reportsBySession = buildReportsBySessionMap();
  const rawSessions = getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? [];

  const result: PatientSessionJoined[] = [];
  for (const session of rawSessions) {
    const patient = patientsById.get(session.patientId);
    if (!patient) continue;
    const report = reportsBySession.get(session.id)?.[0];
    result.push({
      patient,
      session: {
        ...session,
        mediaFiles: session.mediaFiles ?? [],
        report,
      },
      report,
      media: [],
    });
  }
  return result;
}

export function getJoinedSessionById(sessionId: string): PatientSessionJoined | null {
  const session = getSessionById(sessionId);
  if (!session) return null;
  const patient = getPatientById(session.patientId);
  if (!patient) return null;
  const report = getReportBySessionId(session.id) ?? undefined;
  return {
    patient,
    session,
    report,
    media: [],
  };
}

export async function ensureJoinedSession(sessionId: string, forceRefresh = false) {
  if (!forceRefresh) {
    const existing = getJoinedSessionById(sessionId);
    if (existing) return existing;
  }

  await Promise.all([
    getStorageAsync(STORAGE_KEYS.sessions),
    getStorageAsync(STORAGE_KEYS.patients),
    getStorageAsync(STORAGE_KEYS.reports),
  ]);
  const fromCache = getJoinedSessionById(sessionId);
  if (fromCache) return fromCache;

  const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
  if (!response.ok) return null;
  const session = (await response.json()) as ProcedureSession;
  const current = (getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? []).map(stripSessionRuntimeFields);
  if (!current.some((item) => item.id === session.id)) {
    setStorageCache(STORAGE_KEYS.sessions, [...current, stripSessionRuntimeFields(session)]);
  }
  if (session.patientId && !getPatientById(session.patientId)) {
    await getStorageAsync(STORAGE_KEYS.patients);
  }
  return getJoinedSessionById(sessionId);
}

export function saveMedia(sessionId: string, media: MediaFile[]) {
  void updateSession(sessionId, { mediaFiles: media.map((m) => ({ ...m, dataUrl: '' })) });
}

export function addMediaItem(
  sessionId: string,
  media: Omit<MediaFile, 'id' | 'capturedAt' | 'sessionId'> & Partial<Pick<MediaFile, 'id' | 'capturedAt'>>,
) {
  const nextItem: MediaFile = {
    id: media.id ?? uuid(),
    sessionId,
    capturedAt: media.capturedAt ?? new Date().toISOString(),
    label: media.label,
    annotations: media.annotations,
    dataUrl: media.dataUrl,
    filename: media.filename,
    source: media.source,
    type: media.type,
  };

  addMediaItemAsync(nextItem).catch(console.error);
  return nextItem;
}

export function updateMediaItem(sessionId: string, mediaId: string, updates: Partial<MediaFile>) {
  updateMediaItemAsync(mediaId, { ...updates, sessionId }).catch(console.error);
}

export function deleteMediaItem(sessionId: string, mediaId: string) {
  deleteMediaItemAsync(mediaId, sessionId).catch(console.error);
}

export function getReportsForSession(sessionId: string): Report[] {
  return getReports().filter((report) => report.sessionId === sessionId);
}

export async function deleteReport(reportId: string): Promise<void> {
  const response = await apiFetch(`/api/reports/${encodeURIComponent(reportId)}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Unable to delete report (${response.status}).`);
  }

  setStorageCache(
    STORAGE_KEYS.reports,
    getReports().filter((report) => report.id !== reportId),
  );
}

export async function saveReport(
  reportInput: Omit<Report, 'id' | 'createdAt' | 'updatedAt'> & Partial<Pick<Report, 'id' | 'createdAt' | 'updatedAt'>>,
) {
  const reports = getReports();
  const existing = reportInput.id ? reports.find((report) => report.id === reportInput.id) : null;
  const now = new Date().toISOString();
  const report: Report = {
    ...reportInput,
    id: existing?.id ?? reportInput.id ?? uuid(),
    createdAt: existing?.createdAt ?? reportInput.createdAt ?? now,
    updatedAt: now,
    selectedImages: existing?.selectedImages ?? reportInput.selectedImages,
    printMode: existing?.printMode ?? reportInput.printMode,
    printSelections: existing?.printSelections ?? reportInput.printSelections,
    printedDocuments: existing?.printedDocuments ?? reportInput.printedDocuments,
  };
  const isUpdate = Boolean(reportInput.id);
  const response = await apiFetch(
    isUpdate ? `/api/reports/${encodeURIComponent(report.id)}` : '/api/reports',
    {
      method: isUpdate ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Unable to save report (${response.status}).`);
  }

  const saved = (await response.json()) as Report;
  const currentReports = getReports();
  const found = currentReports.some((item) => item.id === saved.id);
  setStorageCache(
    STORAGE_KEYS.reports,
    found
      ? currentReports.map((item) => (item.id === saved.id ? saved : item))
      : [...currentReports, saved],
  );

  const session = getSessionById(saved.sessionId);
  if (session) {
    try {
      await updateSession(saved.sessionId, {
        findings:
          saved.sections.find((section) => section.title.toLowerCase().includes('finding'))?.content ??
          session.findings,
        status: saved.status === 'final' ? 'completed' : session.status,
        completedAt: saved.status === 'final' ? new Date().toISOString() : session.completedAt,
      });
    } catch (error) {
      console.error('Report saved, but the session summary could not be updated:', error);
    }
  }

  return saved;
}

/**
 * Atomically persist print image selections (for all 4 modes) and/or record a printed document
 * directly to MongoDB without touching report text sections.
 */
export async function patchReportPrintData(
  reportId: string,
  payload: {
    printMode?: PrintMode;
    selectedImages?: string[];
    printSelections?: Partial<Record<PrintMode, string[]>>;
    printedDocuments?: PrintedDocumentRecord[];
    recordPrint?: {
      mode: PrintMode;
      selectedImages: string[];
      printedAt?: string;
      printedBy?: string;
    };
  },
): Promise<Report> {
  const response = await apiFetch(`/api/reports/${encodeURIComponent(reportId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Unable to save print configuration (${response.status}).`);
  }
  const saved = (await response.json()) as Report;
  const currentReports = getReports();
  const found = currentReports.some((item) => item.id === saved.id);
  setStorageCache(
    STORAGE_KEYS.reports,
    found
      ? currentReports.map((item) => (item.id === saved.id ? saved : item))
      : [...currentReports, saved],
  );
  return saved;
}

export async function saveTemplates(templates: ReportTemplate[]) {
  await setStorage(STORAGE_KEYS.templates, templates);
}

export async function saveSettings(settings: AppSettings) {
  await setStorage(STORAGE_KEYS.settings, settings);
}

export function getDashboardStats() {
  const joined = getJoinedSessions();
  const now = new Date();
  const todayStr = now.toDateString();

  let todayTotalPatients = 0;
  let completedToday = 0;
  let waitingNow = 0;
  let monthTotal = 0;

  for (const item of joined) {
    if (item.session.status === 'waiting') waitingNow += 1;
    try {
      const scheduledDate = new Date(item.session.scheduledAt);
      const isToday = scheduledDate.toDateString() === todayStr;
      if (isToday) {
        todayTotalPatients += 1;
        if (item.session.status === 'completed') completedToday += 1;
      }
      if (isSameMonth(parseISO(item.session.scheduledAt), now)) {
        monthTotal += 1;
      }
    } catch {}
  }

  return { todayTotalPatients, completedToday, waitingNow, monthTotal };
}

export async function exportAllData(): Promise<AppBackup> {
  const sessions = getSessions();
  const media = await getAllMediaAsync();
  const { getUsers } = await import('@/lib/auth');
  return {
    patients: getPatients(),
    sessions,
    reports: getReports(),
    templates: getTemplates(),
    settings: getSettings(),
    role: null,
    media,
    users: await getUsers(),
  };
}

export async function importAllData(backup: AppBackup) {
  clearEndoStorage();
  await clearAllMediaAsync();
  await setStorage(STORAGE_KEYS.settings, backup.settings);
  await setStorage(STORAGE_KEYS.templates, backup.templates);
  await setStorage(STORAGE_KEYS.patients, backup.patients);
  await setStorage(STORAGE_KEYS.sessions, backup.sessions.map(stripSessionRuntimeFields));
  await setStorage(STORAGE_KEYS.reports, backup.reports);
  if (backup.users) await setStorage('endo_users', backup.users);
  if (backup.media) {
    await importMediaAsync(backup.media);
  }
  await setStorage(STORAGE_KEYS.seeded, true);
}

export async function resetAppData() {
  clearEndoStorage();
  await clearAllMediaAsync();
  seedAppData(true, false);
}

export async function deleteTemplate(templateId: string) {
  const next = getTemplates().filter((template) => template.id !== templateId);
  await saveTemplates(next);
}

export async function upsertTemplate(template: ReportTemplate) {
  const templates = getTemplates();
  const exists = templates.some((item) => item.id === template.id);
  const next = exists ? templates.map((item) => (item.id === template.id ? template : item)) : [...templates, template];
  await saveTemplates(next);
}

export async function removeSession(sessionId: string) {
  const nextSessions = (getStorage<ProcedureSession[]>(STORAGE_KEYS.sessions) ?? []).filter(
    (session) => session.id !== sessionId,
  );
  const sessionReports = getReports().filter((report) => report.sessionId === sessionId);

  const deleted = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  if (deleted.ok) {
    setStorageCache(STORAGE_KEYS.sessions, nextSessions.map(stripSessionRuntimeFields));
  } else {
    await setStorage(STORAGE_KEYS.sessions, nextSessions.map(stripSessionRuntimeFields));
  }

  // Delete session reports individually instead of overwriting the entire collection
  await Promise.all(sessionReports.map((report) => deleteReport(report.id).catch(() => {})));
  await removeStorage(getMediaStorageKey(sessionId));
  await deleteMediaForSessionAsync(sessionId);
}
