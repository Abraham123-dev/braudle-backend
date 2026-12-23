import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';

const s3Client = new S3Client({
  region: 'auto',
  endpoint: `https://${env.cfR2.accountId}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: env.cfR2.accessKey,
    secretAccessKey: env.cfR2.secretKey,
  },
});

/**
 * Sanitizes a filename for safe storage
 * Converts "My Notes.pdf" to "my-notes.pdf"
 */
export const sanitizeFilename = (filename) => {
  const sanitized = filename
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')           // Replace spaces with hyphens
    .replace(/[^\w.-]/g, '')        // Remove non-alphanumeric characters except . and -
    .replace(/-+/g, '-')           // Collapse multiple hyphens
    .replace(/^-+|-+$/g, '');       // Trim leading/trailing hyphens

  return sanitized || 'file';
};

export const uploadToR2 = async (buffer, key, contentType) => {
  // Normalize the public URL by removing any protocol if present in the env var
  // This prevents URLs like https://https://files.com
  const publicDomain = env.cfR2.publicUrl.replace(/^https?:\/\//, '');

  const command = new PutObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  });

  await s3Client.send(command);
  return `https://${publicDomain}/${key}`;
};

export const downloadFromR2 = async (key) => {
  const command = new GetObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
  });

  const response = await s3Client.send(command);
  
  // Convert stream to Buffer for easier consumption in workers
  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

export const deleteFromR2 = async (key) => {
  const command = new DeleteObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
  });

  await s3Client.send(command);
};

/**
 * Phase 0: fetch an object's metadata without downloading it.
 * Used by the file-validation gate to prove an upload exists, how big
 * it is, and what Content-Type R2 stored for it — before the worker
 * is ever queued. Throws (NoSuchKey / 404) when the object is absent.
 */
export const headObject = async (key) => {
  const command = new HeadObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
  });
  return s3Client.send(command);
};

/**
 * Phase 0: download only a byte range of an object (used to sniff the
 * first bytes / magic bytes of an upload). `end` is inclusive, as in
 * the HTTP Range header. The returned Buffer is at most end - start + 1
 * bytes; callers must not request a large range here.
 */
export const getObjectRange = async (key, start, end) => {
  const command = new GetObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    Range: `bytes=${start}-${end}`,
  });
  const response = await s3Client.send(command);
  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

/**
 * Generates a presigned URL for uploading a single file directly to R2
 */
export const getPresignedPutUrl = async (key, contentType) => {
  const command = new PutObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    ContentType: contentType,
  });

  // Signed URL expires in 15 minutes (900 seconds)
  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 900 });
  return uploadUrl;
};

/**
 * Generates a presigned URL for downloading/viewing a file from R2.
 *
 * Phase 0: when `contentType` / `filename` are supplied, the URL is
 * signed with ResponseContentType and a `Content-Disposition: attachment`
 * header, so the file downloads instead of rendering inline in a
 * browser — an HTML/SVG file that slipped through validation cannot
 * execute as a web page from this URL. `options` may also be a plain
 * number (the old `expiresIn` positional form) for backward compatibility.
 */
export const getPresignedGetUrl = async (key, options = 3600) => {
  const opts = typeof options === 'number' ? { expiresIn: options } : options;
  const { expiresIn = 3600, contentType, filename } = opts;
  const safeFilename = filename
    ? String(filename).replace(/["\\\r\n]/g, '')
    : null;
  const command = new GetObjectCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    ...(contentType ? { ResponseContentType: contentType } : {}),
    ...(safeFilename
      ? { ResponseContentDisposition: `attachment; filename="${safeFilename}"` }
      : {}),
  });

  return await getSignedUrl(s3Client, command, { expiresIn });
};

/**
 * Initiates a multipart upload on R2
 */
export const initiateMultipartUpload = async (key, contentType) => {
  const command = new CreateMultipartUploadCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    ContentType: contentType,
  });

  const response = await s3Client.send(command);
  return response.UploadId;
};

/**
 * Generates a presigned URL for a specific part of a multipart upload
 */
export const getPresignedUploadPartUrl = async (key, uploadId, partNumber) => {
  const command = new UploadPartCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  });

  // Signed URL expires in 15 minutes (900 seconds)
  const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 900 });
  return uploadUrl;
};

/**
 * Completes a multipart upload on R2
 */
export const completeMultipartUpload = async (key, uploadId, parts) => {
  const command = new CompleteMultipartUploadCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: parts, // Array of { PartNumber, ETag }
    },
  });

  const response = await s3Client.send(command);
  
  const publicDomain = env.cfR2.publicUrl.replace(/^https?:\/\//, '');
  return `https://${publicDomain}/${key}`;
};

/**
 * Aborts a multipart upload on R2
 */
export const abortMultipartUpload = async (key, uploadId) => {
  const command = new AbortMultipartUploadCommand({
    Bucket: env.cfR2.bucket,
    Key: key,
    UploadId: uploadId,
  });

  await s3Client.send(command);
};

/**
 * Resumable uploads: list the parts R2 already has for a multipart
 * session, so the frontend can re-presign and re-upload only the missing
 * ones. Returns the stored parts sorted by part number:
 * [{ partNumber, etag, size, lastModified }]. Paginates past 1000 parts.
 * Throws NoSuchUpload when R2 no longer holds the session.
 */
export const listMultipartParts = async (key, uploadId) => {
  const parts = [];
  let partNumberMarker;
  let isTruncated = true;

  while (isTruncated) {
    const command = new ListPartsCommand({
      Bucket: env.cfR2.bucket,
      Key: key,
      UploadId: uploadId,
      MaxParts: 1000,
      ...(partNumberMarker ? { PartNumberMarker: partNumberMarker } : {}),
    });

    const response = await s3Client.send(command);
    for (const part of response.Parts ?? []) {
      parts.push({
        partNumber: part.PartNumber,
        etag: part.ETag,
        size: part.Size,
        lastModified: part.LastModified,
      });
    }
    isTruncated = response.IsTruncated;
    partNumberMarker = response.NextPartNumberMarker;
  }

  return parts.sort((a, b) => a.partNumber - b.partNumber);
};
