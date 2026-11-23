import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { Media } from '../db/models.js';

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

// ===== Routes =====

export async function mediaRoutes(app: FastifyInstance) {
  // GET /api/media?sessionId=xxx — list media for a session (fast streaming blob URLs!)
  // GET /api/media?sessionId=xxx&check=true — lightweight check (returns count only)
  // GET /api/media?all=true — all media grouped by session (for backup export)
  app.get('/api/media', async (request, reply) => {
    const { sessionId, all, check } = request.query as { sessionId?: string; all?: string; check?: string };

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
}
