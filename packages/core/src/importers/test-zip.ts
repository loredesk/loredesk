import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";

export interface TestZipEntry {
  name: string;
  data: string | Uint8Array;
  /** Compression method: 0 (stored) or 8 (deflate, default). Custom values allowed for negative tests. */
  method?: number;
  /** General purpose bit flags (e.g. 0x0001 for encrypted). */
  flags?: number;
  /** External file attributes (e.g. (0o120777 << 16) for a Unix symlink). */
  externalAttrs?: number;
  /** Override declared uncompressed size in headers (for zip-bomb / corrupt tests). */
  overrideUncompressedSize?: number;
  /** Override CRC-32 in headers (for corrupt CRC tests). */
  overrideCrc?: number;
  /** Point this central-directory entry at an existing local header offset (for overlap tests). */
  overrideLocalHeaderOffset?: number;
  /** Pre-compressed payload bytes (skips `deflateRawSync` when set). */
  compressedData?: Uint8Array;
}

/**
 * Tiny test-only ZIP writer using `node:zlib` (`deflateRawSync` + `crc32`) so
 * zip fixtures are built in memory without committing binary `.zip` files.
 */
export function buildTestZip(entries: readonly TestZipEntry[], comment = ""): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const rawData =
      typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data);
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0;
    const externalAttrs = entry.externalAttrs ?? 0o100644 << 16;

    const compressed =
      entry.compressedData !== undefined
        ? Buffer.from(entry.compressedData)
        : method === 8
          ? deflateRawSync(rawData)
          : rawData;
    const crc = entry.overrideCrc ?? crc32(rawData) >>> 0;
    const uncompressedSize = entry.overrideUncompressedSize ?? rawData.byteLength;
    const compressedSize = compressed.byteLength;
    const entryOffset = entry.overrideLocalHeaderOffset ?? offset;

    if (entry.overrideLocalHeaderOffset === undefined) {
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4); // version needed
      lh.writeUInt16LE(flags, 6);
      lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(0, 10); // mod time
      lh.writeUInt16LE(0, 12); // mod date
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(compressedSize, 18);
      lh.writeUInt32LE(uncompressedSize, 22);
      lh.writeUInt16LE(nameBuf.byteLength, 26);
      lh.writeUInt16LE(0, 28); // extra len
      localParts.push(lh, nameBuf, compressed);
      offset += lh.byteLength + nameBuf.byteLength + compressed.byteLength;
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix creator + version 2.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressedSize, 20);
    cd.writeUInt32LE(uncompressedSize, 24);
    cd.writeUInt16LE(nameBuf.byteLength, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(externalAttrs >>> 0, 38);
    cd.writeUInt32LE(entryOffset, 42);

    cdParts.push(cd, nameBuf);
  }

  const cdBuf = Buffer.concat(cdParts);
  const commentBuf = Buffer.from(comment, "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.byteLength, 20);

  const out = Buffer.concat([...localParts, cdBuf, eocd, commentBuf]);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}
