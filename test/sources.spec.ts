import { Buffer } from 'node:buffer';
import {
  MAX_FILE_BYTES,
  detectSourceMime,
  sha256,
  verifySourceUpload,
} from '../src/sources/sources.rules.js';
import { zipWithEntry } from './source-samples.js';

const pdf = Buffer.from('%PDF-1.7\n');
const png = Buffer.from('89504e470d0a1a0a0102', 'hex');
const jpeg = Buffer.from('ffd8ffe00102', 'hex');
const plain = Buffer.from('Valid UTF-8 — plain text');
const docx = zipWithEntry('word/document.xml');

it.each([
  [pdf, 'application/pdf'],
  [png, 'image/png'],
  [jpeg, 'image/jpeg'],
  [plain, 'text/plain'],
  [docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
])('detects supported content %p as %s', (bytes, mime) => {
  expect(detectSourceMime(bytes)).toBe(mime);
});

it.each([
  Buffer.from([0, 65]),
  Buffer.from([0xc3, 0x28]),
  Buffer.from('PK\x03\x04word/document.xml'),
  zipWithEntry('word/other.xml'),
  docx.subarray(0, -1),
  Buffer.from([0x47, 0x49, 0x46, 0x00]),
])('rejects unsupported or malformed content %p', (bytes) => {
  expect(detectSourceMime(bytes)).toBeUndefined();
});

it('classifies a renamed file by content and checks the kind', () => {
  const renamed = {
    filename: 'price-list.pdf',
    bytes: png,
    sizeBytes: png.length,
    sha256: sha256(png),
  };
  expect(verifySourceUpload('document', renamed.bytes, renamed)).toEqual({ error: 'type' });
  expect(verifySourceUpload('photo', renamed.bytes, renamed)).toEqual({ mime: 'image/png' });
});

it('rejects more than 20 MB and a size different from the declaration', () => {
  const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
  expect(verifySourceUpload('document', bytes, { sizeBytes: bytes.length, sha256: '' })).toEqual({
    error: 'limit',
  });
  expect(
    verifySourceUpload('document', pdf, { sizeBytes: pdf.length + 1, sha256: sha256(pdf) }),
  ).toEqual({
    error: 'size',
  });
});

it('verifies SHA-256 against a known digest and rejects different bytes of the same size', () => {
  const bytes = Buffer.from('abc');
  const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  expect(sha256(bytes)).toBe(digest);
  expect(verifySourceUpload('document', bytes, { sizeBytes: 3, sha256: digest })).toEqual({
    mime: 'text/plain',
  });
  expect(
    verifySourceUpload('document', Buffer.from('xyz'), { sizeBytes: 3, sha256: digest }),
  ).toEqual({
    error: 'checksum',
  });
});
