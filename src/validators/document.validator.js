import { z } from 'zod';

/**
 * Validator for document upload metadata
 *
 * Phase 0 (security/file-validation-gate): the content type is an allowlist,
 * not a free-form string. Only the types the pipeline can actually parse
 * (PDF + the three image formats Groq Vision handles) are accepted here.
 * The byte-level check happens in confirmUpload / completeMultipart
 * (see src/services/fileValidation.service.js) — a client can lie about
 * contentType, so this schema alone is not the validation.
 */
export const ALLOWED_UPLOAD_CONTENT_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
];

export const ALLOWED_UPLOAD_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'];

export const uploadSchema = z.object({
  title: z.string()
    .min(1, 'Title is required')
    .max(200, 'Title cannot exceed 200 characters'),
  subject: z.string()
    .max(100, 'Subject cannot exceed 100 characters')
    .optional()
    .or(z.literal('')), 
});

export const getPresignedUrlSchema = z.object({
  title: z.string()
    .min(1, 'Title is required')
    .max(200, 'Title cannot exceed 200 characters'),
  subject: z.string()
    .max(100, 'Subject cannot exceed 100 characters')
    .optional()
    .or(z.literal('')),
  filename: z.string()
    .min(1, 'Filename is required')
    .refine(
      (name) => /\.(pdf|png|jpe?g|webp)$/i.test(name),
      'Filename must end in .pdf, .png, .jpg, .jpeg or .webp'
    ),
  contentType: z.enum(ALLOWED_UPLOAD_CONTENT_TYPES, {
    error: 'Only PDF, PNG, JPEG and WebP files are allowed',
  }),
  fileHash: z.string()
    .optional(),
  // Multipart only: how many parts the client will upload in total.
  // Lets the server report missing part numbers for resume. Ignored by
  // the single-file presigned path. S3 caps a multipart upload at 10,000 parts.
  totalParts: z.number().int().min(1).max(10000).optional(),
});

export const confirmUploadSchema = z.object({
  documentId: z.string().min(1, 'Document ID is required'),
  fileHash: z.string().optional(),
});

export const presignPartsSchema = z.object({
  uploadId: z.string().min(1, 'Upload ID is required'),
  fileKey: z.string().min(1, 'File key is required'),
  partNumbers: z.array(z.number().int().min(1)).min(1, 'At least one part number is required').max(100, 'At most 100 parts are allowed'),
});

export const completeMultipartSchema = z.object({
  documentId: z.string().min(1, 'Document ID is required'),
  uploadId: z.string().min(1, 'Upload ID is required'),
  fileKey: z.string().min(1, 'File key is required'),
  parts: z.array(
    z.preprocess(
      (val) => {
        if (val && typeof val === 'object') {
          return {
            PartNumber: val.PartNumber !== undefined ? val.PartNumber : val.partNumber,
            ETag: val.ETag !== undefined ? val.ETag : val.etag,
          };
        }
        return val;
      },
      z.object({
        PartNumber: z.number().int().min(1),
        ETag: z.string().min(1, 'ETag is required'),
      })
    )
  ).min(1, 'At least one part is required').max(100, 'At most 100 parts are allowed'),
});

export const abortMultipartSchema = z.object({
  documentId: z.string().min(1, 'Document ID is required'),
  uploadId: z.string().min(1, 'Upload ID is required'),
  fileKey: z.string().min(1, 'File key is required'),
});

