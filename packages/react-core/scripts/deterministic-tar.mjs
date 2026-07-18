const TAR_BLOCK_SIZE = 512;
const NORMALIZED_FILE_MODE = 0o644;
const STORED_BLOCK_MAX_LENGTH = 0xffff;
const GZIP_HEADER = Buffer.from([
  0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff,
]);

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

function crc32(content) {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Emit DEFLATE stored blocks without relying on a native zlib implementation. */
function createStoredGzip(content) {
  const blocks = [GZIP_HEADER];
  for (let offset = 0; offset < content.length; ) {
    const length = Math.min(STORED_BLOCK_MAX_LENGTH, content.length - offset);
    const final = offset + length === content.length;
    const header = Buffer.alloc(5);
    header[0] = final ? 1 : 0;
    header.writeUInt16LE(length, 1);
    header.writeUInt16LE(~length & 0xffff, 3);
    blocks.push(header, content.subarray(offset, offset + length));
    offset += length;
  }

  if (content.length === 0) {
    blocks.push(Buffer.from([1, 0, 0, 0xff, 0xff]));
  }

  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(content), 0);
  trailer.writeUInt32LE(content.length >>> 0, 4);
  blocks.push(trailer);
  return Buffer.concat(blocks);
}

function writeString(header, offset, length, value, field) {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length > length) {
    throw new Error(`${field} exceeds the ustar field width`);
  }
  encoded.copy(header, offset);
}

function writeOctal(header, offset, length, value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  const encoded = value.toString(8).padStart(length - 1, "0");
  if (encoded.length > length - 1) {
    throw new Error(`${field} exceeds the ustar field width`);
  }
  writeString(header, offset, length - 1, encoded, field);
  header[offset + length - 1] = 0;
}

function splitUstarPath(archivePath) {
  if (
    archivePath.length === 0 ||
    archivePath.startsWith("/") ||
    archivePath.includes("\\") ||
    archivePath.includes("\0") ||
    archivePath.split("/").some((segment) => segment === "..")
  ) {
    throw new Error(`unsafe archive path: ${JSON.stringify(archivePath)}`);
  }
  if (Buffer.byteLength(archivePath, "utf8") <= 100) {
    return { name: archivePath, prefix: "" };
  }

  for (let slash = archivePath.lastIndexOf("/"); slash > 0; ) {
    const prefix = archivePath.slice(0, slash);
    const name = archivePath.slice(slash + 1);
    if (
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(name, "utf8") <= 100
    ) {
      return { name, prefix };
    }
    slash = archivePath.lastIndexOf("/", slash - 1);
  }
  throw new Error(
    `archive path cannot be represented in ustar: ${archivePath}`,
  );
}

function createHeader(archivePath, content, sourceDateEpoch) {
  const header = Buffer.alloc(TAR_BLOCK_SIZE);
  const { name, prefix } = splitUstarPath(archivePath);

  writeString(header, 0, 100, name, "path name");
  writeOctal(header, 100, 8, NORMALIZED_FILE_MODE, "mode");
  writeOctal(header, 108, 8, 0, "uid");
  writeOctal(header, 116, 8, 0, "gid");
  writeOctal(header, 124, 12, content.length, "size");
  writeOctal(header, 136, 12, sourceDateEpoch, "mtime");
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  writeString(header, 257, 6, "ustar\0", "magic");
  writeString(header, 263, 2, "00", "version");
  writeString(header, 265, 32, "root", "uname");
  writeString(header, 297, 32, "root", "gname");
  writeOctal(header, 329, 8, 0, "device major");
  writeOctal(header, 337, 8, 0, "device minor");
  writeString(header, 345, 155, prefix, "path prefix");

  const checksum = header.reduce((total, byte) => total + byte, 0);
  const encodedChecksum = checksum.toString(8).padStart(6, "0");
  if (encodedChecksum.length > 6) {
    throw new Error("checksum exceeds the ustar field width");
  }
  writeString(header, 148, 6, encodedChecksum, "checksum");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/**
 * Build a byte-for-byte deterministic ustar+gzip archive from file entries.
 * Caller-provided filesystem ownership and modes are intentionally ignored.
 */
export function createDeterministicTarGzip(entries, { sourceDateEpoch }) {
  if (!Number.isSafeInteger(sourceDateEpoch) || sourceDateEpoch < 0) {
    throw new Error("sourceDateEpoch must be a non-negative safe integer");
  }

  const normalized = entries
    .map((entry) => ({
      path: entry.path,
      content: Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content),
    }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  const uniquePaths = new Set();
  const blocks = [];
  for (const entry of normalized) {
    if (uniquePaths.has(entry.path)) {
      throw new Error(`duplicate archive path: ${entry.path}`);
    }
    uniquePaths.add(entry.path);
    blocks.push(createHeader(entry.path, entry.content, sourceDateEpoch));
    blocks.push(entry.content);
    const padding =
      (TAR_BLOCK_SIZE - (entry.content.length % TAR_BLOCK_SIZE)) %
      TAR_BLOCK_SIZE;
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2));

  return createStoredGzip(Buffer.concat(blocks));
}
