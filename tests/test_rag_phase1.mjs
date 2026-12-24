/**
 * Phase 1 (RAG v1) — token chunking + page provenance.
 * Pure unit test: no MongoDB, no Redis, no network. Run with `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPagesIntoTokenChunks, splitIntoChunks, countTokens } from '../src/utils/chunker.js';

const sentence = (word, n) => `${word} is an important concept in this subject. `.repeat(n);

test('countTokens grows with text length', () => {
  const short = countTokens('hello world');
  const long = countTokens('hello world '.repeat(100));
  assert.ok(short > 0);
  assert.ok(long > short);
});

test('800-token chunks with sentence-aligned overlap and page provenance', () => {
  // 10 pages, each ~600 tokens of distinct sentences so provenance is checkable.
  const pages = Array.from({ length: 10 }, (_, p) => ({
    page: p + 1,
    text: `Page ${p + 1} introduction. ` + sentence(`Topic${p + 1}`, 120),
  }));
  const chunks = splitPagesIntoTokenChunks(pages, { targetTokens: 800, overlapTokens: 125 });

  assert.ok(chunks.length >= 3, `expected several chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(chunk.tokenCount <= 860, `chunk ${chunk.chunkIndex} is ${chunk.tokenCount} tokens, over target`);
    assert.ok(chunk.tokenCount > 0);
    assert.ok(Number.isInteger(chunk.pageFrom) && Number.isInteger(chunk.pageTo));
    assert.ok(chunk.pageFrom >= 1 && chunk.pageTo <= 10);
    assert.ok(chunk.pageFrom <= chunk.pageTo);
    assert.equal(chunk.chunkIndex, chunks.indexOf(chunk));
  }
  // Overlap: the second chunk must repeat text from the end of the first chunk.
  assert.ok(
    chunks[1].text.includes(chunks[0].text.split('. ').slice(-3).join('. ').slice(0, 40)),
    'second chunk should carry overlap from the first chunk'
  );
  // Page provenance: a chunk mentioning Topic9 must span page 9.
  const topic9 = chunks.find((c) => c.text.includes('Topic9'));
  assert.ok(topic9, 'expected a chunk containing Topic9');
  assert.ok(topic9.pageFrom <= 9 && topic9.pageTo >= 9);
});

test('headings set the section and break chunks', () => {
  const pages = [
    { page: 1, text: 'Introduction\n\n' + sentence('Intro', 200) },
    { page: 2, text: 'Photosynthesis\n\n' + sentence('Photo', 200) },
  ];
  const chunks = splitPagesIntoTokenChunks(pages);
  const photoChunk = chunks.find((c) => c.text.includes('Photo'));
  assert.ok(photoChunk, 'expected a chunk containing the Photosynthesis body');
  assert.equal(photoChunk.section, 'Photosynthesis');
});

test('empty pages produce no chunks, and the legacy word chunker still works', () => {
  assert.deepEqual(splitPagesIntoTokenChunks([]), []);
  assert.deepEqual(splitPagesIntoTokenChunks([{ page: 1, text: '   ' }]), []);
  const legacy = splitIntoChunks('word '.repeat(650));
  assert.ok(legacy.length >= 2, 'legacy 300-word chunker should split 650 words');
});
