import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../utils/AppError.js';
import { subscribeToProgress, unsubscribeFromProgress } from '../config/redisPubSub.js';
import User from '../models/User.model.js';
import Document from '../models/Document.model.js';
import Session from '../models/Session.model.js';
import Conversation from '../models/Conversation.model.js';
import Quiz from '../models/Quiz.model.js';
import FlashcardDeck from '../models/FlashcardDeck.model.js';
import StudentProfile from '../models/StudentProfile.model.js';
import MasteryConcept from '../models/MasteryConcept.model.js';
import * as StorageService from '../services/storage.service.js';
import { resolveUploadType, verifyUploadedObject, contentTypeForDocument } from '../services/fileValidation.service.js';
import { extractionQueue } from '../queues/document.queue.js';
import { env } from '../config/env.js';
import { deleteCached, CACHE_KEYS } from '../utils/cache.js';
import { canConfirmUpload, isActiveMultipartSession, isOwnedUploadSession } from '../utils/uploadSession.js';
import { getDailyUploadLimit, resetDailyUploadQuota } from '../services/quota.service.js';

/**
 * Handles document upload, R2 storage, and background task queuing
 *
 * Phase 0 note: the legacy multer `uploadDocument` handler was deleted
 * (security/file-validation-gate). Its route returns 410 Gone, it trusted
 * `file.mimetype`, and it contained a global hash-dedup copy. All uploads
 * now go through the presigned / multipart paths, which are validated by
 * src/services/fileValidation.service.js before the worker is queued.
 */

export const getDocuments = asyncHandler(async (req, res) => {
  // Library cards are only for uploads that actually completed. A document
  // whose upload never completed (still presigned/aborted, still pending,
  // never confirmed) has no content to study, so it must not appear as a
  // library card — the frontend resumes such an upload through
  // GET /api/documents/:id/upload-status instead. Confirmed documents
  // (uploadState 'completed', even while still pending/processing) ARE
  // returned, as are failed ones — a failed card is existing behaviour
  // the user can see and delete. getDocuments is only called by the
  // GET /api/documents library route (verified by repo search: no other
  // backend caller), so this filter cannot affect sessions, quizzes,
  // or the dashboard (which only reads documents with misconceptions).
  const documents = await Document.find({
    userId: req.user.id,
    $nor: [
      {
        uploadState: { $ne: 'completed' },
        processingStatus: 'pending',
        uploadConfirmedAt: { $exists: false },
      },
    ],
  })
    .select('-rawText -chunks -chunkEmbeddings -knowledgeCache -conceptMap -detailedSummary')
    .sort({ createdAt: -1 })
    .lean(); // Return plain JS objects — faster than Mongoose documents for read-only lists

  // Allow the browser to serve this from cache for up to 30 seconds on repeat
  // navigations (e.g. home → library → home). 'private' means CDN won't cache it.
  res.set('Cache-Control', 'private, max-age=30');

  return res.status(200).json(documents);
});

export const getDocument = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);

  if (!document) throw new AppError('Document not found', 404);
  if (document.userId.toString() !== req.user.id) throw new AppError('Forbidden: Access denied', 403);

  return res.status(200).json(document);
});

export const getDocumentStatus = asyncHandler(async (req, res) => {
  // This endpoint is polled while a worker changes the document state.
  // A cached 304 response can make the frontend display an old processing stage.
  res.set('Cache-Control', 'no-store');

  const document = await Document.findById(req.params.id)
    .select('processingStatus processingStage processingError knowledgeCacheStatus topics summary userId');

  if (!document) throw new AppError('Document not found', 404);
  if (document.userId.toString() !== req.user.id) throw new AppError('Forbidden: Access denied', 403);

  return res.status(200).json({
    documentId: document._id,
    processingStatus: document.processingStatus,
    processingStage: document.processingStage,
    ...(document.processingStatus === 'failed' && document.processingError
      ? { processingError: document.processingError }
      : {}),
    knowledgeCacheStatus: document.knowledgeCacheStatus,
    // Returned once stage reaches 'ready' — frontend uses these to render the welcome card
    topics: document.topics,
    summary: document.summary,
  });
});

/**
 * Reports the state of a document's upload session so the frontend can
 * resume an interrupted multipart upload instead of starting over.
 * GET /api/documents/:id/upload-status
 *
 * For an active multipart session it lists the parts R2 already has
 * (ListParts — part numbers + ETags actually stored), so the frontend
 * only needs to re-presign and re-upload the missing ones. `totalParts`
 * is returned when the frontend supplied it at initiate time, together
 * with the derived `missingPartNumbers`.
 */
export const getUploadStatus = asyncHandler(async (req, res) => {
  // Never cache: the part list changes as parts land in R2.
  res.set('Cache-Control', 'no-store');

  const document = await Document.findById(req.params.id)
    .select('userId title type fileKey fileUrl multipartUploadId totalParts uploadState uploadConfirmedAt processingStatus processingStage processingError createdAt');

  if (!document) throw new AppError('Document not found', 404);
  if (document.userId.toString() !== req.user.id) throw new AppError('Forbidden: Access denied', 403);

  const hasActiveSession = isActiveMultipartSession(document);
  let uploadedParts = [];
  let sessionExpired = false;

  if (hasActiveSession) {
    try {
      uploadedParts = await StorageService.listMultipartParts(document.fileKey, document.multipartUploadId);
    } catch (err) {
      // R2 drops multipart sessions (e.g. bucket lifecycle abort, or the
      // upload was completed/aborted out of band). The document record
      // survives, but there is nothing left to resume on R2.
      if (err?.name === 'NoSuchUpload' || err?.Code === 'NoSuchUpload') {
        sessionExpired = true;
      } else {
        throw err;
      }
    }
  }

  const uploadedPartNumbers = uploadedParts.map((p) => p.partNumber).sort((a, b) => a - b);
  const totalParts = document.totalParts || null;
  const missingPartNumbers = totalParts
    ? Array.from({ length: totalParts }, (_, i) => i + 1).filter((n) => !uploadedPartNumbers.includes(n))
    : [];

  return res.status(200).json({
    documentId: document._id,
    title: document.title,
    type: document.type,
    fileKey: document.fileKey,
    fileUrl: document.fileUrl,
    uploadState: document.uploadState,
    processingStatus: document.processingStatus,
    processingStage: document.processingStage,
    ...(document.processingStatus === 'failed' && document.processingError
      ? { processingError: document.processingError }
      : {}),
    uploadConfirmedAt: document.uploadConfirmedAt || null,
    // True only while a multipart session is live on BOTH sides (Mongo
    // record + R2). Single-file presigned uploads have no multipart
    // session: retry the PUT while its 15-minute URL is valid instead.
    hasActiveSession: hasActiveSession && !sessionExpired,
    sessionExpired,
    resumable: hasActiveSession && !sessionExpired,
    uploadId: document.multipartUploadId || null,
    uploadedParts,
    uploadedPartNumbers,
    totalParts,
    totalPartsKnown: totalParts !== null,
    missingPartNumbers,
  });
});

export const deleteDocument = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);

  if (!document) throw new AppError('Document not found', 404);
  if (document.userId.toString() !== req.user.id) throw new AppError('Forbidden: Access denied', 403);

  const fileKey = document.fileKey;

  // 1. Identify all related sessions
  const sessions = await Session.find({ documentId: document._id }).select('_id');
  const sessionIds = sessions.map(s => s._id);

  // 2. Cascade delete all linked records to prevent database orphan accumulation:
  // Conversations -> Quizzes -> Sessions -> Decks -> MasteryConcepts -> Saved Flashcards -> Document
  await Conversation.deleteMany({ sessionId: { $in: sessionIds } });
  await Quiz.deleteMany({ sessionId: { $in: sessionIds } });
  await Session.deleteMany({ documentId: document._id });
  await FlashcardDeck.deleteMany({ documentId: document._id });
  await MasteryConcept.deleteMany({ documentId: document._id });

  // Remove this document's flashcards from ALL student profiles, not just the owner.
  // Without the userId filter, this handles future sharing scenarios and prevents
  // orphaned savedFlashcards entries that reference a deleted document.
  await StudentProfile.updateMany(
    { 'savedFlashcards.documentId': document._id },
    { $pull: { savedFlashcards: { documentId: document._id } } }
  );

  await document.deleteOne();

  // 3. Invalidate dashboard performance cache
  await deleteCached(CACHE_KEYS.DASHBOARD_PERF(req.user.id));

  // 4. Cleanup R2 storage with retry — fire-and-forget so the HTTP response is instant.
  // A plain .catch() previously swallowed failures silently, leaving orphaned files in R2.
  // Now we retry up to 3 times with exponential backoff and log a structured warning if
  // all attempts fail so the file key can be audited/cleaned manually.
  (async () => {
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        await StorageService.deleteFromR2(fileKey);
        return; // success
      } catch (err) {
        if (attempt === MAX_ATTEMPTS) {
          // All retries exhausted — log with the file key for manual cleanup audit
          console.error(
            `[DELETE DOC] R2 delete failed after ${MAX_ATTEMPTS} attempts. ` +
            `File key: ${fileKey}. Error: ${err.message}`
          );
        } else {
          // Exponential backoff: 500ms, 1000ms between attempts
          await new Promise(resolve => setTimeout(resolve, 500 * attempt));
        }
      }
    }
  })();

  return res.status(200).json({ message: 'Document deleted successfully' });
});


/**
 * Generates a presigned URL for direct upload to Cloudflare R2
 */
export const getPresignedUrl = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { title, subject, filename, contentType, fileHash } = req.body;

  // Phase 0: content type + extension must agree with the allowlist.
  // Zod already rejected non-allowlisted types; this cross-checks the
  // filename extension against the type (a .html file claiming to be a
  // PDF is rejected here, before any Document or R2 key is created).
  const { type } = resolveUploadType(contentType, filename);
  const isPdf = type === 'pdf';

  // Instant deduplication check (bypasses R2 upload and daily limits)
  if (fileHash) {
    // Check if this user has already uploaded this document in their library
    const duplicateForUser = await Document.findOne({
      userId,
      fileHash,
    });
    if (duplicateForUser) {
      throw new AppError("This document has already been uploaded to your library.", 400);
    }

    // Phase 0: the dedup lookup below used to be GLOBAL — any user who
    // sent the SHA-256 of a public file (a textbook, a past paper) was
    // handed a copy of another student's fully processed document
    // (rawText, chunks, summaries, knowledge cache). That cross-user
    // copy is deleted. Only the caller's own documents are ever matched
    // here; the worker's dedup is still global (see the Phase 0 summary
    // — that instance is flagged as a follow-up, not fixed here).
    // NOTE: a client-supplied fileHash is unverified at this point. A
    // wrong hash only affects this user's own instant-copy check; the
    // worker recomputes the real SHA-256 and that is authoritative.
  }

  const countField = isPdf ? 'uploadCount.pdf' : 'uploadCount.image';

  // ── Limit check only (no increment yet — we increment in confirmUpload after
  // the R2 upload succeeds, preventing quota loss on failed uploads) ──────────
  const userRecord = await User.findById(userId);
  if (!userRecord) throw new AppError('User not found', 404);
  const resetUser = await resetDailyUploadQuota(userId);
  const quotaUser = resetUser || userRecord;
  const plan = quotaUser.plan || 'free';

  if (isPdf) {
    const limit = getDailyUploadLimit(plan, quotaUser.role, env.nodeEnv === 'development');

    if (quotaUser.uploadCount.pdf >= limit) {
      throw new AppError(`You've reached your maximum daily limit of ${limit} PDF uploads for the ${plan.toUpperCase()} plan.`, 429);
    }
  }

  const sanitizedName = StorageService.sanitizeFilename(filename);
  const fileKey = `uploads/${userId}/${Date.now()}-${sanitizedName}`;
  const publicDomain = env.cfR2.publicUrl.replace(/^https?:\/\//, '');
  const fileUrl = `https://${publicDomain}/${fileKey}`;

  // Generate presigned PUT URL and create pending Document record
  const uploadUrl = await StorageService.getPresignedPutUrl(fileKey, contentType);

  const document = await Document.create({
    userId,
    title: title || filename,
    subject,
    type,
    fileUrl,
    fileKey,
    processingStatus: 'pending',
    uploadState: 'presigned',
  });

  return res.status(200).json({
    documentId: document._id,
    uploadUrl,
    fileKey,
    fileUrl,
    message: 'Presigned upload URL generated successfully. Upload your file directly to this URL.',
  });
});

/**
 * Confirms that a direct upload was successfully completed
 * and queues the background parsing job
 */
export const confirmUpload = asyncHandler(async (req, res) => {
  const { documentId, fileHash } = req.body;
  const userId = req.user.id;

  const document = await Document.findOne({ _id: documentId, userId });
  if (!document) {
    throw new AppError('Document not found', 404);
  }

  // A document whose validation already failed is not "already confirmed"
  // — report the failure honestly instead of the generic confirmed message.
  if (document.processingStatus === 'failed') {
    return res.status(200).json({
      documentId: document._id,
      status: 'failed',
      ...(document.processingError ? { processingError: document.processingError } : {}),
      message: 'Upload failed validation and was not confirmed.',
      idempotent: true,
    });
  }

  // A multipart upload is completed via /multipart/complete, not here.
  // Confirming one early would run the validation gate against a key
  // whose object does not exist yet (parts are not assembled), mark the
  // document failed, and destroy a resumable session.
  if (document.multipartUploadId && document.uploadState !== 'completed') {
    throw new AppError(
      document.uploadState === 'aborted'
        ? 'Upload session was aborted. Initiate a new upload to retry.'
        : 'This document uses a multipart upload. Resume it via GET /api/documents/:id/upload-status and complete it via POST /api/documents/multipart/complete.',
      400
    );
  }

  // A retry after confirmation is safe and returns the existing state without
  // consuming another quota slot or adding another job.
  if (!canConfirmUpload(document)) {
    return res.status(200).json({
      documentId: document._id,
      status: document.processingStatus,
      message: 'Upload was already confirmed.',
      idempotent: true,
    });
  }

  const user = await User.findById(userId);
  if (!user) {
    throw new AppError('User not found', 404);
  }
  const resetUser = await resetDailyUploadQuota(userId);
  const quotaUser = resetUser || user;

  const plan = quotaUser.plan || 'free';
  const isPdf = document.type === 'pdf';
  const countField = isPdf ? 'uploadCount.pdf' : 'uploadCount.image';

  // ── Phase 0 file-validation gate ──────────────────────────────────────
  // Before claiming quota or queueing the worker, prove the file in R2
  // is what the client claimed: it exists, it is within the plan size
  // limit, its stored Content-Type matches, and its first 4 KB sniff
  // as that type (magic bytes). On failure the untrusted object is
  // deleted, the document is marked failed, and nothing is queued or
  // charged. This runs BEFORE the atomic claim below, so a rejected
  // upload costs the user no quota slot.
  try {
    await verifyUploadedObject({
      key: document.fileKey,
      document,
      plan,
      role: quotaUser.role,
      isDev: env.nodeEnv === 'development',
    });
  } catch (verifyErr) {
    await StorageService.deleteFromR2(document.fileKey).catch(() => {});
    await Document.findOneAndUpdate(
      { _id: documentId, userId },
      { $set: { processingStatus: 'failed', processingStage: 'failed', processingError: verifyErr.message } }
    );
    throw verifyErr;
  }

  const isUnlimitedPdf = !isPdf
    || env.nodeEnv === 'development'
    || quotaUser.role === 'admin'
    || plan === 'pro';
  const limit = getDailyUploadLimit(plan, quotaUser.role, env.nodeEnv === 'development');
  const quotaFilter = isUnlimitedPdf
    ? { _id: userId }
    : { _id: userId, 'uploadCount.pdf': { $lt: limit } };

  // Claim the upload atomically. Only the request that changes this document
  // from presigned to completed may consume quota and enqueue work.
  const claimedDocument = await Document.findOneAndUpdate(
    {
      _id: documentId,
      userId,
      uploadState: { $in: ['presigned', null] },
      uploadConfirmedAt: { $exists: false },
      processingStatus: 'pending',
    },
    {
      $set: {
        uploadState: 'completed',
        uploadConfirmedAt: new Date(),
        // NOTE (Phase 0): a client-supplied fileHash is UNVERIFIED — it
        // is stored here only as a placeholder, because startup orphan
        // cleanup (server.js) deletes pending documents with no fileHash,
        // and a confirmed upload must survive a restart while it waits
        // in the queue. The worker recomputes SHA-256 from the downloaded
        // bytes and overwrites this value when the document becomes
        // ready; that recomputed hash is the authoritative one.
        ...(fileHash ? { fileHash } : {}),
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimedDocument) {
    const currentDocument = await Document.findOne({ _id: documentId, userId });
    return res.status(200).json({
      documentId,
      status: currentDocument?.processingStatus || 'pending',
      message: 'Upload was already confirmed.',
      idempotent: true,
    });
  }

  const updatedUser = await User.findOneAndUpdate(
    quotaFilter,
    { $inc: { [countField]: 1 }, $set: { lastUploadDate: new Date() } },
    { returnDocument: 'after' }
  );

  if (!updatedUser) {
    await Document.findOneAndUpdate(
      { _id: documentId, userId, uploadState: 'completed', processingStatus: 'pending' },
      { $set: { uploadState: 'presigned' }, $unset: { uploadConfirmedAt: 1, fileHash: 1 } }
    );
    throw new AppError(`You've reached your maximum daily limit of ${limit} PDF uploads for the ${plan.toUpperCase()} plan.`, 429);
  }

  try {
    // Queue the background processing job
    await extractionQueue.add('process-document', {
      documentId: claimedDocument._id,
      fileKey: claimedDocument.fileKey,
      userId: claimedDocument.userId,
      plan
    }, {
      jobId: `document-${claimedDocument._id}`,
      attempts: 2,
      backoff: { type: 'exponential', delay: 5000 },
      timeout: 300000 // 5 minutes
    });
  } catch (queueErr) {
    // If queuing fails, roll back counter and delete the orphan doc
    await User.findByIdAndUpdate(userId, { $inc: { [countField]: -1 } });
    await Document.findOneAndUpdate(
      { _id: documentId, userId, uploadState: 'completed', processingStatus: 'pending' },
      { $set: { uploadState: 'presigned' }, $unset: { uploadConfirmedAt: 1, fileHash: 1 } }
    );
    throw queueErr;
  }

  return res.status(200).json({
    documentId: claimedDocument._id,
    status: 'pending',
    message: 'Upload confirmed! BRAUDLE is studying your notes in the background now.',
  });
});

/**
 * Initiates a multipart upload session with R2
 */
export const initiateMultipart = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { title, subject, filename, contentType, totalParts } = req.body;

  // Phase 0: same allowlist cross-check as the single-file presign path.
  // Zod already rejected non-allowlisted types; this checks the filename
  // extension against the type, before any quota is charged.
  const { type } = resolveUploadType(contentType, filename);
  const isPdf = type === 'pdf';
  const countField = isPdf ? 'uploadCount.pdf' : 'uploadCount.image';

  let user;
  if (isPdf) {
    const userRecord = await User.findById(userId);
    if (!userRecord) throw new AppError('User not found', 404);
    const resetUser = await resetDailyUploadQuota(userId);
    const quotaUser = resetUser || userRecord;
    const plan = quotaUser.plan || 'free';
    const limit = getDailyUploadLimit(plan, quotaUser.role, env.nodeEnv === 'development');

    user = await User.findOneAndUpdate(
      { 
        _id: userId, 
        'uploadCount.pdf': { $lt: limit } 
      },
      { 
        $inc: { 'uploadCount.pdf': 1 },
        $set: { lastUploadDate: new Date() }
      },
      { returnDocument: 'after' }
    );

    if (!user) {
      throw new AppError(`You've reached your maximum daily limit of ${limit} PDF uploads for the ${plan.toUpperCase()} plan.`, 429);
    }
  } else {
    // Images are unlimited
    await resetDailyUploadQuota(userId);
    user = await User.findByIdAndUpdate(
      userId,
      { 
        $inc: { 'uploadCount.image': 1 },
        $set: { lastUploadDate: new Date() }
      },
      { returnDocument: 'after' }
    );
    if (!user) {
      throw new AppError('User not found', 404);
    }
  }

  const sanitizedName = StorageService.sanitizeFilename(filename);
  const fileKey = `uploads/${userId}/${Date.now()}-${sanitizedName}`;
  const publicDomain = env.cfR2.publicUrl.replace(/^https?:\/\//, '');
  const fileUrl = `https://${publicDomain}/${fileKey}`;

  let uploadId;
  let document;

  try {
    uploadId = await StorageService.initiateMultipartUpload(fileKey, contentType);

    document = await Document.create({
      userId,
      title: title || filename,
      subject,
      type,
      fileUrl,
      fileKey,
      multipartUploadId: uploadId,
      // Stored so GET /:id/upload-status can report missing part numbers.
      ...(totalParts ? { totalParts } : {}),
      uploadState: 'presigned',
      processingStatus: 'pending',
    });

    return res.status(200).json({
      documentId: document._id,
      uploadId,
      fileKey,
      fileUrl,
      message: 'Multipart upload initiated successfully.',
    });
  } catch (error) {
    await User.findByIdAndUpdate(userId, { $inc: { [countField]: -1 } });
    throw error;
  }
});

/**
 * Generates presigned URLs for specific parts of a multipart upload
 */
export const presignParts = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { uploadId, fileKey, partNumbers } = req.body;

  const document = await Document.findOne({
    userId,
    fileKey,
    multipartUploadId: uploadId,
    uploadState: 'presigned',
    processingStatus: 'pending',
  }).select('_id');

  if (!document) {
    throw new AppError('Invalid or expired upload session', 404);
  }

  const parts = [];
  for (const partNumber of partNumbers) {
    const uploadUrl = await StorageService.getPresignedUploadPartUrl(fileKey, uploadId, partNumber);
    parts.push({ partNumber, uploadUrl });
  }

  return res.status(200).json({ parts });
});

/**
 * Completes a multipart upload, registers it in R2, and queues background processing
 */
export const completeMultipart = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { documentId, uploadId, fileKey, parts } = req.body;

  const document = await Document.findOne({ _id: documentId, userId });
  if (!document) {
    throw new AppError('Document not found', 404);
  }

  if (!isOwnedUploadSession(document, { userId, fileKey, uploadId })) {
    throw new AppError('Invalid upload session', 400);
  }

  if (document.uploadState === 'completed' && document.processingStatus === 'pending') {
    // Idempotent retry: the first attempt may have claimed the document
    // but crashed before queueing the worker job, so re-queueing here is
    // the recovery path. BullMQ dedupes on jobId, so this cannot enqueue
    // a second job for the same document — and if queueing fails (e.g.
    // Redis is briefly down) the retry must still answer 200 with the
    // existing result, not a 500; the job can be re-queued by a later
    // retry. No quota is touched on this path: it was charged at initiate.
    try {
      const user = await User.findById(userId);
      const plan = user?.plan || 'free';
      await extractionQueue.add('process-document', {
        documentId: document._id,
        fileKey: document.fileKey,
        userId: document.userId,
        plan,
      }, {
        jobId: `document-${document._id}`,
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        timeout: 300000,
      });
    } catch (queueErr) {
      console.error(`[COMPLETE MULTIPART] Idempotent re-queue failed for doc ${document._id}:`, queueErr.message);
    }

    return res.status(200).json({
      documentId: document._id,
      status: document.processingStatus,
      fileUrl: document.fileUrl,
      message: 'Multipart upload was already completed.',
      idempotent: true,
    });
  }

  if (document.uploadState === 'completed' || document.processingStatus !== 'pending') {
    // A validation failure is not "already completed" — report it honestly.
    if (document.processingStatus === 'failed') {
      return res.status(200).json({
        documentId: document._id,
        status: 'failed',
        fileUrl: document.fileUrl,
        ...(document.processingError ? { processingError: document.processingError } : {}),
        message: 'Multipart upload failed validation and was not completed.',
        idempotent: true,
      });
    }
    return res.status(200).json({
      documentId: document._id,
      status: document.processingStatus,
      fileUrl: document.fileUrl,
      message: 'Multipart upload was already completed.',
      idempotent: true,
    });
  }

  // An aborted session has no parts left on R2 (abort deletes them), so
  // completing it can never succeed — the client must initiate a new one.
  if (document.uploadState === 'aborted') {
    throw new AppError('Upload session was aborted. Initiate a new multipart upload to retry.', 400);
  }

  // Complete the upload on R2. If a previous attempt already assembled
  // the object but crashed before the atomic claim below, R2 answers
  // NoSuchUpload for the spent uploadId — the assembled object is still
  // there, so continue with it instead of failing the retry.
  let fileUrl;
  try {
    fileUrl = await StorageService.completeMultipartUpload(fileKey, uploadId, parts);
  } catch (r2Err) {
    const isNoSuchUpload = r2Err?.name === 'NoSuchUpload' || r2Err?.Code === 'NoSuchUpload';
    if (!isNoSuchUpload) throw r2Err;
    try {
      await StorageService.headObject(fileKey);
    } catch {
      throw r2Err;
    }
    const publicDomain = env.cfR2.publicUrl.replace(/^https?:\/\//, '');
    fileUrl = `https://${publicDomain}/${fileKey}`;
  }

  // ── Phase 0 file-validation gate ──────────────────────────────────────
  // Same gate as confirmUpload, run after R2 assembles the object but
  // BEFORE the document is claimed and the worker is queued. The
  // HeadObject size check here is also the total-size cap for the
  // multipart upload (the parts themselves are 5 MB+ each, so a part
  // count cap alone cannot bound the total). On failure the assembled
  // object is deleted, the document is marked failed, and the quota
  // slot charged at initiate time is refunded.
  const verifyUser = await User.findById(userId);
  const verifyPlan = verifyUser?.plan || 'free';
  const isPdfForGate = document.type === 'pdf';
  const countFieldForGate = isPdfForGate ? 'uploadCount.pdf' : 'uploadCount.image';
  try {
    await verifyUploadedObject({
      key: fileKey,
      document,
      plan: verifyPlan,
      role: verifyUser?.role,
      isDev: env.nodeEnv === 'development',
    });
  } catch (verifyErr) {
    await StorageService.deleteFromR2(fileKey).catch(() => {});
    await Document.findOneAndUpdate(
      { _id: documentId, userId },
      { $set: { processingStatus: 'failed', processingStage: 'failed', processingError: verifyErr.message } }
    );
    await User.findByIdAndUpdate(userId, { $inc: { [countFieldForGate]: -1 } });
    throw verifyErr;
  }

  // Claim completion atomically so concurrent retries cannot enqueue duplicate jobs.
  const completedDocument = await Document.findOneAndUpdate(
    {
      _id: documentId,
      userId,
      fileKey,
      multipartUploadId: uploadId,
      uploadState: 'presigned',
      processingStatus: 'pending',
    },
    {
      $set: {
        fileUrl,
        uploadState: 'completed',
        uploadConfirmedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );

  if (!completedDocument) {
    const currentDocument = await Document.findOne({ _id: documentId, userId });
    return res.status(200).json({
      documentId,
      status: currentDocument?.processingStatus || 'pending',
      fileUrl: currentDocument?.fileUrl,
      message: 'Multipart upload was already completed.',
      idempotent: true,
    });
  }

  const user = await User.findById(userId);
  const plan = user?.plan || 'free';

  // Bug fix: completeMultipart was the only upload path that queued jobs without
  // explicit options, falling back to BullMQ defaults (3 attempts, 1s delay, no timeout).
  // Large files uploaded via multipart need the same resilience as other upload paths.
  await extractionQueue.add('process-document', {
    documentId: completedDocument._id,
    fileKey: completedDocument.fileKey,
    userId: completedDocument.userId,
    plan,
  }, {
    jobId: `document-${completedDocument._id}`,
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
    timeout: 300000, // 5 minutes — multipart files are large, give the worker time
  });

  return res.status(200).json({
    documentId: completedDocument._id,
    status: 'pending',
    fileUrl,
    message: 'Multipart upload completed! BRAUDLE is studying your notes in the background now.',
  });
});

/**
 * Aborts a multipart upload session and refunds the quota slot charged at
 * initiate time. The document is left resumable, not failed: uploadState
 * becomes 'aborted' while processingStatus stays 'pending' — only a real
 * validation/processing failure may set processingStatus to 'failed'.
 * (The R2 session itself is gone after abort, so "resume" means starting
 * a fresh multipart session for the same file, not re-presigning the old
 * uploadId.)
 */
export const abortMultipart = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { documentId, uploadId, fileKey } = req.body;

  const document = await Document.findOne({ _id: documentId, userId });
  if (!document) {
    throw new AppError('Document not found', 404);
  }

  // Re-aborting an already-aborted session is a no-op success — and it
  // must NOT refund the quota a second time (the first abort refunded it).
  if (document.uploadState === 'aborted') {
    return res.status(200).json({
      success: true,
      message: 'Multipart upload was already aborted.',
      idempotent: true,
    });
  }

  if (
    !isOwnedUploadSession(document, { userId, fileKey, uploadId })
    || document.uploadState !== 'presigned'
  ) {
    throw new AppError('Invalid or expired upload session', 400);
  }

  const isPdf = document.type === 'pdf';
  const countField = isPdf ? 'uploadCount.pdf' : 'uploadCount.image';

  try {
    // Abort on R2
    await StorageService.abortMultipartUpload(fileKey, uploadId);
  } catch (r2Err) {
    console.error('Error aborting multipart on R2:', r2Err);
  }

  // Roll back the MongoDB document and the quota slot charged at initiate.
  // NOTE (resumable uploads): an abort is NOT a failure. processingStatus
  // stays 'pending' and processingStage is untouched. The document record
  // survives so the frontend can show the aborted upload and start a fresh
  // session for the same file.
  await Document.findOneAndUpdate(
    { _id: documentId, userId, uploadState: 'presigned' },
    { $set: { uploadState: 'aborted' } }
  );
  await User.findByIdAndUpdate(userId, { $inc: { [countField]: -1 } });

  return res.status(200).json({
    success: true,
    message: 'Multipart upload aborted and resources cleaned up.',
  });
});

/**
 * Retrieves the concept map for a document.
 * If not already generated, it dynamically builds it using cached concepts and topics.
 * GET /api/documents/:id/concept-map
 */
export const getDocumentConceptMap = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { id } = req.params;

  const document = await Document.findById(id);
  if (!document) {
    throw new AppError('Document not found', 404);
  }

  // Ensure user owns document
  if (document.userId.toString() !== userId) {
    throw new AppError('Forbidden: Access denied', 403);
  }

  // 1. If concept map exists, return it
  if (document.conceptMap && document.conceptMap.chapters && document.conceptMap.chapters.length > 0) {
    return res.status(200).json({
      status: 'success',
      conceptMap: document.conceptMap
    });
  }

  if (document.conceptMapStatus === 'generating') {
    return res.status(202).json({
      status: 'generating',
      message: 'Concept map is currently being generated. Please check back shortly.'
    });
  }

  // 2. Lazy Generation Fallback
  console.log(`[CONCEPT MAP] Lazy generating map for document: ${id}`);
  const cache = document.knowledgeCache || {};
  const examTopics = cache.examTopics || [];
  const concepts = cache.concepts || [];

  try {
    document.conceptMapStatus = 'generating';
    await document.save();

    const { generateAIResponse } = await import('../services/ai.service.js');
    const { parseAIJson } = await import('../utils/parseAIJson.js');

    let prompt = '';

    // If we have concepts in DB cache, build curriculum map from cache (fast/efficient)
    if (concepts.length > 0) {
      prompt = `You are an expert curriculum designer.
Analyze the following document topics and key concepts and structure them into a hierarchical learning map (Subject ➔ Chapters/Topics ➔ Concepts).

Subject Title: "${document.title}"

Exam/Major Topics: ${JSON.stringify(examTopics)}
Key Concepts: ${JSON.stringify(concepts.map(c => ({ name: c.name, explanation: c.explanation })))}

Organize this information into a logical, hierarchical structure suitable for visual exploration. Group each concept under its most relevant exam topic/chapter. If an exam topic doesn't have matching concepts from the list, you can define 1-2 important concepts for it.

Return ONLY a valid JSON object matching this schema. No markdown code blocks, no explanation, no trailing characters.

Schema:
{
  "title": "Subject Title",
  "chapters": [
    {
      "id": "ch-1",
      "title": "Chapter/Topic Title",
      "summary": "Short 1-sentence recap...",
      "concepts": [
        {
          "id": "concept-1.1",
          "name": "Concept Name",
          "explanation": "Brief 1-sentence definition..."
        }
      ]
    }
  ]
}
`;
    } else if (document.chunks && document.chunks.length > 0) {
      // Fallback: If knowledgeCache is empty, generate map directly from document chunks (NotebookLM style)
      console.log(`[CONCEPT MAP] knowledgeCache empty, fallback to raw chunk ingestion mapping.`);
      const sampleText = document.chunks.slice(0, 15).join('\n\n');
      prompt = `You are an expert curriculum designer.
Analyze the following document text and structure it into a hierarchical learning map (Subject ➔ Chapters/Topics ➔ Concepts).

Subject Title: "${document.title}"

DOCUMENT TEXT (sampled):
${sampleText}

Organize the document contents into a logical, hierarchical structure suitable for visual exploration. Group each key concept under its most relevant chapter/topic. Extract 3-6 chapters, and 2-4 key concepts per chapter.

Return ONLY a valid JSON object matching this schema. No markdown code blocks, no explanation, no trailing characters.

Schema:
{
  "title": "Subject Title",
  "chapters": [
    {
      "id": "ch-1",
      "title": "Chapter/Topic Title",
      "summary": "Short 1-sentence recap...",
      "concepts": [
        {
          "id": "concept-1.1",
          "name": "Concept Name",
          "explanation": "Brief 1-sentence definition..."
        }
      ]
    }
  ]
}
`;
    }

    if (prompt) {
      // Using 'tutoring' task to target the larger, smarter 70B parameter model!
      const cacheResponse = await generateAIResponse({
        task: 'tutoring',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 3000
      });

      const parsedMap = parseAIJson(cacheResponse, null);
      if (parsedMap && Array.isArray(parsedMap.chapters) && parsedMap.chapters.length > 0) {
        document.conceptMap = parsedMap;
        document.conceptMapStatus = 'ready';
        await document.save();
        return res.status(200).json({
          status: 'success',
          conceptMap: parsedMap
        });
      }
    }
  } catch (err) {
    console.error('[CONCEPT MAP] Lazy generation failed:', err.message);
    document.conceptMapStatus = 'failed';
    await document.save();
  }

  // Final placeholder fallback if everything else fails
  const basicMap = {
    title: document.title,
    chapters: [
      {
        id: 'ch-1',
        title: 'Core Topics',
        summary: 'Fundamental topics in this study material.',
        concepts: concepts.length > 0 
          ? concepts.slice(0, 6).map((c, idx) => ({
              id: `concept-${idx}`,
              name: c.name,
              explanation: c.explanation
            }))
          : [
              {
                id: 'concept-1',
                name: document.title,
                explanation: 'Explore the details and study this note in the tutor chat.'
              }
            ]
      }
    ]
  };
  
  document.conceptMap = basicMap;
  document.conceptMapStatus = 'ready';
  await document.save();

  return res.status(200).json({
    status: 'success',
    conceptMap: basicMap
  });
});

export const getDocumentProgressStream = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  const document = await Document.findOne({ _id: id, userId }).select('_id processingStatus processingStage');
  if (!document) {
    throw new AppError('Document not found', 404);
  }

  // Set SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Content-Encoding': 'none',
  });

  // Keep-alive heartbeat every 15s — prevents proxy/gateway idle-connection timeouts
  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15000);

  // Hard cap at 10 minutes — prevents zombie SSE connections on stalled uploads
  const maxTimeout = setTimeout(() => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: 'Processing timed out. Please try refreshing.' })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }, 10 * 60 * 1000);

  // Bug fix: the old pattern spawned a new ioredis connection per SSE client, exhausting
  // the Redis connection pool under concurrent uploads. We now use one shared subscriber
  // (redisPubSub.js) that multiplexes all active channels over a single connection.
  const channel = `doc:progress:${id}`;
  let writeFn = null; // kept in scope so we can unsubscribe on cleanup

  const cleanup = () => {
    clearInterval(heartbeat);
    clearTimeout(maxTimeout);
    if (writeFn) {
      unsubscribeFromProgress(channel, writeFn).catch(() => {});
      writeFn = null;
    }
  };

  // Safe end helper — guards against writing to a closed response
  const endStream = () => {
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  };

  req.on('close', cleanup);

  (async () => {
    try {
      const document = await Document.findById(id);
      if (!document) {
        res.write(`data: ${JSON.stringify({ error: 'Document not found' })}\n\n`);
        return endStream();
      }

      if (document.userId.toString() !== userId) {
        res.write(`data: ${JSON.stringify({ error: 'Forbidden: Access denied' })}\n\n`);
        return endStream();
      }

      // 1. Push current state immediately so the frontend renders the right stage
      res.write(`data: ${JSON.stringify({
        documentId: document._id,
        stage: document.processingStage,
        status: document.processingStatus,
        topics: document.topics,
        summary: document.summary
      })}\n\n`);

      // If already done (both processing and cache are settled), close immediately
      if (
        ['ready', 'failed'].includes(document.processingStatus) &&
        ['ready', 'failed'].includes(document.knowledgeCacheStatus)
      ) {
        return endStream();
      }

      // 2. Subscribe through the shared pub/sub client
      writeFn = (message) => {
        if (!res.writableEnded) {
          res.write(`data: ${message}\n\n`);
        }

        try {
          const parsed = JSON.parse(message);
          if (['ready_cache', 'failed_cache', 'failed'].includes(parsed.status)) {
            endStream();
          }
        } catch {
          // Ignore malformed publish payloads
        }
      };

      await subscribeToProgress(channel, writeFn);

    } catch (err) {
      console.error(`[SSE STREAM] Error setting up progress stream for doc ${id}:`, err.message);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
        endStream();
      }
    }
  })();
});

export const generateConceptFlashcards = asyncHandler(async (req, res) => {
  const { conceptName, sessionId, count } = req.body;
  const { id } = req.params;
  const userId = req.user.id;

  if (!conceptName) {
    throw new AppError('Concept name is required', 400);
  }

  const document = await Document.findOne({ _id: id, userId });
  if (!document) {
    throw new AppError('Document not found or access denied', 404);
  }

  const user = await User.findById(userId);
  if (!user) {
    throw new AppError('User not found', 404);
  }

  // 1. Enforce flashcards generation limit — check only
  const { checkGenLimit, recordGenLimit } = await import('./quiz.controller.js');
  await checkGenLimit(user, document, 'flashcards');

  // 2. Call AI service to generate flashcards
  const { generateAIResponse } = await import('../services/ai.service.js');
  const { buildConceptFlashcardsPrompt } = await import('../utils/promptBuilder.js');
  const { parseAIJson } = await import('../utils/parseAIJson.js');

  const cardCount = count ? parseInt(count, 10) : 10;
  const prompt = buildConceptFlashcardsPrompt(document.chunks, conceptName, cardCount);
  const aiResponse = await generateAIResponse({
    task: 'tutoring',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.3,
    max_tokens: 2000
  });

  const flashcards = parseAIJson(aiResponse, []);

  if (!Array.isArray(flashcards) || flashcards.length === 0) {
    throw new AppError('Failed to generate valid concept flashcards. Please try again.', 500);
  }

  const normalizedCards = flashcards.map(fc => ({
    topic: fc.topic || conceptName,
    front: fc.front,
    back: fc.back
  }));

  // Consume limit upon successful generation
  await recordGenLimit(user, document, 'flashcards');

  // 3. Persist messages in the session conversation if sessionId is provided
  if (sessionId) {
    const conversation = await Conversation.findOne({ sessionId, userId });
    if (conversation) {
      const userText = `Please generate exactly ${cardCount} flashcards from our study materials. Focus on the concept: "${conceptName}"`;
      
      const formattedLines = normalizedCards.map(fc => 
        `FLASHCARD | TOPIC: ${fc.topic} | FRONT: ${fc.front} | BACK: ${fc.back}`
      );
      formattedLines.push(`💡 These flashcards have been saved to your profile. Want to keep studying, try a practice question, or move to the next section?`);
      const assistantText = formattedLines.join('\n');

      conversation.messages.push({
        role: 'user',
        content: userText,
        timestamp: new Date()
      });

      conversation.messages.push({
        role: 'assistant',
        content: assistantText,
        timestamp: new Date()
      });

      await conversation.save();
    }
  }

  // 4. Save the generated deck persistently
  const newDeck = await FlashcardDeck.create({
    userId,
    documentId: id,
    sessionId: sessionId || null,
    conceptName: conceptName || 'General',
    cards: normalizedCards,
    cardCount: normalizedCards.length
  });

  // 5. Save flashcards to user's student profile library
  const profileCards = normalizedCards.map(fc => ({
    documentId: document._id,
    documentTitle: document.title,
    topic: fc.topic || conceptName,
    front: fc.front,
    back: fc.back
  }));

  await StudentProfile.findOneAndUpdate(
    { userId },
    { $push: { savedFlashcards: { $each: profileCards } } },
    { returnDocument: 'after', upsert: true }
  );

  // Invalidate profile cache
  const { deleteCached: delCache, CACHE_KEYS: keys } = await import('../utils/cache.js');
  await delCache(keys.PROFILE(userId));

  return res.status(200).json({
    status: 'success',
    flashcards: normalizedCards,
    deck: newDeck
  });
});

export const getDocumentFlashcardDecks = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  const document = await Document.findOne({ _id: id, userId });
  if (!document) {
    throw new AppError('Document not found or access denied', 404);
  }

  const decks = await FlashcardDeck.find({ documentId: id, userId }).sort({ createdAt: -1 });

  return res.status(200).json({
    status: 'success',
    decks
  });
});

export const getDocumentViewUrl = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  const document = await Document.findOne({ _id: id, userId });
  if (!document) {
    throw new AppError('Document not found or access denied', 404);
  }

  // Phase 0: the view URL is signed with the validated content type and
  // a Content-Disposition: attachment header, so the file downloads
  // instead of rendering inline in a browser. The filename comes from
  // the stored (sanitised) R2 key, never from a client string.
  const viewContentType = contentTypeForDocument(document);
  const storedFilename = String(document.fileKey || '').split('/').pop() || 'document';
  const viewUrl = await StorageService.getPresignedGetUrl(document.fileKey, {
    contentType: viewContentType,
    filename: storedFilename,
  });

  return res.status(200).json({
    status: 'success',
    viewUrl,
    type: document.type,
  });
});
