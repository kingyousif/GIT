import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { Media, MediaTransferLog, Patient, Report, Session } from '../db/models.js';
import { getSessionUser } from '../auth-guard.js';

// ===== Helpers =====

const MEDIA_ROOT = path.resolve(config.mediaDir);

function safeName(input: string): string {
  return input.replace(/[<>:"/\\|?*\x00-\x1f\s]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 80) || 'untitled';
}

function safeMediaId(input?: string): string {
  if (!input) return randomUUID();
  const cleaned = input.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 128) : randomUUID();
}

function resolveSafeMediaPath(storagePath: string): string | null {
  if (!storagePath) return null;
  const normalized = storagePath.replace(/\\/g, path.sep).replace(/\//g, path.sep);
  const full = path.resolve(MEDIA_ROOT, normalized);
  if (!full.startsWith(MEDIA_ROOT + path.sep) && full !== MEDIA_ROOT) {
    return null;
  }
  return full;
}

async function getSessionFolder(sessionId: string, fields?: Record<string, string>): Promise<string> {
  // Folders include sessionId so two visits never share storage even if
  // they have the same patient, date, and procedure type.
  if (!fields?.patientName) return safeName(sessionId);
  const patientName = safeName(fields.patientName);
  const patientCode = safeName(fields.patientCode || 'no-code');
  const date = safeName((fields.scheduledAt || '').slice(0, 10) || (fields.capturedAt || '').slice(0, 10) || 'no-date');
  const proc = safeName(fields.procedureType || 'session');
  return `${patientName}__${patientCode}__${date}__${proc}__${safeName(sessionId)}`;
}

function getSubfolder(type: string): string {
  if (type === 'image') return 'images';
  if (type === 'video') return 'videos';
  return 'documents';
}

const EXT_MAP: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'text/html': 'html',
  'application/pdf': 'pdf',
};

function extForMime(mime: string, filename?: string): string {
  const baseMime = (mime || '').split(';')[0].trim().toLowerCase();
  if (EXT_MAP[baseMime]) return EXT_MAP[baseMime];
  if (filename) {
    const e = path.extname(filename).slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (e) return e;
  }
  return 'bin';
}

function dataUrlToBuffer(dataUrl: string): { buffer: Buffer; mimeType: string; ext: string } | null {
  const match = dataUrl.match(/^data:([^;]+);(?:charset=[^;]+;)?base64,([\s\S]+)$/);
  if (match) {
    return { buffer: Buffer.from(match[2], 'base64'), mimeType: match[1], ext: extForMime(match[1]) };
  }
  const textMatch = dataUrl.match(/^data:text\/html;charset=utf-8,([\s\S]+)$/);
  if (textMatch) {
    return { buffer: Buffer.from(decodeURIComponent(textMatch[1]), 'utf-8'), mimeType: 'text/html', ext: 'html' };
  }
  return null;
}

function bufferToDataUrl(buffer: Buffer, mimeType: string): string {
  if (mimeType === 'text/html') return `data:text/html;charset=utf-8,${encodeURIComponent(buffer.toString('utf-8'))}`;
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

function buildBlobUrl(sessionId: string, mediaId: string): string {
  return `/api/media/blob?sessionId=${encodeURIComponent(sessionId)}&mediaId=${encodeURIComponent(mediaId)}`;
}

// ===== Transfer Helpers =====

const GENERIC_IMAGE_LABEL_RE = /^Image\s+(\d+)$/i;
const GENERIC_VIDEO_LABEL_RE = /^Video\s+(\d+)$/i;
const GENERIC_IMAGE_FILENAME_RE = /^image-(\d+)\.([a-z0-9]+)$/i;
const GENERIC_VIDEO_FILENAME_RE = /^video-(\d+)\.([a-z0-9]+)$/i;

const transferRequestSchema = z.object({
  sourceSessionId: z.string().trim().min(1),
  targetSessionId: z.string().trim().min(1),
  mediaIds: z.array(z.string().trim().min(1)).default([]),
  reportIds: z.array(z.string().trim().min(1)).default([]),
  renumberGenericLabels: z.boolean().optional().default(true),
  restoreMetadata: z
    .record(
      z.string(),
      z.object({
        filename: z.string().min(1).optional(),
        label: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

function toClientReport(doc: any) {
  const copy = typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc };
  copy.id = String(copy._id ?? copy.id);
  delete copy._id;
  return copy;
}

function toClientSession(doc: any) {
  const copy = typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc };
  copy.id = String(copy._id ?? copy.id);
  delete copy._id;
  return copy;
}

async function moveFileSafe(src: string, dest: string): Promise<void> {
  const resolvedSrc = path.resolve(src);
  const resolvedDest = path.resolve(dest);
  if (resolvedSrc === resolvedDest) return;

  await fsp.mkdir(path.dirname(resolvedDest), { recursive: true });

  try {
    await fsp.rename(resolvedSrc, resolvedDest);
    return;
  } catch (err: any) {
    const code = err?.code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
      throw err;
    }
  }

  // Fallback for cross-device or Windows lock: copy -> verify size -> unlink source
  const srcStat = await fsp.stat(resolvedSrc);
  await fsp.copyFile(resolvedSrc, resolvedDest);
  const destStat = await fsp.stat(resolvedDest);
  if (destStat.size !== srcStat.size) {
    await fsp.unlink(resolvedDest).catch(() => {});
    throw new Error(`Copied file size mismatch for ${path.basename(resolvedSrc)}`);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.unlink(resolvedSrc);
      return;
    } catch (unlinkErr: any) {
      if (unlinkErr?.code === 'ENOENT') return;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
      }
    }
  }
}

async function cleanupEmptySessionDirs(fileAbsPath: string): Promise<void> {
  let current = path.dirname(path.resolve(fileAbsPath));
  // Walk up at most 2 levels: <sessionFolder>/<subFolder> -> <sessionFolder>
  for (let depth = 0; depth < 2; depth++) {
    if (!current.startsWith(MEDIA_ROOT + path.sep) || current === MEDIA_ROOT) break;
    try {
      await fsp.rmdir(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

interface TargetCounters {
  nextImageIndex: number;
  nextVideoIndex: number;
  existingFilenames: Set<string>;
}

function buildTargetCounters(existingMedia: any[]): TargetCounters {
  let imageCount = 0;
  let videoCount = 0;
  let maxImageNum = 0;
  let maxVideoNum = 0;
  const existingFilenames = new Set<string>();

  for (const m of existingMedia) {
    if (typeof m.filename === 'string' && m.filename) {
      existingFilenames.add(m.filename.toLowerCase());
    }
    if (m.type === 'image') {
      imageCount += 1;
      const lbl = typeof m.label === 'string' ? m.label.match(GENERIC_IMAGE_LABEL_RE) : null;
      if (lbl) maxImageNum = Math.max(maxImageNum, Number(lbl[1]) || 0);
      const fn = typeof m.filename === 'string' ? m.filename.match(GENERIC_IMAGE_FILENAME_RE) : null;
      if (fn) maxImageNum = Math.max(maxImageNum, Number(fn[1]) || 0);
    } else if (m.type === 'video') {
      videoCount += 1;
      const lbl = typeof m.label === 'string' ? m.label.match(GENERIC_VIDEO_LABEL_RE) : null;
      if (lbl) maxVideoNum = Math.max(maxVideoNum, Number(lbl[1]) || 0);
      const fn = typeof m.filename === 'string' ? m.filename.match(GENERIC_VIDEO_FILENAME_RE) : null;
      if (fn) maxVideoNum = Math.max(maxVideoNum, Number(fn[1]) || 0);
    }
  }

  return {
    nextImageIndex: Math.max(imageCount, maxImageNum) + 1,
    nextVideoIndex: Math.max(videoCount, maxVideoNum) + 1,
    existingFilenames,
  };
}

function computeTransferredMediaMeta(
  item: any,
  counters: TargetCounters,
  renumberGenericLabels: boolean,
  restoreOverride?: { filename?: string; label?: string | null },
): { filename: string; label: string | undefined } {
  const originalFilename = String(item.filename || `${item._id}.bin`);
  const originalLabel: string | undefined = typeof item.label === 'string' ? item.label : undefined;

  if (restoreOverride) {
    return {
      filename: restoreOverride.filename ?? originalFilename,
      label: restoreOverride.label === null ? undefined : (restoreOverride.label ?? originalLabel),
    };
  }

  if (!renumberGenericLabels) {
    return { filename: originalFilename, label: originalLabel };
  }

  if (item.type === 'image') {
    const labelIsGeneric = !originalLabel || GENERIC_IMAGE_LABEL_RE.test(originalLabel.trim());
    const fnMatch = originalFilename.match(GENERIC_IMAGE_FILENAME_RE);
    const filenameIsGeneric = Boolean(fnMatch);
    if (!labelIsGeneric && !filenameIsGeneric) {
      return { filename: originalFilename, label: originalLabel };
    }

    const ext = fnMatch ? fnMatch[2].toLowerCase() : extForMime(item.mimeType || '', originalFilename);
    let idx = counters.nextImageIndex;
    while (counters.existingFilenames.has(`image-${idx}.${ext}`)) {
      idx += 1;
    }
    counters.nextImageIndex = idx + 1;
    const nextFilename = filenameIsGeneric ? `image-${idx}.${ext}` : originalFilename;
    counters.existingFilenames.add(nextFilename.toLowerCase());
    const nextLabel = labelIsGeneric ? `Image ${idx}` : originalLabel;
    return { filename: nextFilename, label: nextLabel };
  }

  if (item.type === 'video') {
    const labelIsGeneric = !originalLabel || GENERIC_VIDEO_LABEL_RE.test(originalLabel.trim());
    const fnMatch = originalFilename.match(GENERIC_VIDEO_FILENAME_RE);
    const filenameIsGeneric = Boolean(fnMatch);
    if (!labelIsGeneric && !filenameIsGeneric) {
      return { filename: originalFilename, label: originalLabel };
    }

    const ext = fnMatch ? fnMatch[2].toLowerCase() : extForMime(item.mimeType || '', originalFilename);
    let idx = counters.nextVideoIndex;
    while (counters.existingFilenames.has(`video-${idx}.${ext}`)) {
      idx += 1;
    }
    counters.nextVideoIndex = idx + 1;
    const nextFilename = filenameIsGeneric ? `video-${idx}.${ext}` : originalFilename;
    counters.existingFilenames.add(nextFilename.toLowerCase());
    const nextLabel = labelIsGeneric ? `Video ${idx}` : originalLabel;
    return { filename: nextFilename, label: nextLabel };
  }

  return { filename: originalFilename, label: originalLabel };
}

function filterIdsByPredicate(ids: unknown, keep: (id: string) => boolean): { next: string[]; changed: boolean } {
  if (!Array.isArray(ids)) return { next: [], changed: false };
  const next = ids.filter((id): id is string => typeof id === 'string' && keep(id));
  return { next, changed: next.length !== ids.length };
}

function filterReportMediaRefs(
  reportDoc: any,
  keepId: (id: string) => boolean,
): { changed: boolean; patch: Record<string, unknown> } {
  let changed = false;
  const patch: Record<string, unknown> = {};

  if (Array.isArray(reportDoc.selectedImages)) {
    const res = filterIdsByPredicate(reportDoc.selectedImages, keepId);
    if (res.changed) {
      changed = true;
      patch.selectedImages = res.next;
    }
  }

  if (reportDoc.printSelections && typeof reportDoc.printSelections === 'object' && !Array.isArray(reportDoc.printSelections)) {
    let selChanged = false;
    const nextSelections: Record<string, string[]> = {};
    for (const [mode, ids] of Object.entries(reportDoc.printSelections as Record<string, unknown>)) {
      if (!Array.isArray(ids)) continue;
      const res = filterIdsByPredicate(ids, keepId);
      nextSelections[mode] = res.next;
      if (res.changed) selChanged = true;
    }
    if (selChanged) {
      changed = true;
      patch.printSelections = nextSelections;
    }
  }

  if (Array.isArray(reportDoc.printedDocuments)) {
    let docsChanged = false;
    const nextDocs = reportDoc.printedDocuments.map((doc: any) => {
      if (!doc || !Array.isArray(doc.selectedImages)) return doc;
      const res = filterIdsByPredicate(doc.selectedImages, keepId);
      if (!res.changed) return doc;
      docsChanged = true;
      return { ...doc, selectedImages: res.next };
    });
    if (docsChanged) {
      changed = true;
      patch.printedDocuments = nextDocs;
    }
  }

  return { changed, patch };
}

// ===== Routes =====

export async function mediaRoutes(app: FastifyInstance) {
  // GET /api/media?sessionId=xxx — list media for a session (fast streaming blob URLs!)
  // GET /api/media?sessionId=xxx&check=true — lightweight check (returns count only)
  // GET /api/media?counts=true — lightweight per-session media counts (for transfer target ranking)
  // GET /api/media?all=true — all media grouped by session (for backup export)
  app.get('/api/media', async (request, reply) => {
    const { sessionId, all, check, counts } = request.query as {
      sessionId?: string;
      all?: string;
      check?: string;
      counts?: string;
    };

    if (counts === 'true') {
      const rows = await Media.aggregate([
        {
          $group: {
            _id: '$sessionId',
            images: { $sum: { $cond: [{ $eq: ['$type', 'image'] }, 1, 0] } },
            videos: { $sum: { $cond: [{ $eq: ['$type', 'video'] }, 1, 0] } },
            reports: { $sum: { $cond: [{ $eq: ['$type', 'report'] }, 1, 0] } },
          },
        },
      ]);
      const result: Record<string, { images: number; videos: number; reports: number; total: number }> = {};
      for (const row of rows) {
        if (!row?._id) continue;
        const images = Number(row.images || 0);
        const videos = Number(row.videos || 0);
        const reports = Number(row.reports || 0);
        result[String(row._id)] = { images, videos, reports, total: images + videos };
      }
      return result;
    }

    if (check === 'true' && sessionId) {
      const count = await Media.countDocuments({ sessionId });
      return { hasData: count > 0, count };
    }

    if (all === 'true') {
      const allMedia = await Media.find().sort({ capturedAt: 1 }).lean();
      const grouped: Record<string, any[]> = {};
      for (const m of allMedia) {
        const sid = (m as any).sessionId;
        if (!grouped[sid]) grouped[sid] = [];
        const filePath = resolveSafeMediaPath((m as any).storagePath);
        let dataUrl = '';
        if (filePath && fs.existsSync(filePath)) {
          const buffer = await fsp.readFile(filePath);
          dataUrl = bufferToDataUrl(buffer, (m as any).mimeType);
        }
        grouped[sid].push({
          ...(m as any),
          id: (m as any)._id.toString(),
          _id: undefined,
          dataUrl,
          isSynced: true,
        });
      }
      return grouped;
    }

    if (!sessionId) return reply.status(400).send([]);

    const items = await Media.find({ sessionId }).sort({ capturedAt: 1 }).lean();
    const result = await Promise.all(
      items.map(async (m: any) => {
        const mediaId = m._id.toString();
        const filePath = resolveSafeMediaPath(m.storagePath);
        let dataUrl = buildBlobUrl(sessionId, mediaId);

        // Only inline small HTML report snapshots (< 256 KB) for instant iframe preview.
        // Images and videos ALWAYS stream over /api/media/blob with HTTP caching & Range support
        // so listing a session with 20-50 HD photos stays ~3 KB instead of 60+ MB!
        if (m.type === 'report' && filePath && fs.existsSync(filePath) && (m.size || 0) < 256 * 1024) {
          try {
            const buffer = await fsp.readFile(filePath);
            dataUrl = bufferToDataUrl(buffer, m.mimeType || 'text/html');
          } catch {}
        }

        return {
          id: mediaId,
          sessionId: m.sessionId,
          type: m.type,
          filename: m.filename,
          capturedAt: m.capturedAt,
          source: m.source,
          label: m.label,
          annotations: m.annotations,
          reportId: m.reportId,
          mimeType: m.mimeType,
          size: m.size || 0,
          dataUrl,
          isSynced: true,
        };
      }),
    );

    return result;
  });

  // POST /api/media — save a media item (with dataUrl in JSON body)
  app.post('/api/media', async (request, reply) => {
    const body = request.body as any;
    if (!body?.sessionId) {
      return reply.status(400).send({ error: 'sessionId required' });
    }

    const sessionId = String(body.sessionId);
    const mediaType = body.type || 'image';
    const filename = body.filename || `file-${Date.now()}`;
    const dataUrl = body.dataUrl || '';

    const parsed = dataUrlToBuffer(dataUrl);
    if (!parsed) {
      return reply.status(400).send({ error: 'Invalid or missing dataUrl' });
    }

    const sessionFolder = await getSessionFolder(sessionId, body);
    const sub = getSubfolder(mediaType);
    const targetDir = path.join(MEDIA_ROOT, sessionFolder, sub);
    await fsp.mkdir(targetDir, { recursive: true });

    const mediaId = safeMediaId(body.id);
    const storedFilename = `${mediaId}.${parsed.ext}`;
    const storagePath = path.join(sessionFolder, sub, storedFilename);
    const absolutePath = path.join(MEDIA_ROOT, storagePath);

    await fsp.writeFile(absolutePath, parsed.buffer);

    const record = {
      _id: mediaId,
      sessionId,
      type: mediaType,
      filename,
      capturedAt: body.capturedAt || new Date().toISOString(),
      source: body.source || 'upload',
      label: body.label,
      annotations: body.annotations,
      reportId: body.reportId,
      storagePath,
      mimeType: parsed.mimeType,
      size: parsed.buffer.length,
    };

    await Media.findOneAndUpdate({ _id: mediaId }, record, { upsert: true, new: true });

    return {
      success: true,
      mediaId,
      size: parsed.buffer.length,
      url: buildBlobUrl(sessionId, mediaId),
    };
  });

  // PATCH /api/media — update metadata (label / annotations)
  app.patch('/api/media', async (request, reply) => {
    const { sessionId, mediaId, updates } = (request.body ?? {}) as {
      sessionId?: string;
      mediaId?: string;
      updates?: Record<string, unknown>;
    };
    if (!sessionId || !mediaId) return reply.status(400).send({ error: 'sessionId and mediaId required' });

    const allowed: Record<string, unknown> = {};
    if (updates && typeof updates === 'object') {
      if (updates.label !== undefined) allowed.label = String(updates.label);
      if (updates.annotations !== undefined) allowed.annotations = String(updates.annotations);
    }

    if (Object.keys(allowed).length > 0) {
      await Media.updateOne({ _id: mediaId, sessionId }, { $set: allowed });
    }

    return { success: true };
  });

  // DELETE /api/media?sessionId=xxx&mediaId=yyy
  // DELETE /api/media?sessionId=xxx&deleteAll=true
  // DELETE /api/media?clearAll=true
  app.delete('/api/media', async (request) => {
    const { sessionId, mediaId, deleteAll, clearAll } = request.query as any;

    if (clearAll === 'true') {
      const allMedia = await Media.find().lean();
      await Promise.all(
        allMedia.map(async (m: any) => {
          const fp = resolveSafeMediaPath(m.storagePath);
          if (fp) {
            try {
              await fsp.unlink(fp);
            } catch {}
          }
        }),
      );
      await Media.deleteMany({});
      return { success: true };
    }

    if (!sessionId) return { success: false };

    if (deleteAll === 'true') {
      const items = await Media.find({ sessionId }).lean();
      await Promise.all(
        items.map(async (m: any) => {
          const fp = resolveSafeMediaPath(m.storagePath);
          if (fp) {
            try {
              await fsp.unlink(fp);
            } catch {}
          }
        }),
      );
      await Media.deleteMany({ sessionId });
      return { success: true };
    }

    if (mediaId) {
      const item = await Media.findById(mediaId).lean().catch(() => null);
      if (item) {
        const fp = resolveSafeMediaPath((item as any).storagePath);
        if (fp) {
          try {
            await fsp.unlink(fp);
          } catch {}
        }
        await Media.findByIdAndDelete(mediaId);
      }
      return { success: true };
    }

    return { success: false };
  });

  // POST /api/media/blob — multipart upload (file + metadata fields)
  app.post('/api/media/blob', async (request, reply) => {
    const data = await request.file();
    if (!data) return reply.status(400).send({ error: 'No file uploaded' });

    const fields: Record<string, string> = {};
    for (const [key, field] of Object.entries(data.fields)) {
      if (field && typeof field === 'object' && 'value' in field) {
        fields[key] = String((field as any).value ?? '');
      }
    }

    const sessionId = fields.sessionId || (request.query as any)?.sessionId;
    const mediaId = safeMediaId(fields.mediaId || (request.query as any)?.mediaId);
    if (!sessionId) {
      data.file.resume();
      return reply.status(400).send({ error: 'sessionId required' });
    }

    const mimeType = data.mimetype || 'application/octet-stream';
    const ext = extForMime(mimeType, fields.filename || data.filename);
    const sessionFolder = await getSessionFolder(sessionId, fields);
    const mediaType = (fields.type ||
      (mimeType.startsWith('video') ? 'video' : mimeType.startsWith('image') ? 'image' : 'report')) as
      | 'image'
      | 'video'
      | 'report';
    const sub = getSubfolder(mediaType);
    const targetDir = path.join(MEDIA_ROOT, sessionFolder, sub);
    await fsp.mkdir(targetDir, { recursive: true });

    const storedFilename = `${mediaId}.${ext}`;
    const storagePath = path.join(sessionFolder, sub, storedFilename);
    const absolutePath = path.join(MEDIA_ROOT, storagePath);

    const writeStream = fs.createWriteStream(absolutePath);
    await pipeline(data.file, writeStream);
    const stat = await fsp.stat(absolutePath);

    const filename = fields.filename || data.filename || storedFilename;
    const capturedAt = fields.capturedAt || new Date().toISOString();
    const source = (fields.source || 'upload') as any;
    const label = fields.label || undefined;
    const annotations = fields.annotations || undefined;
    const reportId = fields.reportId || undefined;

    await Media.findOneAndUpdate(
      { _id: mediaId },
      {
        _id: mediaId,
        sessionId,
        type: mediaType,
        filename,
        capturedAt,
        source,
        label,
        annotations,
        reportId,
        storagePath,
        mimeType,
        size: stat.size,
      },
      { upsert: true, new: true },
    );

    const blobUrl = buildBlobUrl(sessionId, mediaId);

    return {
      success: true,
      mediaId,
      size: stat.size,
      storagePath,
      url: blobUrl,
      item: {
        id: mediaId,
        sessionId,
        type: mediaType,
        filename,
        capturedAt,
        source,
        label,
        annotations,
        reportId,
        size: stat.size,
        dataUrl: blobUrl,
        isSynced: true,
      },
    };
  });

  // GET /api/media/blob?sessionId=xxx&mediaId=yyy — serve file with Range support & caching
  app.get('/api/media/blob', async (request, reply) => {
    const { sessionId, mediaId } = request.query as { sessionId?: string; mediaId?: string };
    if (!mediaId) return reply.status(400).send('Missing mediaId');

    const item = await Media.findById(mediaId).lean().catch(() => null);
    if (!item) return reply.status(404).send('Not found');
    if (sessionId && (item as any).sessionId && (item as any).sessionId !== sessionId) {
      return reply.status(404).send('Not found');
    }

    const filePath = resolveSafeMediaPath((item as any).storagePath);
    if (!filePath) return reply.status(404).send('Invalid file path');

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return reply.status(404).send('File not found');
    }

    const mimeType = (item as any).mimeType || 'application/octet-stream';
    const range = request.headers.range;

    reply.header('Accept-Ranges', 'bytes');
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        reply.header('Content-Range', `bytes */${stat.size}`);
        return reply.status(416).send('Invalid range');
      }

      let start: number;
      let end: number;

      if (match[1] === '' && match[2] !== '') {
        // Suffix range: bytes=-500
        const suffix = parseInt(match[2], 10);
        start = Math.max(0, stat.size - suffix);
        end = stat.size - 1;
      } else {
        start = parseInt(match[1], 10);
        end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
        reply.header('Content-Range', `bytes */${stat.size}`);
        return reply.status(416).send('Requested range not satisfiable');
      }

      const chunksize = end - start + 1;
      reply.status(206);
      reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      reply.header('Content-Length', chunksize);
      reply.header('Content-Type', mimeType);
      return reply.send(fs.createReadStream(filePath, { start, end }));
    }

    reply.header('Content-Type', mimeType);
    reply.header('Content-Length', stat.size);
    return reply.send(fs.createReadStream(filePath));
  });

  // POST /api/media/transfer — safely move selected media (and optionally reports) between patient sessions
  app.post('/api/media/transfer', async (request, reply) => {
    const user = getSessionUser(request);
    if (!user || (user.role !== 'doctor' && user.role !== 'admin')) {
      return reply.status(403).send({ error: 'Only doctors and administrators can transfer patient data.' });
    }

    const parsed = transferRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Invalid transfer request payload.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const {
      sourceSessionId,
      targetSessionId,
      renumberGenericLabels,
      restoreMetadata,
    } = parsed.data;
    const uniqueMediaIds = Array.from(new Set(parsed.data.mediaIds));
    const uniqueReportIds = Array.from(new Set(parsed.data.reportIds));

    if (sourceSessionId === targetSessionId) {
      return reply.status(400).send({ error: 'Source and target sessions must be different.' });
    }
    if (uniqueMediaIds.length === 0 && uniqueReportIds.length === 0) {
      return reply.status(400).send({ error: 'Select at least one media item or report to transfer.' });
    }

    const [sourceSession, targetSession] = await Promise.all([
      Session.findById(sourceSessionId).lean(),
      Session.findById(targetSessionId).lean(),
    ]);
    if (!sourceSession) {
      return reply.status(404).send({ error: 'Source session not found.' });
    }
    if (!targetSession) {
      return reply.status(404).send({ error: 'Target session not found.' });
    }

    const [sourcePatient, targetPatient] = await Promise.all([
      Patient.findById((sourceSession as any).patientId).lean(),
      Patient.findById((targetSession as any).patientId).lean(),
    ]);
    if (!sourcePatient) {
      return reply.status(404).send({ error: 'Source patient not found.' });
    }
    if (!targetPatient) {
      return reply.status(404).send({ error: 'Target patient not found.' });
    }

    // Fetch requested media (images & videos only) and reports belonging strictly to sourceSessionId
    const [mediaDocs, reportDocs, existingTargetMedia, remainingSourceReports] = await Promise.all([
      uniqueMediaIds.length > 0
        ? Media.find({
            _id: { $in: uniqueMediaIds },
            sessionId: sourceSessionId,
            type: { $in: ['image', 'video'] },
          })
            .sort({ capturedAt: 1 })
            .lean()
        : Promise.resolve([] as any[]),
      uniqueReportIds.length > 0
        ? Report.find({ _id: { $in: uniqueReportIds }, sessionId: sourceSessionId }).lean()
        : Promise.resolve([] as any[]),
      Media.find({ sessionId: targetSessionId, type: { $in: ['image', 'video'] } }).lean(),
      Report.find({ sessionId: sourceSessionId, _id: { $nin: uniqueReportIds } }).lean(),
    ]);

    const foundMediaIdSet = new Set(mediaDocs.map((m: any) => String(m._id)));
    const notFoundMediaIds = uniqueMediaIds.filter((id) => !foundMediaIdSet.has(id));

    if (mediaDocs.length === 0 && reportDocs.length === 0) {
      return reply.status(404).send({
        error: 'None of the selected items were found on the server in the source session.',
        notFoundMediaIds,
      });
    }

    // Build authoritative target folder path from MongoDB target patient + target session
    const targetFolder = await getSessionFolder(targetSessionId, {
      patientName: (targetPatient as any).fullName,
      patientCode: (targetPatient as any).patientCode,
      scheduledAt: (targetSession as any).scheduledAt,
      procedureType: (targetSession as any).procedureType,
    });

    const counters = buildTargetCounters(existingTargetMedia);

    // Pre-plan & pre-validate all disk moves before mutating anything
    interface PlannedMediaMove {
      doc: any;
      mediaId: string;
      oldAbsPath: string;
      newAbsPath: string;
      oldStoragePath: string;
      newStoragePath: string;
      oldFilename: string;
      oldLabel?: string;
      nextFilename: string;
      nextLabel?: string;
      needsDiskMove: boolean;
    }

    const plannedMoves: PlannedMediaMove[] = [];
    for (const doc of mediaDocs as any[]) {
      const mediaId = String(doc._id);
      const oldAbsPath = resolveSafeMediaPath(doc.storagePath);
      if (!oldAbsPath) {
        return reply.status(400).send({ error: `Invalid storage path for media ${mediaId}.` });
      }
      const sub = getSubfolder(doc.type);
      const rawExt = path.extname(doc.storagePath).slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
      const ext = rawExt || extForMime(doc.mimeType || '', doc.filename);
      const newStoragePath = path.join(targetFolder, sub, `${mediaId}.${ext}`);
      const newAbsPath = resolveSafeMediaPath(newStoragePath);
      if (!newAbsPath) {
        return reply.status(400).send({ error: `Invalid target storage path for media ${mediaId}.` });
      }

      const oldExists = fs.existsSync(oldAbsPath);
      const newExists = fs.existsSync(newAbsPath);
      if (!oldExists && !newExists) {
        return reply.status(409).send({
          error: `Source file missing on disk for "${doc.label || doc.filename}". Transfer aborted to prevent data corruption.`,
        });
      }

      const nextMeta = computeTransferredMediaMeta(
        doc,
        counters,
        renumberGenericLabels,
        restoreMetadata?.[mediaId],
      );

      plannedMoves.push({
        doc,
        mediaId,
        oldAbsPath,
        newAbsPath,
        oldStoragePath: doc.storagePath,
        newStoragePath,
        oldFilename: doc.filename,
        oldLabel: doc.label,
        nextFilename: nextMeta.filename,
        nextLabel: nextMeta.label,
        needsDiskMove: oldExists && path.resolve(oldAbsPath) !== path.resolve(newAbsPath),
      });
    }

    // Phase 1: Move files on disk with full rollback tracking
    const movedOnDisk: PlannedMediaMove[] = [];
    try {
      for (const plan of plannedMoves) {
        if (plan.needsDiskMove) {
          await moveFileSafe(plan.oldAbsPath, plan.newAbsPath);
          movedOnDisk.push(plan);
        }
      }
    } catch (diskErr: any) {
      app.log.error({ err: diskErr }, 'Disk move failed during media transfer; rolling back moved files');
      for (const moved of [...movedOnDisk].reverse()) {
        await moveFileSafe(moved.newAbsPath, moved.oldAbsPath).catch((rbErr) => {
          app.log.error({ err: rbErr, mediaId: moved.mediaId }, 'Rollback disk move failed');
        });
      }
      return reply.status(500).send({
        error: `Failed to move media files on server disk: ${diskErr?.message || 'unknown error'}`,
      });
    }

    // Phase 2: Update MongoDB records with full compensating rollback on error
    const updatedMediaRollbacks: PlannedMediaMove[] = [];
    const sourceReportRollbacks: any[] = [];
    const movedReportRollbacks: any[] = [];
    let updatedTargetSessionDoc: any = null;
    const movedMediaIdSet = new Set(plannedMoves.map((p) => p.mediaId));
    const nowIso = new Date().toISOString();

    try {
      // 2a. Update Media collection documents
      for (const plan of plannedMoves) {
        const updatePayload: Record<string, unknown> = {
          sessionId: targetSessionId,
          storagePath: plan.newStoragePath,
          filename: plan.nextFilename,
        };
        const unsetPayload: Record<string, unknown> = {};
        if (plan.nextLabel !== undefined) {
          updatePayload.label = plan.nextLabel;
        } else {
          unsetPayload.label = '';
        }

        const mongoOp: Record<string, unknown> = { $set: updatePayload };
        if (Object.keys(unsetPayload).length > 0) {
          mongoOp.$unset = unsetPayload;
        }

        await Media.updateOne({ _id: plan.mediaId, sessionId: sourceSessionId }, mongoOp);
        updatedMediaRollbacks.push(plan);
      }

      // 2b. Prune moved media IDs from reports staying in sourceSessionId
      const updatedSourceReports: any[] = [];
      if (movedMediaIdSet.size > 0) {
        for (const srcReport of remainingSourceReports as any[]) {
          const { changed, patch } = filterReportMediaRefs(srcReport, (id) => !movedMediaIdSet.has(id));
          if (changed) {
            sourceReportRollbacks.push(srcReport);
            const updatedDoc = await Report.findByIdAndUpdate(
              srcReport._id,
              { $set: { ...patch, updatedAt: nowIso } },
              { new: true },
            ).lean();
            if (updatedDoc) updatedSourceReports.push(toClientReport(updatedDoc));
          }
        }
      }

      // 2c. Move selected Report documents to targetSessionId
      const movedReports: any[] = [];
      const deletedSnapshotIds: string[] = [];
      const allowedTargetMediaIds = new Set<string>([
        ...(existingTargetMedia as any[]).map((m) => String(m._id)),
        ...plannedMoves.map((p) => p.mediaId),
      ]);

      for (const rep of reportDocs as any[]) {
        movedReportRollbacks.push(rep);
        const { patch } = filterReportMediaRefs(rep, (id) => allowedTargetMediaIds.has(id));
        const updatedReport = await Report.findByIdAndUpdate(
          rep._id,
          {
            $set: {
              ...patch,
              sessionId: targetSessionId,
              updatedAt: nowIso,
            },
          },
          { new: true },
        ).lean();
        if (updatedReport) {
          movedReports.push(toClientReport(updatedReport));
        }
      }

      // 2d. Update target session summary if a finalized report was moved or target findings are empty
      const snapshotPathsToUnlink: string[] = [];
      if (movedReports.length > 0) {
        const finalMoved = movedReports.find((r) => r.status === 'final');
        const firstMoved = finalMoved || movedReports[0];
        const sessionPatch: Record<string, unknown> = {};
        const findingContent = firstMoved?.sections?.find((s: any) =>
          typeof s?.title === 'string' && s.title.toLowerCase().includes('finding'),
        )?.content;
        if (findingContent && !(targetSession as any).findings) {
          sessionPatch.findings = findingContent;
        }
        if (finalMoved && (targetSession as any).status !== 'completed') {
          sessionPatch.status = 'completed';
          if (!(targetSession as any).completedAt) {
            sessionPatch.completedAt = nowIso;
          }
        }
        if (Object.keys(sessionPatch).length > 0) {
          const updatedTarget = await Session.findByIdAndUpdate(
            targetSessionId,
            { $set: sessionPatch },
            { new: true },
          ).lean();
          if (updatedTarget) {
            updatedTargetSessionDoc = toClientSession(updatedTarget);
          }
        }

        // Remove old HTML report snapshot DB rows in sourceSessionId for moved reports
        // (disk unlink happens in Phase 3 after DB commit; client regenerates fresh snapshots for target patient)
        const movedReportIdList = movedReports.map((r) => r.id);
        const oldSnapshots = await Media.find({
          sessionId: sourceSessionId,
          type: 'report',
          reportId: { $in: movedReportIdList },
        }).lean();

        for (const snap of oldSnapshots as any[]) {
          const snapId = String(snap._id);
          deletedSnapshotIds.push(snapId);
          const snapAbs = resolveSafeMediaPath(snap.storagePath);
          await Media.findByIdAndDelete(snapId);
          if (snapAbs) snapshotPathsToUnlink.push(snapAbs);
        }
      }

      // Phase 3: Clean up old snapshot files, now-empty source directories & record clinical audit log
      for (const snapAbs of snapshotPathsToUnlink) {
        await fsp.unlink(snapAbs).catch(() => {});
        await cleanupEmptySessionDirs(snapAbs);
      }
      for (const moved of movedOnDisk) {
        await cleanupEmptySessionDirs(moved.oldAbsPath);
      }

      const transferId = randomUUID();
      await MediaTransferLog.create({
        _id: transferId,
        sourceSessionId,
        targetSessionId,
        sourcePatientId: String((sourcePatient as any)._id),
        targetPatientId: String((targetPatient as any)._id),
        mediaIds: plannedMoves.map((p) => p.mediaId),
        reportIds: movedReports.map((r) => r.id),
        performedBy: user.id,
        performedByName: user.displayName || user.username,
        transferredAt: nowIso,
      }).catch((logErr) => {
        app.log.warn({ err: logErr }, 'Transfer succeeded, but audit log insert failed');
      });

      app.log.info(
        {
          transferId,
          performedBy: user.username,
          sourceSessionId,
          targetSessionId,
          mediaCount: plannedMoves.length,
          reportCount: movedReports.length,
        },
        'Transferred patient session data',
      );

      const previousMetadata: Record<string, { filename: string; label: string | null }> = {};
      const movedMedia = plannedMoves.map((plan) => {
        previousMetadata[plan.mediaId] = {
          filename: plan.oldFilename,
          label: plan.oldLabel ?? null,
        };
        return {
          id: plan.mediaId,
          sessionId: targetSessionId,
          type: plan.doc.type,
          filename: plan.nextFilename,
          capturedAt: plan.doc.capturedAt,
          source: plan.doc.source,
          label: plan.nextLabel,
          annotations: plan.doc.annotations,
          reportId: plan.doc.reportId,
          mimeType: plan.doc.mimeType,
          size: plan.doc.size || 0,
          dataUrl: buildBlobUrl(targetSessionId, plan.mediaId),
          isSynced: true,
        };
      });

      return {
        success: true,
        transferId,
        sourceSessionId,
        targetSessionId,
        movedMedia,
        previousMetadata,
        movedReports,
        updatedSourceReports,
        updatedTargetSession: updatedTargetSessionDoc,
        deletedSnapshotIds,
        notFoundMediaIds,
        targetCounters: {
          nextImageIndex: counters.nextImageIndex,
          nextVideoIndex: counters.nextVideoIndex,
        },
      };
    } catch (dbErr: any) {
      app.log.error({ err: dbErr }, 'Database update failed during transfer; rolling back DB and disk');

      // Rollback Media DB updates
      for (const plan of [...updatedMediaRollbacks].reverse()) {
        const restoreOp: Record<string, unknown> = {
          $set: {
            sessionId: sourceSessionId,
            storagePath: plan.oldStoragePath,
            filename: plan.oldFilename,
            ...(plan.oldLabel !== undefined ? { label: plan.oldLabel } : {}),
          },
          ...(plan.oldLabel === undefined ? { $unset: { label: '' } } : {}),
        };
        await Media.updateOne({ _id: plan.mediaId }, restoreOp).catch(() => {});
      }

      // Rollback remaining source reports
      for (const orig of sourceReportRollbacks) {
        await Report.replaceOne({ _id: orig._id }, orig).catch(() => {});
      }

      // Rollback moved reports
      for (const orig of movedReportRollbacks) {
        await Report.replaceOne({ _id: orig._id }, orig).catch(() => {});
      }

      // Rollback disk moves
      for (const moved of [...movedOnDisk].reverse()) {
        await moveFileSafe(moved.newAbsPath, moved.oldAbsPath).catch(() => {});
      }

      return reply.status(500).send({
        error: `Transfer failed and was rolled back safely: ${dbErr?.message || 'unknown error'}`,
      });
    }
  });

  // GET /api/media/transfer/history?sessionId=xxx — recent transfer audit logs
  app.get('/api/media/transfer/history', async (request) => {
    const { sessionId } = request.query as { sessionId?: string };
    const filter = sessionId
      ? { $or: [{ sourceSessionId: sessionId }, { targetSessionId: sessionId }] }
      : {};
    const docs = await MediaTransferLog.find(filter).sort({ transferredAt: -1 }).limit(50).lean();
    return docs.map((d: any) => ({
      ...d,
      id: String(d._id),
      _id: undefined,
    }));
  });
}
