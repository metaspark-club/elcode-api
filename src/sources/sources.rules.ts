import { Buffer, isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const LINK_EXPIRY_SECONDS = 5 * 60;
export const uploadKinds = ['document', 'photo'] as const;
export const sourceKinds = [...uploadKinds, 'note'] as const;
export const sourceStates = ['pending', 'stored', 'abandoned'] as const;

const documentMimes = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
] as const;
const photoMimes = ['image/jpeg', 'image/png'] as const;
export const sourceMimes = [...documentMimes, ...photoMimes] as const;
type SourceMime = (typeof sourceMimes)[number];

const pdf = Buffer.from('%PDF-');
const zip = Buffer.from('504b0304', 'hex');
const emptyZip = Buffer.from('504b0506', 'hex');
const jpeg = Buffer.from('ffd8ff', 'hex');
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const wordDocument = Buffer.from('word/document.xml');

function startsWith(bytes: Buffer, signature: Buffer): boolean {
  return bytes.subarray(0, signature.length).equals(signature);
}

// ZIP names in file data are meaningless. Look in the central directory and confirm
// the entry points to a matching local header and a bounded payload, without expanding it.
function hasWordDocument(bytes: Buffer): boolean {
  const lastEndOffset = bytes.length - 22;
  const firstEndOffset = Math.max(0, lastEndOffset - 0xffff);
  for (let end = lastEndOffset; end >= firstEndOffset; end--) {
    if (
      bytes.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length
    )
      continue;
    const entries = bytes.readUInt16LE(end + 10);
    const directory = bytes.readUInt32LE(end + 16);
    if (
      bytes.readUInt32LE(end + 4) !== 0 ||
      bytes.readUInt16LE(end + 8) !== entries ||
      directory + bytes.readUInt32LE(end + 12) !== end
    )
      return false;

    let found = false;
    let offset = directory;
    for (let entry = 0; entry < entries; entry++) {
      if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return false;
      const nameLength = bytes.readUInt16LE(offset + 28);
      const nameEnd = offset + 46 + nameLength;
      const next = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
      if (next > end) return false;
      if (bytes.subarray(offset + 46, nameEnd).equals(wordDocument)) {
        const local = bytes.readUInt32LE(offset + 42);
        const compressedSize = bytes.readUInt32LE(offset + 20);
        if (
          local + 30 + nameLength > directory ||
          bytes.readUInt32LE(local) !== 0x04034b50 ||
          bytes.readUInt16LE(local + 26) !== nameLength ||
          !bytes.subarray(local + 30, local + 30 + nameLength).equals(wordDocument)
        )
          return false;
        const payload = local + 30 + nameLength + bytes.readUInt16LE(local + 28);
        if (compressedSize === 0 || payload + compressedSize > directory) return false;
        found = true;
      }
      offset = next;
    }
    return found && offset === end;
  }
  return false;
}

export function detectSourceMime(bytes: Buffer): SourceMime | undefined {
  if (startsWith(bytes, pdf)) return 'application/pdf';
  if (startsWith(bytes, png)) return 'image/png';
  if (startsWith(bytes, jpeg)) return 'image/jpeg';
  if (startsWith(bytes, zip))
    return hasWordDocument(bytes)
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : undefined;
  if (!startsWith(bytes, emptyZip) && !bytes.includes(0) && isUtf8(bytes)) return 'text/plain';
  return undefined;
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type UploadError = 'limit' | 'size' | 'type' | 'checksum';

export function verifySourceUpload(
  kind: (typeof uploadKinds)[number],
  bytes: Buffer,
  declared: { sizeBytes: number; sha256: string },
): { mime: SourceMime } | { error: UploadError } {
  if (bytes.length > MAX_FILE_BYTES) return { error: 'limit' };
  if (bytes.length !== declared.sizeBytes || bytes.length === 0) return { error: 'size' };
  const mime = detectSourceMime(bytes);
  const accepted: readonly SourceMime[] = kind === 'photo' ? photoMimes : documentMimes;
  if (!mime || !accepted.includes(mime)) return { error: 'type' };
  if (sha256(bytes) !== declared.sha256) return { error: 'checksum' };
  return { mime };
}
