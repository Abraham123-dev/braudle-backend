import mongoose from 'mongoose';

const documentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    subject: {
      type: String,
      trim: true,
    },
    type: {
      type: String,
      enum: ['pdf', 'image'],
      required: true,
    },
    fileUrl: {
      type: String,
      required: true,
    },
    fileKey: {
      type: String,
      required: true,
    },
    fileHash: {
      type: String,
      index: true,
    },
    // Upload-session state is separate from processingStatus so retries cannot
    // increment quotas or enqueue the same document more than once.
    uploadState: {
      type: String,
      enum: ['presigned', 'completed', 'aborted'],
      default: 'presigned',
    },
    multipartUploadId: {
      type: String,
      index: true,
    },
    // Total parts the frontend expects to upload (sent at initiate time).
    // Lets GET /:id/upload-status report which part numbers are missing.
    // Null when the client did not supply it (older clients).
    totalParts: {
      type: Number,
      min: 1,
    },
    uploadConfirmedAt: {
      type: Date,
    },
    processingStatus: {
      type: String,
      enum: ['pending', 'processing', 'ready', 'failed'],
      default: 'pending',
    },
    // Granular 6-stage progress for the frontend progress bar
    processingStage: {
      type: String,
      enum: [
        'file_received',
        'extracting_content',
        'identifying_concepts',
        'building_learning_map',
        'preparing_tutor',
        'ready',
        'failed',
      ],
      default: 'file_received',
    },
    processingError: {
      type: String,
      maxlength: 1000,
    },
    rawText: {
      type: String,
    },
    chunks: {
      type: [String],
      default: [],
    },
    chunkEmbeddings: {
      type: [[Number]],
      default: [],
    },
    totalChunks: {
      type: Number,
      default: 0,
    },
    // Phase 1 (RAG v1) — extraction coverage. This is what makes every
    // downstream message honest: how many pages were actually read, whether
    // the file was scanned, and whether anything was truncated. A document
    // with pagesExtracted < pageCount is partial, never silently complete.
    // `truncated` is true when pages were skipped (e.g. the OCR cap in the
    // scanned path) or the extracted text was cut short.
    extraction: {
      pageCount: { type: Number, default: 0 },
      pagesExtracted: { type: Number, default: 0 },
      charsExtracted: { type: Number, default: 0 },
      scanned: { type: Boolean, default: false },
      truncated: { type: Boolean, default: false },
    },
    // AI-extracted learning intelligence
    topics: {
      type: [String],
      default: [],
    },
    summary: {
      type: String,
      default: '',
    },
    detailedSummary: {
      type: String,
      default: '',
    },
    misconceptions: [
      {
        topic: { type: String, required: true },
        description: { type: String, required: true },
        identifiedAt: { type: Date, default: Date.now },
        isResolved: { type: Boolean, default: false }
      }
    ],
    // Set to true by the worker if Groq fails to extract topics/summary.
    // The document is still fully usable for teaching — chunks are intact.
    // Frontend can use this to skip rendering the summary card gracefully.
    aiUnderstandingFailed: {
      type: Boolean,
      default: false,
    },
    hasQuestions: {
      type: Boolean,
      default: false,
    },
    knowledgeCacheStatus: {
      type: String,
      enum: ['pending', 'processing', 'ready', 'failed'],
      default: 'pending'
    },
    knowledgeCache: {
      concepts: [{
        name: { type: String },
        explanation: { type: String }
      }],
      definitions: [{
        term: { type: String },
        definition: { type: String }
      }],
      learningObjectives: [String],
      keyFacts: [String],
      importantExamples: [{
        topic: { type: String },
        description: { type: String }
      }],
      formulae: [{
        name: { type: String },
        formula: { type: String },
        explanation: { type: String }
      }],
      flashcards: [{
        front: { type: String },
        back: { type: String },
        concept: { type: String }
      }],
      questionBank: [{
        question: { type: String },
        type: { type: String },
        options: [String],
        answer: { type: String },
        explanation: { type: String },
        difficulty: { type: String },
        topic: { type: String }
      }],
      examTopics: [String]
    },
    sessionMemory: {
      flashcardsShown: { type: [String], default: [] },
      questionsServed: { type: [String], default: [] },
      practiceGuidesGenerated: { type: [mongoose.Schema.Types.Mixed], default: [] },
      lastFlashcardGen: { type: Date },
      lastPracticeGen: { type: Date },
      lastExamGen: { type: Date }
    },
    conceptMapStatus: {
      type: String,
      enum: ['none', 'generating', 'ready', 'failed'],
      default: 'none'
    },
    conceptMap: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
  },
  { 
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

// Indexes to speed up common queries
documentSchema.index({ processingStatus: 1 });
// Compound index for fetching a user's documents by status
documentSchema.index({ userId: 1, processingStatus: 1 });
// Supports the library list filter (unconfirmed uploads are hidden).
documentSchema.index({ userId: 1, uploadState: 1, processingStatus: 1 });

export default mongoose.model('Document', documentSchema);
