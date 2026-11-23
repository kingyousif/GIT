import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { KVStore, Patient, Session, Report, Template, Settings } from "../db/models.js";

function toReportResponse(doc: any) {
  const report = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  report.id = report._id;
  delete report._id;
  return report;
}

function toDocId(value: any) {
  return value?.id || value?._id || randomUUID();
}

function patientFields(p: any) {
  return {
    _id: toDocId(p),
    patientCode: p.patientCode,
    fullName: p.fullName,
    age: p.age,
    dateOfBirth: p.dateOfBirth || undefined,
    gender: p.gender,
    phone: p.phone,
    address: p.address,
    referredBy: p.referredBy,
    createdAt: p.createdAt || new Date().toISOString(),
  };
}

function sessionFields(s: any) {
  return {
    _id: toDocId(s),
    patientId: s.patientId,
    procedureType: s.procedureType,
    doctorName: s.doctorName,
    scheduledAt: s.scheduledAt,
    status: s.status,
    indication: s.indication,
    preparation: s.preparation,
    sedation: s.sedation,
    findings: s.findings,
    questionnaireAnswers: s.questionnaireAnswers,
    createdAt: s.createdAt || new Date().toISOString(),
    completedAt: s.completedAt,
  };
}

function templateFields(t: any) {
  return {
    _id: toDocId(t),
    name: t.name,
    procedureType: t.procedureType,
    sections: t.sections,
    diagnoses: t.diagnoses,
  };
}

async function syncCollection(Model: any, items: unknown, mapFn: (item: any) => Record<string, unknown>) {
  const docs = (Array.isArray(items) ? items : []).map(mapFn);
  const ids = docs.map((d) => d._id);
  if (docs.length > 0) {
    await Model.bulkWrite(
      docs.map((d) => ({
        replaceOne: {
          filter: { _id: d._id },
          replacement: d,
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  await Model.deleteMany(ids.length ? { _id: { $nin: ids } } : {});
}

const VALID_PRINT_MODES = new Set(["report-5", "report-6", "images-only", "images-15"]);

function sanitizePrintSelections(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string[]> = {};
  for (const [mode, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_PRINT_MODES.has(mode) || !Array.isArray(ids)) continue;
    result[mode] = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
  }
  return result;
}

function sanitizePrintedDocuments(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const result: Array<{
    mode: string;
    selectedImages: string[];
    printedAt: string;
    printedBy?: string;
    printCount: number;
  }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const mode = (item as any).mode;
    if (typeof mode !== "string" || !VALID_PRINT_MODES.has(mode)) continue;
    const selectedImages = Array.isArray((item as any).selectedImages)
      ? (item as any).selectedImages.filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
      : [];
    const printedAt =
      typeof (item as any).printedAt === "string" && (item as any).printedAt
        ? (item as any).printedAt
        : new Date().toISOString();
    const printedBy = typeof (item as any).printedBy === "string" ? (item as any).printedBy : undefined;
    const printCount =
      typeof (item as any).printCount === "number" && (item as any).printCount > 0
        ? Math.floor((item as any).printCount)
        : 1;
    result.push({ mode, selectedImages, printedAt, printedBy, printCount });
  }
  return result;
}

function reportFields(body: any, id?: string) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Report payload must be an object.");
  }
  if (!body.sessionId || !body.doctorName || !Array.isArray(body.sections)) {
    throw new Error("sessionId, doctorName, and sections are required.");
  }
  if (body.status !== "draft" && body.status !== "final") {
    throw new Error("Report status must be draft or final.");
  }

  const fields: Record<string, unknown> = {
    ...(id ? { _id: id } : {}),
    sessionId: body.sessionId,
    doctorName: body.doctorName,
    templateUsed: body.templateUsed,
    sections: body.sections,
    diagnosis: Array.isArray(body.diagnosis) ? body.diagnosis : [],
    recommendations: Array.isArray(body.recommendations) ? body.recommendations : [],
    followUp: body.followUp,
    biopsy: Boolean(body.biopsy),
    biopsyLocation: body.biopsyLocation,
    biopsySentTo: body.biopsySentTo,
    freeReportHtml: body.freeReportHtml,
    selectedImages: Array.isArray(body.selectedImages)
      ? body.selectedImages
      : body.selectedImages
        ? [body.selectedImages]
        : [],
    printMode: body.printMode || undefined,
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
    status: body.status,
  };

  if (body.printSelections !== undefined) {
    fields.printSelections = sanitizePrintSelections(body.printSelections);
  }
  if (body.printedDocuments !== undefined) {
    fields.printedDocuments = sanitizePrintedDocuments(body.printedDocuments);
  }

  return fields;
}

/**
 * Generic key-value storage route backed by MongoDB.
 * Maps specific storage keys to their corresponding dedicated MongoDB collections.
 * Mirrors the Next.js /api/storage/[key] route for frontend compatibility.
 */

export async function storageRoutes(app: FastifyInstance) {
  // Record-level report CRUD. These routes avoid replacing the entire report
  // collection when one doctor creates, edits, or deletes a report.
  app.get("/api/reports", async (request, reply) => {
    const { sessionId } = request.query as { sessionId?: string };
    try {
      const docs = await Report.find(sessionId ? { sessionId } : {}).sort({ updatedAt: -1 }).lean();
      return reply.send(docs.map(toReportResponse));
    } catch (err: any) {
      app.log.error(`Failed to fetch reports: ${err.message}`);
      return reply.code(500).send({ error: "Failed to fetch reports." });
    }
  });

  app.get("/api/reports/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const doc = await Report.findById(id).lean();
      if (!doc) return reply.code(404).send({ error: "Report not found." });
      return reply.send(toReportResponse(doc));
    } catch (err: any) {
      app.log.error(`Failed to fetch report ${id}: ${err.message}`);
      return reply.code(500).send({ error: "Failed to fetch report." });
    }
  });

  app.post("/api/reports", async (request, reply) => {
    try {
      const body = request.body as any;
      const reportId = body?.id || randomUUID();
      const existing = await Report.exists({ _id: reportId });
      if (existing) return reply.code(409).send({ error: "A report with this id already exists." });
      const doc = await Report.create(reportFields(body, reportId));
      return reply.code(201).send(toReportResponse(doc));
    } catch (err: any) {
      app.log.error(`Failed to create report: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to create report." });
    }
  });

  app.put("/api/reports/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const fields = reportFields(request.body, id);
      delete (fields as any)._id;
      delete (fields as any).createdAt;
      const doc = await Report.findByIdAndUpdate(id, { $set: fields }, { new: true, runValidators: true });
      if (!doc) return reply.code(404).send({ error: "Report not found." });
      return reply.send(toReportResponse(doc));
    } catch (err: any) {
      app.log.error(`Failed to update report ${id}: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to update report." });
    }
  });

  // Partial atomic update for print selections & printed document history
  // Avoids overwriting concurrent report text edits and works cleanly on finalized reports.
  app.patch("/api/reports/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const body = (request.body ?? {}) as any;
      const existing = await Report.findById(id).lean();
      if (!existing) return reply.code(404).send({ error: "Report not found." });

      const $set: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
      };

      const existingSelections = sanitizePrintSelections((existing as any).printSelections);
      const mergedSelections: Record<string, string[]> = { ...existingSelections };

      if (body.printSelections && typeof body.printSelections === "object") {
        const incoming = sanitizePrintSelections(body.printSelections);
        for (const [m, imgs] of Object.entries(incoming)) {
          mergedSelections[m] = imgs;
        }
        $set.printSelections = mergedSelections;
      }

      if (typeof body.printMode === "string" && VALID_PRINT_MODES.has(body.printMode)) {
        $set.printMode = body.printMode;
        if (Array.isArray(body.selectedImages)) {
          const cleanIds = body.selectedImages.filter(
            (item: unknown): item is string => typeof item === "string" && item.length > 0,
          );
          $set.selectedImages = cleanIds;
          mergedSelections[body.printMode] = cleanIds;
          $set.printSelections = mergedSelections;
        }
      } else if (Array.isArray(body.selectedImages)) {
        $set.selectedImages = body.selectedImages.filter(
          (item: unknown): item is string => typeof item === "string" && item.length > 0,
        );
      }

      // Record a print action cleanly on the server
      if (body.recordPrint && typeof body.recordPrint === "object") {
        const mode = body.recordPrint.mode;
        if (typeof mode === "string" && VALID_PRINT_MODES.has(mode)) {
          const printedImages = Array.isArray(body.recordPrint.selectedImages)
            ? body.recordPrint.selectedImages.filter(
                (item: unknown): item is string => typeof item === "string" && item.length > 0,
              )
            : (mergedSelections[mode] ?? []);
          const printedAt =
            typeof body.recordPrint.printedAt === "string" && body.recordPrint.printedAt
              ? body.recordPrint.printedAt
              : new Date().toISOString();
          const printedBy =
            typeof body.recordPrint.printedBy === "string" && body.recordPrint.printedBy.trim()
              ? body.recordPrint.printedBy.trim()
              : undefined;

          const existingDocs = sanitizePrintedDocuments((existing as any).printedDocuments);
          const idx = existingDocs.findIndex((d) => d.mode === mode);
          if (idx >= 0) {
            existingDocs[idx] = {
              mode,
              selectedImages: printedImages,
              printedAt,
              printedBy: printedBy ?? existingDocs[idx].printedBy,
              printCount: (existingDocs[idx].printCount || 1) + 1,
            };
          } else {
            existingDocs.push({
              mode,
              selectedImages: printedImages,
              printedAt,
              printedBy,
              printCount: 1,
            });
          }

          $set.printedDocuments = existingDocs;
          mergedSelections[mode] = printedImages;
          $set.printSelections = mergedSelections;
          $set.printMode = mode;
          $set.selectedImages = printedImages;
        }
      } else if (Array.isArray(body.printedDocuments)) {
        $set.printedDocuments = sanitizePrintedDocuments(body.printedDocuments);
      }

      const doc = await Report.findByIdAndUpdate(id, { $set }, { new: true, runValidators: true });
      if (!doc) return reply.code(404).send({ error: "Report not found." });
      return reply.send(toReportResponse(doc));
    } catch (err: any) {
      app.log.error(`Failed to patch report ${id}: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to update report." });
    }
  });

  app.delete("/api/reports/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const doc = await Report.findByIdAndDelete(id);
      if (!doc) return reply.code(404).send({ error: "Report not found." });
      return reply.send({ success: true });
    } catch (err: any) {
      app.log.error(`Failed to delete report ${id}: ${err.message}`);
      return reply.code(500).send({ error: "Failed to delete report." });
    }
  });

  function toEntity(doc: any) {
    const copy = { ...doc };
    copy.id = copy._id;
    delete copy._id;
    return copy;
  }

  app.post("/api/patients", async (request, reply) => {
    try {
      const fields = patientFields(request.body);
      await Patient.create(fields);
      return reply.code(201).send({ success: true, id: fields._id, patient: toEntity(fields) });
    } catch (err: any) {
      if (err?.code === 11000) return reply.code(409).send({ error: "Patient code already exists." });
      app.log.error(`Failed to create patient: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to create patient." });
    }
  });

  app.patch("/api/patients/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const allowedKeys = [
        "patientCode",
        "fullName",
        "age",
        "dateOfBirth",
        "gender",
        "phone",
        "address",
        "referredBy",
      ] as const;
      const updates: Record<string, unknown> = {};
      for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
          updates[key] = body[key];
        }
      }
      const doc = await Patient.findByIdAndUpdate(id, { $set: updates }, { new: true, runValidators: true });
      if (!doc) return reply.code(404).send({ error: "Patient not found." });
      return reply.send({ success: true, patient: toEntity(doc.toObject()) });
    } catch (err: any) {
      app.log.error(`Failed to update patient ${id}: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to update patient." });
    }
  });

  app.post("/api/sessions", async (request, reply) => {
    try {
      const body = request.body as any;
      if (!body?.patientId || !body?.procedureType || !body?.doctorName) {
        return reply.code(400).send({ error: "patientId, procedureType, and doctorName are required." });
      }
      const fields = sessionFields(body);
      await Session.create(fields);
      return reply.code(201).send({ success: true, id: fields._id, session: toEntity(fields) });
    } catch (err: any) {
      app.log.error(`Failed to create session: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to create session." });
    }
  });

  app.get("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = await Session.findById(id).lean();
    if (!doc) return reply.code(404).send({ error: "Session not found." });
    return reply.send(toEntity(doc));
  });

  app.patch("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const allowedKeys = [
        "patientId",
        "procedureType",
        "doctorName",
        "scheduledAt",
        "status",
        "indication",
        "preparation",
        "sedation",
        "findings",
        "questionnaireAnswers",
        "completedAt",
      ] as const;
      const updates: Record<string, unknown> = {};
      for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
          updates[key] = body[key];
        }
      }
      const doc = await Session.findByIdAndUpdate(id, { $set: updates }, { new: true, runValidators: true });
      if (!doc) return reply.code(404).send({ error: "Session not found." });
      return reply.send({ success: true, session: toEntity(doc.toObject()) });
    } catch (err: any) {
      app.log.error(`Failed to update session ${id}: ${err.message}`);
      return reply.code(400).send({ error: err.message || "Failed to update session." });
    }
  });

  app.delete("/api/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = await Session.findByIdAndDelete(id);
    if (!doc) return reply.code(404).send({ error: "Session not found." });
    return reply.send({ success: true });
  });

  // GET /api/storage/:key
  app.get("/api/storage/:key", async (request, reply) => {
    const { key } = request.params as { key: string };
    
    try {
      if (key === "endo_patients") {
        const docs = await Patient.find({}).lean();
        const result = docs.map((d: any) => {
          const id = d._id;
          const copy = { ...d, id };
          delete copy._id;
          return copy;
        });
        return reply.send(result);
      }
      
      if (key === "endo_sessions") {
        const docs = await Session.find({}).lean();
        const result = docs.map((d: any) => {
          const id = d._id;
          const copy = { ...d, id };
          delete copy._id;
          return copy;
        });
        return reply.send(result);
      }
      
      if (key === "endo_reports") {
        const docs = await Report.find({}).lean();
        const result = docs.map((d: any) => {
          const id = d._id;
          const copy = { ...d, id };
          delete copy._id;
          return copy;
        });
        return reply.send(result);
      }
      
      if (key === "endo_templates") {
        const docs = await Template.find({}).lean();
        const result = docs.map((d: any) => {
          const id = d._id;
          const copy = { ...d, id };
          delete copy._id;
          return copy;
        });
        return reply.send(result);
      }
      
      if (key === "endo_settings") {
        const doc = await Settings.findOne({ _key: "global" }).lean();
        if (!doc) return reply.send(null);
        const copy = { ...doc };
        delete (copy as any)._id;
        delete (copy as any)._key;
        return reply.send(copy);
      }
    } catch (err: any) {
      app.log.error(`Failed to fetch dedicated collection for key ${key}: ${err.message}`);
    }

    // Catch-all: Fallback to generic KVStore
    const doc = await KVStore.findOne({ key }).lean();
    if (!doc) return reply.send(null);
    return reply.send(doc.value);
  });

  // PUT /api/storage/:key
  app.put("/api/storage/:key", async (request, reply) => {
    const { key } = request.params as { key: string };
    const body = request.body;

    const dedicatedKeys = new Set([
      "endo_patients",
      "endo_sessions",
      "endo_reports",
      "endo_templates",
      "endo_settings",
    ]);

    try {
      if (key === "endo_patients") {
        await syncCollection(Patient, body, patientFields);
      } else if (key === "endo_sessions") {
        await syncCollection(Session, body, sessionFields);
      } else if (key === "endo_reports") {
        await syncCollection(Report, Array.isArray(body) ? body : [], (r: any) => reportFields(r, toDocId(r)));
      } else if (key === "endo_templates") {
        await syncCollection(Template, body, templateFields);
      } else if (key === "endo_settings") {
        await Settings.findOneAndUpdate(
          { _key: "global" },
          { _key: "global", ...(body as any) },
          { upsert: true }
        );
      }
    } catch (err: any) {
      app.log.error(`Failed to save to dedicated collection for key ${key}: ${err.message}`);
      return reply.code(500).send({ error: `Failed to persist ${key}.` });
    }

    // Only write generic non-collection keys to KVStore (prevents hitting MongoDB 16MB doc limit)
    if (!dedicatedKeys.has(key)) {
      await KVStore.findOneAndUpdate(
        { key },
        { key, value: body },
        { upsert: true },
      );
    }
    return { success: true };
  });

  // DELETE /api/storage/:key
  app.delete("/api/storage/:key", async (request) => {
    const { key } = request.params as { key: string };
    
    try {
      if (key === "endo_patients") {
        await Patient.deleteMany({});
      } else if (key === "endo_sessions") {
        await Session.deleteMany({});
      } else if (key === "endo_reports") {
        await Report.deleteMany({});
      } else if (key === "endo_templates") {
        await Template.deleteMany({});
      } else if (key === "endo_settings") {
        await Settings.deleteMany({ _key: "global" });
      }
    } catch (err: any) {
      app.log.error(`Failed to delete dedicated collection for key ${key}: ${err.message}`);
    }

    await KVStore.deleteOne({ key });
    return { success: true };
  });
}
