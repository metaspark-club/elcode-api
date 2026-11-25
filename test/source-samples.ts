import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';

// A 32 by 32 RGB PNG of a yellow circle on a blue background.
export const syntheticPhoto = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAXklEQVR4nGNQ8OijKWIYtWDUgmFowZ+jhjSx4M9RQ0xEHQuwGk28NQQsIGg6QTsG1AIiTcdvxzC2gCTT8dgxjIOIHhYM/YxGpB34tQ+C0hTTJpLUD74abdSCUQswEAAr5ZopMAnhPAAAAABJRU5ErkJggg==',
  'base64',
);

// A stored ZIP entry with a matching local header, central directory, and end record.
export function zipWithEntry(path: string): Buffer {
  const name = Buffer.from(path);
  const data = Buffer.from('<document/>');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}
