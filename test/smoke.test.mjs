import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsarHeader, parseFig, decodeKiwiSchema, parseChunkPushes, parseWasm } from '../src/index.mjs';

test('public parsers import through figma-format', () => {
  assert.equal(typeof parseAsarHeader, 'function');
  assert.equal(typeof parseFig, 'function');
  assert.equal(typeof decodeKiwiSchema, 'function');
  assert.equal(typeof parseChunkPushes, 'function');
  assert.equal(typeof parseWasm, 'function');
});
