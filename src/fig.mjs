


import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { decodeKiwiMessage, decodeKiwiSchema } from './kiwi.mjs';
import { bindRawBytes, concatBytes, errorResult, getRawBytes, normalizeParseError, successResult } from './result.mjs';

export class FigParseError extends Error {
  constructor(code, message, offset = null, detail = null) {
    super(offset === null ? `[${code}] ${message}` : `[${code}] ${message} (at offset ${offset})`);
    this.name = 'FigParseError';
    this.code = code;
    this.offset = offset;
    this.detail = detail;
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const KIWI_MAGICS = Object.freeze(['fig-kiwi', 'fig-jam.']);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function ensureUint8Array(input, label = 'bytes') {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new FigParseError('INVALID_INPUT', `${label} must be a Uint8Array, Buffer, or ArrayBuffer`);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function bytesToHex(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i < end; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function detectKiwiMagic(bytes) {
  if (bytes.length < 8) return null;
  let ascii = '';
  for (let i = 0; i < 8; i++) {
    ascii += String.fromCharCode(bytes[i]);
  }
  return KIWI_MAGICS.includes(ascii) ? ascii : null;
}

function isZipSignature(bytes) {
  if (bytes.length < 4) return false;
  const sig = readU32LE(bytes, 0);
  return sig === ZIP_LOCAL_SIG || sig === ZIP_EOCD_SIG;
}






function parseFigKiwiCore(inputBytes, options = {}) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const includeChunkBytes = options.includeChunkBytes === true;

  if (bytes.length < 12) {
    throw new FigParseError(
      'TRUNCATED_HEADER',
      `fig-kiwi stream must be at least 12 bytes (got ${bytes.length})`,
      0,
    );
  }

  const magic = detectKiwiMagic(bytes);
  if (!magic) {
    throw new FigParseError(
      'INVALID_MAGIC',
      `Invalid fig-kiwi magic bytes: ${bytesToHex(bytes, 0, 8)} (expected "fig-kiwi" or "fig-jam.")`,
      0,
    );
  }

  const version = readU32LE(bytes, 8);
  const chunks = [];
  let pos = 12;
  let consumedByteLength = bytes.length;

  while (pos < bytes.length) {
    if (pos + 4 > bytes.length) {
      consumedByteLength = pos;
      break;
    }
    const chunkOffset = pos;
    const rawSize = readU32LE(bytes, pos);
    const dataOffset = pos + 4;
    if (dataOffset + rawSize > bytes.length) {
      consumedByteLength = chunkOffset;
      break;
    }

    const rawSlice = bytes.subarray(dataOffset, dataOffset + rawSize);
    const rawSha256 = sha256Hex(rawSlice);
    const chunkEntry = {
      index: chunks.length,
      offset: chunkOffset,
      dataOffset,
      endOffset: dataOffset + rawSize,
      rawSize,
      rawSha256,
      encoding: {
        status: 'unlabeled',
        prefixOffset: dataOffset,
        prefixHex: bytesToHex(rawSlice, 0, Math.min(4, rawSlice.length)),
      },
    };
    if (includeChunkBytes) {
      chunkEntry.bytes = bytes.slice(dataOffset, dataOffset + rawSize);
    }
    chunks.push(chunkEntry);
    pos = dataOffset + rawSize;
  }

  return {
    container: magic,
    magic,
    version,
    byteLength: bytes.length,
    sha256: sha256Hex(bytes),
    chunkCount: chunks.length,
    chunks,
    consumedByteLength,
    unconsumedByteLength: bytes.length - consumedByteLength,
  };
}

function findEocdOffset(bytes) {
  if (bytes.length < 22) {
    throw new FigParseError('TRUNCATED_ZIP', `ZIP archive must be at least 22 bytes (got ${bytes.length})`, 0);
  }
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (readU32LE(bytes, i) === ZIP_EOCD_SIG) {
      const commentLen = readU16LE(bytes, i + 20);
      if (i + 22 + commentLen === bytes.length) {
        return i;
      }
    }
  }
  throw new FigParseError('INVALID_ZIP_EOCD', 'Could not locate valid ZIP End-of-Central-Directory record');
}

function parseZipDirectory(bytes) {
  const eocdOffset = findEocdOffset(bytes);
  const totalEntries = readU16LE(bytes, eocdOffset + 10);
  const cdSize = readU32LE(bytes, eocdOffset + 12);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new FigParseError('UNSUPPORTED_ZIP64', 'ZIP64 archives are not supported', eocdOffset);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new FigParseError(
      'OUT_OF_BOUNDS',
      `ZIP Central Directory [${cdOffset}, ${cdOffset + cdSize}) exceeds EOCD offset ${eocdOffset}`,
      cdOffset,
    );
  }

  const records = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new FigParseError('TRUNCATED_ZIP_CD', `Truncated Central Directory entry ${i}`, pos);
    }
    const sig = readU32LE(bytes, pos);
    if (sig !== ZIP_CD_SIG) {
      throw new FigParseError(
        'INVALID_ZIP_CD',
        `Invalid Central Directory signature 0x${sig.toString(16)} at entry ${i}`,
        pos,
      );
    }
    const flags = readU16LE(bytes, pos + 8);
    const compressionMethod = readU16LE(bytes, pos + 10);
    const expectedCrc32 = readU32LE(bytes, pos + 16);
    const compressedSize = readU32LE(bytes, pos + 20);
    const uncompressedSize = readU32LE(bytes, pos + 24);
    const nameLen = readU16LE(bytes, pos + 28);
    const extraLen = readU16LE(bytes, pos + 30);
    const commentLen = readU16LE(bytes, pos + 32);
    const localHeaderOffset = readU32LE(bytes, pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) {
      throw new FigParseError('TRUNCATED_ZIP_CD', `Central Directory entry ${i} exceeds CD bounds`, pos);
    }

    let path;
    try {
      path = UTF8_DECODER.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    } catch {
      throw new FigParseError('INVALID_UTF8', `Invalid UTF-8 filename in ZIP entry ${i}`, pos + 46);
    }


    if (localHeaderOffset + 30 > bytes.length) {
      throw new FigParseError(
        'OUT_OF_BOUNDS',
        `ZIP local header offset ${localHeaderOffset} out of bounds for "${path}"`,
        localHeaderOffset,
      );
    }
    const localSig = readU32LE(bytes, localHeaderOffset);
    if (localSig !== ZIP_LOCAL_SIG) {
      throw new FigParseError(
        'INVALID_ZIP_LOCAL_HEADER',
        `Invalid ZIP local header signature 0x${localSig.toString(16)} for "${path}"`,
        localHeaderOffset,
      );
    }
    const localNameLen = readU16LE(bytes, localHeaderOffset + 26);
    const localExtraLen = readU16LE(bytes, localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compressedSize > bytes.length) {
      throw new FigParseError(
        'OUT_OF_BOUNDS',
        `ZIP entry "${path}" data [${dataOffset}, ${dataOffset + compressedSize}) exceeds archive length ${bytes.length}`,
        dataOffset,
      );
    }

    records.push({
      path,
      flags,
      compressionMethod,
      expectedCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
    });
    pos = recordEnd;
  }

  return records;
}

function inflateZipRecord(bytes, rec) {
  const compressedSlice = bytes.subarray(rec.dataOffset, rec.dataOffset + rec.compressedSize);
  let decompressed;
  let compressionName;
  if (rec.compressionMethod === 0) {
    compressionName = 'stored';
    if (rec.compressedSize !== rec.uncompressedSize) {
      throw new FigParseError(
        'INVALID_ZIP_ENTRY',
        `Stored ZIP entry "${rec.path}" has mismatched sizes (${rec.compressedSize} vs ${rec.uncompressedSize})`,
        rec.dataOffset,
      );
    }
    decompressed = bytes.slice(rec.dataOffset, rec.dataOffset + rec.compressedSize);
  } else if (rec.compressionMethod === 8) {
    compressionName = 'deflate';
    try {
      const out = zlib.inflateRawSync(compressedSlice);
      decompressed = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    } catch (err) {
      throw new FigParseError(
        'INFLATE_FAILED',
        `Failed to inflate ZIP entry "${rec.path}": ${err.message}`,
        rec.dataOffset,
      );
    }
    if (decompressed.length !== rec.uncompressedSize) {
      throw new FigParseError(
        'SIZE_MISMATCH',
        `Decompressed ZIP entry "${rec.path}" size ${decompressed.length} != header uncompressedSize ${rec.uncompressedSize}`,
        rec.dataOffset,
      );
    }
  } else {
    throw new FigParseError(
      'UNSUPPORTED_COMPRESSION',
      `Unsupported ZIP compression method ${rec.compressionMethod} for "${rec.path}"`,
      rec.localHeaderOffset,
    );
  }

  const actualCrc = crc32(decompressed);
  if (actualCrc !== rec.expectedCrc32) {
    throw new FigParseError(
      'CRC32_MISMATCH',
      `CRC-32 mismatch for ZIP entry "${rec.path}" (computed ${actualCrc.toString(16).padStart(8, '0')}, expected ${rec.expectedCrc32.toString(16).padStart(8, '0')})`,
      rec.dataOffset,
    );
  }

  return { compressionName, decompressed };
}






function parseFigZipCore(inputBytes, options = {}) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const includeEntryBytes = options.includeEntryBytes === true;
  const includeChunkBytes = options.includeChunkBytes === true;

  if (!isZipSignature(bytes)) {
    throw new FigParseError(
      'INVALID_MAGIC',
      `Expected ZIP signature (504b0304 or 504b0506), got ${bytesToHex(bytes, 0, Math.min(4, bytes.length))}`,
      0,
    );
  }

  let records;
  try {
    records = parseZipDirectory(bytes);
  } catch (err) {
    if (err instanceof FigParseError && err.code === 'UNSUPPORTED_ZIP64') {
      return {
        container: 'zip',
        byteLength: bytes.length,
        sha256: sha256Hex(bytes),
        entryCount: null,
        entries: [],
        kiwi: null,
        zip64: {
          status: 'raw-carried',
          offset: err.offset,
        },
        containerEncoding: {
          status: 'raw-carried',
          span: { offset: 0, byteLength: bytes.length },
        },
      };
    }
    throw err;
  }
  const entries = [];
  let kiwi = null;

  for (const rec of records) {
    const compressedSlice = bytes.subarray(rec.dataOffset, rec.dataOffset + rec.compressedSize);
    const compressedSha256 = sha256Hex(compressedSlice);
    let compressionName = null;
    let decompressed = null;
    let decompression;
    if ((rec.flags & 1) !== 0) {
      decompression = { status: 'raw-carried', reason: 'encrypted-entry' };
    } else if (rec.compressionMethod !== 0 && rec.compressionMethod !== 8) {
      decompression = { status: 'raw-carried', reason: 'unsupported-method' };
    } else {
      const inflated = inflateZipRecord(bytes, rec);
      compressionName = inflated.compressionName;
      decompressed = inflated.decompressed;
      decompression = { status: 'decoded', method: compressionName };
    }

    const entry = {
      path: rec.path,
      flags: rec.flags,
      compressionMethod: rec.compressionMethod,
      compressionName,
      compressedSize: rec.compressedSize,
      uncompressedSize: rec.uncompressedSize,
      crc32: rec.expectedCrc32.toString(16).padStart(8, '0'),
      localHeaderOffset: rec.localHeaderOffset,
      dataOffset: rec.dataOffset,
      endOffset: rec.dataOffset + rec.compressedSize,
      compressedSha256,
      sha256: decompressed ? sha256Hex(decompressed) : null,
      decompression,
    };
    if (includeEntryBytes && decompressed) {
      entry.bytes = decompressed;
    }
    entries.push(entry);

    if (decompressed && kiwi === null && detectKiwiMagic(decompressed) !== null) {
      kiwi = {
        entryPath: rec.path,
        ...parseFigKiwiCore(decompressed, { includeChunkBytes }),
      };
    }
  }

  return {
    container: 'zip',
    byteLength: bytes.length,
    sha256: sha256Hex(bytes),
    entryCount: entries.length,
    entries,
    kiwi,
    containerEncoding: {
      status: 'raw-carried',
      span: { offset: 0, byteLength: bytes.length },
    },
  };
}





export function extractFigZipEntry(inputBytes, entryPath) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new FigParseError('INVALID_PATH', 'entryPath must be a non-empty string');
  }
  const records = parseZipDirectory(bytes);
  const rec = records.find((r) => r.path === entryPath);
  if (!rec) {
    throw new FigParseError('ENTRY_NOT_FOUND', `ZIP entry not found: "${entryPath}"`);
  }
  return inflateZipRecord(bytes, rec).decompressed;
}





function parseFigCore(inputBytes, options = {}) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  if (bytes.length < 4) {
    throw new FigParseError('TRUNCATED_HEADER', `Input too short to detect .fig container (${bytes.length} bytes)`, 0);
  }
  if (isZipSignature(bytes)) {
    return parseFigZipCore(bytes, options);
  }
  if (detectKiwiMagic(bytes) !== null) {
    return parseFigKiwiCore(bytes, options);
  }
  throw new FigParseError(
    'INVALID_MAGIC',
    `Unrecognized .fig container magic: ${bytesToHex(bytes, 0, Math.min(8, bytes.length))} (expected ZIP, "fig-kiwi", or "fig-jam.")`,
    0,
  );
}







function decodeFigKiwiCore(inputBytes, options = {}) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const rootType = options.rootType === undefined ? null : options.rootType;
  const includeData = options.includeData !== false;
  const chunkEncoding = typeof options.chunkEncoding === 'string' ? options.chunkEncoding : 'deflate-raw';

  const parsed = parseFigCore(bytes, {
    includeEntryBytes: false,
    includeChunkBytes: true,
  });

  let kiwiStream;
  let entryPath = null;
  if (parsed.container === 'zip') {
    if (!parsed.kiwi) {
      throw new FigParseError('NO_KIWI_STREAM', 'ZIP archive contains no fig-kiwi or fig-jam. entry');
    }
    kiwiStream = parsed.kiwi;
    entryPath = parsed.kiwi.entryPath;
  } else {
    kiwiStream = parsed;
  }

  if (kiwiStream.chunks.length < 1) {
    throw new FigParseError('MISSING_SCHEMA_CHUNK', 'fig-kiwi stream contains no schema chunk (chunk 0)');
  }

  const schemaBytes = inflateFigChunk(kiwiStream.chunks[0].bytes, chunkEncoding, 'chunk 0');
  const schemaResult = decodeKiwiSchema(schemaBytes);
  if (!schemaResult.ok) {
    throw new FigParseError('SCHEMA_DECODE_FAILED', schemaResult.error.message, kiwiStream.chunks[0].dataOffset, schemaResult.error);
  }
  const schema = schemaResult.value;
  let resolvedRootType = null;
  let data = null;

  if (includeData && kiwiStream.chunks.length >= 2) {
    const dataBytes = inflateFigChunk(kiwiStream.chunks[1].bytes, chunkEncoding, 'chunk 1');
    const decoded = decodeKiwiMessage(schema, dataBytes, { rootType });
    if (!decoded.ok) {
      throw new FigParseError('MESSAGE_DECODE_FAILED', decoded.error.message, kiwiStream.chunks[1].dataOffset, decoded.error);
    }
    resolvedRootType = decoded.value.rootType;
    data = decoded.value.data;
  }

  const chunks = kiwiStream.chunks.map(({ bytes: _omit, ...meta }) => ({
    ...meta,
    decoding: {
      encoding: chunkEncoding,
      status: 'explicit',
    },
  }));

  const result = {
    container: parsed.container,
    entryPath,
    magic: kiwiStream.magic,
    version: kiwiStream.version,
    byteLength: parsed.byteLength,
    sha256: parsed.sha256,
    chunkCount: kiwiStream.chunkCount,
    chunks,
    schema,
    rootType: resolvedRootType,
    data,
  };
  if (parsed.container === 'zip') {
    result.entryCount = parsed.entryCount;
    result.entries = parsed.entries;
  }
  return result;
}

function inflateFigChunk(rawBytes, encoding, label) {
  try {
    if (encoding === 'none') return rawBytes.slice();
    if (encoding === 'deflate-raw') return new Uint8Array(zlib.inflateRawSync(rawBytes));
    if (encoding === 'zlib') return new Uint8Array(zlib.inflateSync(rawBytes));
    if (encoding === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return new Uint8Array(zlib.zstdDecompressSync(rawBytes));
  } catch (err) {
    throw new FigParseError('INFLATE_FAILED', `Failed to decode ${label} as ${encoding}: ${err.message}`);
  }
  throw new FigParseError('UNSUPPORTED_ENCODING', `Unsupported explicit fig chunk encoding "${encoding}"`);
}

function parseInputOrError(inputBytes, parser, kind) {
  let bytes;
  try {
    bytes = ensureUint8Array(inputBytes, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = parser(bytes);
    bindRawBytes(value, bytes, kind);
    const consumed = Number.isInteger(value.consumedByteLength) ? value.consumedByteLength : bytes.length;
    return successResult(value, bytes.length, { offset: consumed, length: bytes.length - consumed });
  } catch (err) {
    return normalizeParseError(err, `${kind.toUpperCase().replaceAll('-', '_')}_PARSE_FAILED`, bytes.length);
  }
}

export function parseFigKiwi(inputBytes, options = {}) {
  return parseInputOrError(inputBytes, (bytes) => parseFigKiwiCore(bytes, options), 'fig-kiwi-stream');
}

export function parseFigZip(inputBytes, options = {}) {
  return parseInputOrError(inputBytes, (bytes) => parseFigZipCore(bytes, options), 'zip-container');
}

export function parseFig(inputBytes, options = {}) {
  return parseInputOrError(inputBytes, (bytes) => parseFigCore(bytes, options), 'fig-container');
}

export function decodeFigKiwi(inputBytes, options = {}) {
  let bytes;
  try {
    bytes = ensureUint8Array(inputBytes, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = decodeFigKiwiCore(bytes, options);
    bindRawBytes(value, bytes, 'fig-kiwi-decoded');
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'FIG_KIWI_DECODE_FAILED', bytes.length);
  }
}

function rawForDecoded(decoded, label) {
  const facts = decoded && typeof decoded === 'object' && decoded.ok === true && decoded.value ? decoded.value : decoded;
  const raw = getRawBytes(facts) ?? getRawBytes(decoded);
  if (!raw) throw new FigParseError('MISSING_RAW_SPAN', `${label} does not carry its raw source bytes`);
  return { facts, raw };
}

export function encodeFigKiwi(decoded) {
  const { facts, raw } = rawForDecoded(decoded, 'decoded fig-kiwi stream');
  if (!facts || !Array.isArray(facts.chunks)) {
    throw new FigParseError('INVALID_INPUT', 'encodeFigKiwi requires a decoded fig-kiwi stream');
  }
  const parts = [raw.slice(0, 12)];
  let pos = 12;
  for (const chunk of facts.chunks) {
    if (!Number.isInteger(chunk.offset) || !Number.isInteger(chunk.endOffset) || chunk.offset !== pos || chunk.endOffset < chunk.offset || chunk.endOffset > raw.length) {
      throw new FigParseError('NONCONTIGUOUS_CHUNKS', `raw chunk span for index ${chunk.index} is not contiguous`, pos);
    }
    parts.push(raw.slice(chunk.offset, chunk.endOffset));
    pos = chunk.endOffset;
  }
  if (Number.isInteger(facts.consumedByteLength) && facts.consumedByteLength !== pos) {
    throw new FigParseError('INVALID_RAW_SPAN', 'decoded fig-kiwi chunk spans do not match consumedByteLength', pos);
  }
  if (pos < raw.length) parts.push(raw.slice(pos));
  return concatBytes(parts);
}

export function encodeFigZip(decoded) {
  const { raw } = rawForDecoded(decoded, 'decoded ZIP container');
  return raw.slice();
}

export function encodeFig(decoded) {
  const { facts } = rawForDecoded(decoded, 'decoded fig container');
  if (facts.container === 'zip') return encodeFigZip(decoded);
  return encodeFigKiwi(decoded);
}
