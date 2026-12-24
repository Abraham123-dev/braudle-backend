import mongoose from 'mongoose';

/**
 * DocumentChunk — Phase 1 (RAG v1)
 *
 * One document per chunk, in the `braudle-vectors` database on the SAME
 * Atlas cluster/connection as the main `braudle` database (see
 * src/config/vectorDb.js — mongoose `useDb('braudle-vectors')`). No new
 * cluster, no new env var, no paid tier.
 *
 * This is the retrieval source of truth from Phase 1 onward. The legacy
 * `Document.chunks` / `Document.chunkEmbeddings` arrays are still populated
 * in Phase 1 for the readers that have not migrated yet (quiz, concept map,
 * detailed summary, explain-selection) — see the Phase 1 summary.
 * `embedding` starts empty and is filled by the embedding worker; a chunk
 * whose embedding failed stays unembedded (empty array) and is counted,
 * never faked (the TF-IDF/zero fallbacks are removed in Phase 2).
 */
const documentChunkSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Document',
      required: true,
      index: true,
    },
    chunkIndex: {
      type: Number,
      required: true,
    },
    text: {
      type: String,
      required: true,
    },
    pageFrom: {
      type: Number,
      default: null,
    },
    pageTo: {
      type: Number,
      default: null,
    },
    section: {
      type: String,
      default: null,
    },
    tokenCount: {
      type: Number,
      default: 0,
    },
    embedding: {
      type: [Number],
      default: [],
    },
  },
  { timestamps: true }
);

// One chunk per (document, index) — re-running extraction replaces rows.
documentChunkSchema.index({ documentId: 1, chunkIndex: 1 }, { unique: true });
documentChunkSchema.index({ userId: 1, documentId: 1 });

export { documentChunkSchema };
