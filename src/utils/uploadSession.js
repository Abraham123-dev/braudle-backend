const sameId = (left, right) => left?.toString() === right?.toString();

export const isOwnedUploadSession = (document, { userId, fileKey, uploadId }) => (
  sameId(document?.userId, userId)
  && document?.fileKey === fileKey
  && document?.multipartUploadId === uploadId
);

export const canConfirmUpload = (document) => (
  ['presigned', undefined, null].includes(document?.uploadState)
  && !document?.uploadConfirmedAt
  && document?.processingStatus === 'pending'
);

/**
 * A multipart session is resumable only while the document still holds its
 * R2 uploadId and has not been completed or aborted. (Whether R2 still
 * holds the session is checked live via ListParts in getUploadStatus —
 * this helper only reads the Mongo record.)
 */
export const isActiveMultipartSession = (document) => (
  document?.uploadState === 'presigned'
  && Boolean(document?.multipartUploadId)
);
