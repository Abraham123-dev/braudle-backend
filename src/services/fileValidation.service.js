import { fileTypeFromBuffer } from 'file-type';
import { AppError } from '../utils/AppError.js';
import * as StorageService from './storage.service.js';

/**
 * Phase 0 — file validation gate (security/file-validation-gate).
 *
 * Design principle: never trust the client about a file. The browser
 * chooses `contentType` and `filename`, and the presigned PUT goes
 * straight to R2, bypassing Express. So the only trustworthy facts are
 * the ones we ask R2 for (HeadObject) and the ones we read from the
 * bytes themselves (magic-byte sniffing). This gate runs in
 * confirmUpload / completeMultipart, BEFORE quota is charged and
 * BEFORE the worker is queued.
 *
 * What this gate does NOT do (deliberately, see the summary):
 * - It does NOT verify the client-supplied SHA-256 `fileHash`. A
 *   presigned PUT's ETag is an MD5 (or a multipart composite), not a
 *   SHA-256, so the hash cannot be checked from R2 metadata. The
 *   worker recomputes SHA-256 from the downloaded bytes and that
 *   recomputed hash is the authoritative one — it overwrites whatever
 *   the client sent when the document becomes ready. The client hash
 *   stored at confirm time is only a placeholder: startup orphan
 *   cleanup (server.js) deletes pending documents with no fileHash,
 *   so a confirmed upload must carry one to survive a restart while
 *   it waits in the queue. Treat it as unverified, never as proof.
 * - It does NOT scan for malware (no antivirus in Phase 0 — that is
 *   Phase 2, ClamAV). It proves the file is the claimed *type* and
 *   within the size limit; a malicious-but-well-formed PDF still needs
 *   a scanner and a sandboxed worker.
 */

export const ALLOWED_CONTENT_TYPES = {
  'application/pdf': { type: 'pdf', extensions: ['.pdf'] },
  'image/png': { type: 'image', extensions: ['.png'] },
  'image/jpeg': { type: 'image', extensions: ['.jpg', '.jpeg'] },
  'image/webp': { type: 'image', extensions: ['.webp'] },
};

const MB = 1024 * 1024;

// Size limits, in MB — the same numbers the retired legacy controller
// used (PDF 10/25/50 MB by plan, images 10 MB). Pro/admin/dev are NOT
// unlimited here: the legacy cap for pro PDFs was 50 MB, and an
// unbounded worker download is the DoS this gate is closing.
const PDF_SIZE_LIMIT_MB = { free: 10, plus: 25, pro: 50, admin: 50 };
const IMAGE_SIZE_LIMIT_MB = 10;

export const getMaxUploadBytes = ({ type, plan = 'free', role, isDev = false }) => {
  if (type !== 'pdf') return IMAGE_SIZE_LIMIT_MB * MB;
  if (isDev) return PDF_SIZE_LIMIT_MB.pro * MB;
  if (role === 'admin') return PDF_SIZE_LIMIT_MB.admin * MB;
  return (PDF_SIZE_LIMIT_MB[plan] ?? PDF_SIZE_LIMIT_MB.free) * MB;
};

/**
 * Cross-check a claimed content type against the filename extension.
 * Throws 400 on any mismatch. Call this at presign / initiate time,
 * before a Document or an R2 key is created.
 */
export const resolveUploadType = (contentType, filename) => {
  const allowed = ALLOWED_CONTENT_TYPES[contentType];
  if (!allowed) {
    throw new AppError('Only PDF, PNG, JPEG and WebP files are allowed', 400);
  }
  const name = String(filename || '').toLowerCase();
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  if (!allowed.extensions.includes(extension)) {
    throw new AppError(
      `Filename extension "${extension || '(none)'}" does not match content type ${contentType}`,
      400
    );
  }
  return { type: allowed.type, contentType, extension };
};

/**
 * The validated content type for a stored document, derived from its
 * R2 key extension (never from a client-supplied string). Returns null
 * when the key has no recognised extension.
 */
export const contentTypeForDocument = (document) => {
  const key = String(document?.fileKey || '').toLowerCase();
  const extension = key.includes('.') ? key.slice(key.lastIndexOf('.')) : '';
  for (const [mime, info] of Object.entries(ALLOWED_CONTENT_TYPES)) {
    if (info.extensions.includes(extension)) return mime;
  }
  return null;
};

/**
 * The verify gate. Throws AppError(400) on the first failing check;
 * callers must delete the R2 object, mark the document failed, and
 * NOT queue the worker. Returns the verified facts on success.
 *
 * Checks, in order (cheapest first):
 *  1. The object exists in R2 (HeadObject) — a confirm with no upload
 *     behind it is rejected instead of queueing a worker on nothing.
 *  2. Its size is within the plan limit.
 *  3. Its stored Content-Type is the validated type for this document.
 *  4. Its first 4 KB sniff as that type (magic bytes, via `file-type`)
 *     — a renamed .exe / .html / .svg claiming to be a PDF is caught here.
 */
export const verifyUploadedObject = async ({ key, document, plan = 'free', role, isDev = false }) => {
  const expectedContentType = contentTypeForDocument(document);
  if (!expectedContentType) {
    throw new AppError('Unsupported file type for this document', 400);
  }
  const maxBytes = getMaxUploadBytes({ type: document.type, plan, role, isDev });

  let head;
  try {
    head = await StorageService.headObject(key);
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === 'NoSuchKey' || err?.name === 'NotFound' || status === 404) {
      throw new AppError('No file was uploaded for this document', 400);
    }
    throw err;
  }

  const size = head.ContentLength;
  if (size === undefined || size === null || size <= 0) {
    throw new AppError('Uploaded file is empty', 400);
  }
  if (size > maxBytes) {
    throw new AppError(
      `File is too large. Maximum size is ${Math.round(maxBytes / MB)} MB for your plan.`,
      400
    );
  }
  if (head.ContentType && head.ContentType !== expectedContentType) {
    throw new AppError(
      `Stored content type (${head.ContentType}) does not match the expected type (${expectedContentType})`,
      400
    );
  }

  const firstBytes = await StorageService.getObjectRange(key, 0, 4095);
  const detected = await fileTypeFromBuffer(firstBytes);
  if (!detected || detected.mime !== expectedContentType) {
    throw new AppError(
      `File contents do not match ${expectedContentType} (detected: ${detected?.mime || 'unknown'}). The file may have been renamed to hide its real type.`,
      400
    );
  }

  return {
    size,
    contentType: head.ContentType || expectedContentType,
    detectedMime: detected.mime,
    detectedExt: detected.ext,
  };
};
