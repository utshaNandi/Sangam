import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readResponseAsBlob } from '../src/services/responseBlob.js';

test('readResponseAsBlob bypasses failing response.blob() using arrayBuffer() on 50 MiB PDF', async () => {
  const bytes = new Uint8Array(52_428_800);
  bytes.set(Buffer.from('%PDF-1.7\n'), 0);
  bytes.set(Buffer.from('\n%%EOF\n'), bytes.length - 7);

  let blobCalled = false;
  let abCalled = false;
  const fakeResponse = {
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : null) },
    async blob() {
      blobCalled = true;
      throw new TypeError('Failed to fetch');
    },
    async arrayBuffer() {
      abCalled = true;
      return bytes.buffer;
    }
  };

  const result = await readResponseAsBlob(fakeResponse, 'application/pdf');
  assert.equal(abCalled, true);
  assert.equal(blobCalled, false);
  assert.ok(result instanceof Blob);
  assert.equal(result.size, 52_428_800);
  assert.equal(result.type, 'application/pdf');
});

test('readResponseAsBlob falls back to response.blob() if arrayBuffer() is absent on test double', async () => {
  const expected = new Blob(['%PDF-1.4\n%%EOF\n'], { type: 'application/pdf' });
  const fakeResponse = {
    async blob() {
      return expected;
    }
  };
  const result = await readResponseAsBlob(fakeResponse, 'application/pdf');
  assert.equal(result, expected);
});

test('studyMaterialService and storageService route binary reads through readResponseAsBlob', () => {
  const sm = fs.readFileSync('src/services/studyMaterialService.js', 'utf8');
  const st = fs.readFileSync('src/services/storageService.js', 'utf8');
  assert.match(sm, /readResponseAsBlob/);
  assert.doesNotMatch(sm, /response\.blob\(\)/);
  assert.match(st, /readResponseAsBlob/);
  assert.doesNotMatch(st, /response\.blob\(\)/);
});
