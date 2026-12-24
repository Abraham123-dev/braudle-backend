/**
 * chunker.js — Phase 1 (RAG v1)
 *
 * Legacy fixed word chunking is kept for non-PDF/image text (splitIntoChunks).
 * The PDF path now uses splitPagesIntoTokenChunks: ~800 tokens per chunk,
 * 100-150 token sentence-aligned overlap, split at paragraph/sentence
 * boundaries, never mid-sentence (except a single sentence longer than the
 * target, which has to be split by tokens), and breaks on headings.
 * Every chunk carries page provenance (pageFrom/pageTo) and its section.
 *
 * The old semantic chunker (splitIntoChunksSemantic) was removed in Phase 1:
 * it embedded every sentence of the document before chunking, then the
 * embedding worker re-embedded every chunk again — thousands of embedding
 * calls for output the samplers mostly ignored.
 */

import { getEncoding } from 'js-tiktoken';

let tokenizer = null;
try {
  tokenizer = getEncoding('cl100k_base');
} catch (e) {
  console.error('[CHUNKER] Failed to load tokenizer, falling back to approximation:', e.message);
}

export const countTokens = (text) => {
  if (!text) return 0;
  const str = typeof text === 'string' ? text : String(text);
  if (tokenizer) {
    try {
      return tokenizer.encode(str).length;
    } catch (e) {
      // fall through to approximation
    }
  }
  return Math.ceil(str.trim().length / 4);
};

const getWordCount = (str) => str.split(/\s+/).filter(Boolean).length;

// Splits text into chunks for AI processing
// Note: Updated to word-based chunking for more stable AI context windows.
// Target: ~400 words per chunk.
const splitIntoChunks = (text, wordLimit = 300) => {
  if (!text || text.length === 0) return [];

  const paragraphs = text.split('\n\n').filter(p => p.trim());
  const chunks = [];
  let currentChunk = [];
  let currentWordCount = 0;

  for (const para of paragraphs) {
    const paraWordCount = getWordCount(para);

    // If paragraph fits, add it to current chunk
    if (currentWordCount + paraWordCount <= wordLimit) {
      currentChunk.push(para);
      currentWordCount += paraWordCount;
      continue;
    }

    // It doesn't fit. Save current chunk if not empty
    if (currentChunk.length > 0) {
      chunks.push(currentChunk.join('\n\n'));
      currentChunk = [];
      currentWordCount = 0;
    }

    // If the paragraph itself is larger than the limit, split it by sentences
    if (paraWordCount > wordLimit) {
      // Split by sentence boundaries (.?! followed by whitespace)
      const sentences = para.split(/(?<=[.!?])\s+/);
      let sentenceChunk = [];
      let sentenceWordCount = 0;

      for (const sentence of sentences) {
        const sentenceWords = getWordCount(sentence);

        if (sentenceWordCount + sentenceWords <= wordLimit) {
          sentenceChunk.push(sentence);
          sentenceWordCount += sentenceWords;
        } else {
          if (sentenceChunk.length > 0) {
            chunks.push(sentenceChunk.join(' '));
          }

          // If a single sentence is somehow longer than wordLimit, chunk it by words
          if (sentenceWords > wordLimit) {
            const words = sentence.split(/\s+/);
            for (let i = 0; i < words.length; i += wordLimit) {
              chunks.push(words.slice(i, i + wordLimit).join(' '));
            }
            sentenceChunk = [];
            sentenceWordCount = 0;
          } else {
            sentenceChunk = [sentence];
            sentenceWordCount = sentenceWords;
          }
        }
      }

      if (sentenceChunk.length > 0) {
        currentChunk = [sentenceChunk.join(' ')];
        currentWordCount = sentenceWordCount;
      }
    } else {
      // Paragraph fits in a new chunk
      currentChunk = [para];
      currentWordCount = paraWordCount;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk.join('\n\n'));
  }

  return chunks;
};

// ── Token-based, page-aware chunking (Phase 1) ─────────────────────────────

const HEADING_KEYWORDS = /^(chapter|section|part|unit|lesson|module|appendix)\b/i;

/**
 * A line is treated as a heading when it looks like one: a Markdown heading,
 * "Chapter 3 …" / "Section 2.1 …", a numbered title, or a short single line
 * in Title Case / ALL CAPS with no sentence-ending punctuation.
 */
const isHeadingLine = (line) => {
  const t = (line || '').trim();
  if (!t || t.length > 90) return false;
  if (t.startsWith('#')) return true;
  if (HEADING_KEYWORDS.test(t)) return true;
  if (/[.!?,:;]$/.test(t)) return false;
  if (/^\d+(\.\d+)*\s+\S/.test(t)) return true;
  const words = t.split(/\s+/);
  if (words.length >= 2 && words.length <= 8) {
    const titleCase = words.every(
      (w) => /^[A-Z0-9][a-z0-9'’-]*$/.test(w) || /^[A-Z]{2,}$/.test(w) || /^(and|of|the|for|in|on|to|a|an)$/i.test(w)
    );
    const allCaps = t === t.toUpperCase() && /[A-Z]/.test(t);
    if (titleCase || allCaps) return true;
  }
  return false;
};

const cleanHeading = (text) => text.replace(/^#{1,6}\s+/, '').trim().slice(0, 120);

/**
 * Split one oversize unit (a single sentence longer than the target) by
 * tokens. This is the only place a chunk may split mid-sentence.
 */
const splitUnitByTokens = (unit, targetTokens) => {
  if (tokenizer) {
    try {
      const ids = tokenizer.encode(unit.text);
      const pieces = [];
      for (let i = 0; i < ids.length; i += targetTokens) {
        const slice = ids.slice(i, i + targetTokens);
        pieces.push({ ...unit, text: tokenizer.decode(slice).trim(), tokens: slice.length });
      }
      return pieces.filter((p) => p.text);
    } catch (e) {
      // fall through to word splitting
    }
  }
  const words = unit.text.split(/\s+/).filter(Boolean);
  const approxWords = Math.max(50, Math.floor(targetTokens * 0.75));
  const pieces = [];
  for (let i = 0; i < words.length; i += approxWords) {
    const text = words.slice(i, i + approxWords).join(' ');
    pieces.push({ ...unit, text, tokens: countTokens(text) });
  }
  return pieces;
};

const buildChunkText = (units) => {
  let out = '';
  for (const unit of units) {
    if (!out) {
      out = unit.text;
    } else if (unit.isHeading || unit.paragraphBreak) {
      out += `\n\n${unit.text}`;
    } else {
      out += ` ${unit.text}`;
    }
  }
  return out;
};

/**
 * Chunk per-page text into ~800-token chunks with overlap.
 *
 * @param {Array<{page|num: number, text: string}>} pages - one entry per page, in order
 * @param {object} options - { targetTokens = 800, overlapTokens = 125 }
 * @returns {Array<{text, chunkIndex, pageFrom, pageTo, section, tokenCount}>}
 */
const splitPagesIntoTokenChunks = (pages, options = {}) => {
  const { targetTokens = 800, overlapTokens = 125 } = options;
  if (!Array.isArray(pages) || pages.length === 0) return [];

  // 1. Flatten pages into sentence/heading units, tracking page + section.
  const units = [];
  let currentSection = null;
  const sortedPages = [...pages].sort((a, b) => (a.page ?? a.num ?? 0) - (b.page ?? b.num ?? 0));

  for (const page of sortedPages) {
    const pageNum = page.page ?? page.num ?? 1;
    const raw = (page.text || '').trim();
    if (!raw) continue;
    const paragraphs = raw.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const lines = para.split('\n').map((l) => l.trim()).filter(Boolean);
      // A paragraph that is a single heading line is one heading unit.
      if (lines.length === 1 && isHeadingLine(lines[0])) {
        currentSection = cleanHeading(lines[0]);
        units.push({
          text: lines[0],
          page: pageNum,
          section: currentSection,
          isHeading: true,
          paragraphBreak: true,
          tokens: countTokens(lines[0]),
        });
        continue;
      }
      // Otherwise split the paragraph into sentences (never mid-sentence).
      const sentences = para.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
      sentences.forEach((sentence, idx) => {
        units.push({
          text: sentence,
          page: pageNum,
          section: currentSection,
          isHeading: false,
          paragraphBreak: idx === 0,
          tokens: countTokens(sentence),
        });
      });
    }
  }

  if (units.length === 0) return [];

  // 2. Accumulate units into ~800-token chunks with sentence-aligned overlap.
  const chunks = [];
  let current = [];
  let currentTokens = 0;
  let chunkSection = null;

  const overlapUnits = (closedUnits) => {
    const carry = [];
    let carryTokens = 0;
    for (let i = closedUnits.length - 1; i >= 0; i--) {
      const unit = closedUnits[i];
      if (unit.isHeading) continue;
      if (carryTokens + unit.tokens > overlapTokens) break;
      carry.unshift(unit);
      carryTokens += unit.tokens;
    }
    return carry;
  };

  const closeChunk = () => {
    if (current.length === 0) return;
    const text = buildChunkText(current);
    chunks.push({
      text,
      chunkIndex: chunks.length,
      pageFrom: Math.min(...current.map((u) => u.page)),
      pageTo: Math.max(...current.map((u) => u.page)),
      section: chunkSection,
      tokenCount: countTokens(text),
    });
    const carry = overlapUnits(current);
    current = carry;
    currentTokens = carry.reduce((sum, u) => sum + u.tokens, 0);
    chunkSection = carry.length > 0 ? carry[0].section : currentSection;
  };

  for (const unit of units) {
    // A heading starts a new chunk once the current one has real content.
    if (unit.isHeading && current.length > 0 && currentTokens >= 300) {
      closeChunk();
    }
    if (chunkSection === null) chunkSection = unit.section;
    // A single unit longer than the target is split by tokens on its own.
    if (unit.tokens > targetTokens) {
      if (current.length > 0) closeChunk();
      for (const piece of splitUnitByTokens(unit, targetTokens)) {
        chunks.push({
          text: piece.text,
          chunkIndex: chunks.length,
          pageFrom: piece.page,
          pageTo: piece.page,
          section: piece.section,
          tokenCount: piece.tokens,
        });
      }
      chunkSection = unit.section;
      continue;
    }
    if (current.length > 0 && currentTokens + unit.tokens > targetTokens) {
      closeChunk();
    }
    if (current.length === 0) chunkSection = unit.section;
    current.push(unit);
    currentTokens += unit.tokens;
  }
  closeChunk();

  return chunks;
};

export { splitIntoChunks, splitPagesIntoTokenChunks };
