import crypto from 'node:crypto';
import multer from 'multer';
import { app } from '../database/index.js';
import { env } from '../config/env.js';
import { storage } from './storage.service.js';
import { assertStorageAvailable, addUsage } from './subscription.service.js';
import { BadRequest } from '../utils/errors.js';

/**
 * Shared handling for small private uploads (receipts, attachments).
 * Files are checked by their first bytes, not only by the declared type,
 * and stored under the tenant's private prefix. Downloads always go through
 * permission-checked endpoints.
 */
export const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1 } });

const SIGNATURES = { 'application/pdf': [0x25, 0x50, 0x44, 0x46], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/jpeg': [0xff, 0xd8, 0xff] };
export const sniffOk = (buf, mime) => !!SIGNATURES[mime] && SIGNATURES[mime].every((b, i) => buf[i] === b);

/** 'image/png' or 'image/jpeg' when the bytes are one of those, else null. */
export const sniffImage = (buf) => (sniffOk(buf, 'image/png') ? 'image/png' : sniffOk(buf, 'image/jpeg') ? 'image/jpeg' : null);

/** Validate an uploaded file; throws a field error on `field` when the type is not allowed. */
export function checkUpload(file, field = 'file') {
  if (!sniffOk(file.buffer, file.mimetype)) throw BadRequest('Only PDF, PNG or JPEG files are allowed', [{ path: field, message: 'Use a PDF, PNG or JPEG file' }]);
}

/**
 * Wider set for task attachments: PDF and images, Office files (zip-based) and plain text or CSV.
 * Returns the content type to store, or throws. Downloads are always sent as attachments with nosniff.
 */
const OFFICE = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function checkAttachment(file, field = 'file') {
  const b = file.buffer;
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (sniffOk(b, 'application/pdf')) return 'application/pdf';
  if (sniffOk(b, 'image/png')) return 'image/png';
  if (sniffOk(b, 'image/jpeg')) return 'image/jpeg';
  if (b.slice(0, 6).toString('latin1') === 'GIF89a' || b.slice(0, 6).toString('latin1') === 'GIF87a') return 'image/gif';
  if (b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (OFFICE[ext] && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return OFFICE[ext];
  if (['txt', 'csv', 'md', 'log'].includes(ext) && !b.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(b); return ext === 'csv' ? 'text/csv' : 'text/plain'; } catch { /* not text */ }
  }
  throw BadRequest('This file type is not allowed', [{ path: field, message: 'Use a PDF, image, Word, Excel, PowerPoint, text or CSV file' }]);
}

/** Store a checked upload and create its File row inside the caller's tenant transaction. */
export async function saveUpload(req, t, file, { ownerType, ownerId, category, folder }) {
  await assertStorageAvailable(req.auth.ctx, file.size, t);
  const id = crypto.randomUUID();
  const key = `tenants/${req.auth.tenantId}/${folder}/${id}`;
  await storage.put(key, file.buffer, file.mimetype);
  const row = await app.File.create({
    id, tenantId: req.auth.tenantId, ownerType, ownerId, storageKey: key,
    filename: file.originalname.replace(/[^\w.\- ()]/g, '_').slice(0, 200) || 'file', mimeType: file.mimetype, sizeBytes: file.size,
    sha256: crypto.createHash('sha256').update(file.buffer).digest('hex'), category, uploadedBy: req.auth.userId,
  }, { transaction: t });
  await addUsage(req.auth.tenantId, 'storage_bytes', file.size, t);
  return row;
}

/** Stream a stored file as a download. */
export async function sendFile(res, file) {
  res.set({ 'Content-Type': file.mimeType, 'Content-Disposition': `attachment; filename="${file.filename}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  (await storage.stream(file.storageKey)).pipe(res);
}
