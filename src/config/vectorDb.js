import mongoose from 'mongoose';
import { documentChunkSchema } from '../models/DocumentChunk.model.js';

/**
 * Vectors database — Phase 1 (RAG v1)
 *
 * The `braudle-vectors` database lives on the SAME Atlas cluster and the
 * SAME connection as the main database. `mongoose.connection.useDb()` shares
 * the connection pool — it does not open a second connection, need a second
 * connection string, or cost anything extra. The main `MONGODB_URI` is
 * untouched; only the database name changes for chunk reads/writes.
 *
 * Call getDocumentChunkModel() only after connectDB() has run (the worker
 * entry and server both connect first). The model is registered on the
 * vectors connection only, never on the default connection, so no
 * `documentchunks` collection is ever created in the main `braudle` DB.
 */
let vectorConnection = null;

export const getVectorDb = () => {
  if (vectorConnection) return vectorConnection;
  vectorConnection = mongoose.connection.useDb('braudle-vectors');
  return vectorConnection;
};

export const getDocumentChunkModel = () => {
  const db = getVectorDb();
  if (db.models.DocumentChunk) return db.models.DocumentChunk;
  return db.model('DocumentChunk', documentChunkSchema);
};
