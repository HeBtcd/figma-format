


import * as zlib from 'node:zlib';
import { decodeKiwiMessage, decodeKiwiSchema } from './kiwi.mjs';
import { bytesToHex, ensureBytes, errorResult, normalizeParseError, sha256Bytes, successResult } from 'rewasm/result';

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
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;

const KIWI_MAGICS = Object.freeze(['fig-kiwi', 'fig-jam.']);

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

function readU64LE(bytes, offset) {
  const lo = BigInt(readU32LE(bytes, offset));
  const hi = BigInt(readU32LE(bytes, offset + 4));
  const val = lo | (hi << 32n);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FigParseError('UNSUPPORTED_ZIP64', `ZIP64 integer exceeds safe range at offset ${offset}`, offset);
  }
  return Number(val);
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
  const bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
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
      throw new FigParseError(
        'TRUNCATED_CHUNK',
        `Truncated fig-kiwi chunk size header at offset ${pos} (needed 4 bytes, ${bytes.length - pos} remaining)`,
        pos,
      );
    }
    const chunkOffset = pos;
    const rawSize = readU32LE(bytes, pos);
    const dataOffset = pos + 4;
    if (dataOffset + rawSize > bytes.length) {
      throw new FigParseError(
        'TRUNCATED_CHUNK',
        `Truncated fig-kiwi chunk ${chunks.length} payload at offset ${chunkOffset} (needed ${rawSize} bytes, ${bytes.length - dataOffset} remaining)`,
        chunkOffset,
      );
    }

    const rawSlice = bytes.subarray(dataOffset, dataOffset + rawSize);
    const rawSha256 = sha256Bytes(rawSlice);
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
    sha256: sha256Bytes(bytes),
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

function parseZip64ExtraField(bytes, extraOffset, extraLen, initial) {
  let { compressedSize, uncompressedSize, localHeaderOffset } = initial;
  const needUncomp = uncompressedSize === 0xffffffff;
  const needComp = compressedSize === 0xffffffff;
  const needOffset = localHeaderOffset === 0xffffffff;
  if (!needUncomp && !needComp && !needOffset) {
    return { compressedSize, uncompressedSize, localHeaderOffset };
  }

  let p = extraOffset;
  const end = extraOffset + extraLen;
  while (p + 4 <= end) {
    const headerId = readU16LE(bytes, p);
    const dataSize = readU16LE(bytes, p + 2);
    p += 4;
    if (p + dataSize > end) {
      throw new FigParseError('INVALID_ZIP64_EXTRA', 'Truncated ZIP extra field', p - 4);
    }
    if (headerId === ZIP64_EXTRA_ID) {
      let q = p;
      const qEnd = p + dataSize;
      if (needUncomp) {
        if (q + 8 > qEnd) throw new FigParseError('INVALID_ZIP64_EXTRA', 'ZIP64 extra missing uncompressedSize', p);
        uncompressedSize = readU64LE(bytes, q);
        q += 8;
      }
      if (needComp) {
        if (q + 8 > qEnd) throw new FigParseError('INVALID_ZIP64_EXTRA', 'ZIP64 extra missing compressedSize', p);
        compressedSize = readU64LE(bytes, q);
        q += 8;
      }
      if (needOffset) {
        if (q + 8 > qEnd) throw new FigParseError('INVALID_ZIP64_EXTRA', 'ZIP64 extra missing localHeaderOffset', p);
        localHeaderOffset = readU64LE(bytes, q);
        q += 8;
      }
      return { compressedSize, uncompressedSize, localHeaderOffset };
    }
    p += dataSize;
  }

  throw new FigParseError('INVALID_ZIP64_EXTRA', 'ZIP entry uses 0xffffffff sentinel without ZIP64 extra field', extraOffset);
}

function resolveZip64DirectoryHeader(bytes, eocdOffset, totalEntries, cdSize, cdOffset) {
  if (totalEntries !== 0xffff && cdSize !== 0xffffffff && cdOffset !== 0xffffffff) {
    return { totalEntries, cdSize, cdOffset };
  }
  const locOffset = eocdOffset - 20;
  if (locOffset < 0 || readU32LE(bytes, locOffset) !== ZIP64_LOCATOR_SIG) {
    throw new FigParseError('UNSUPPORTED_ZIP64', 'ZIP64 archives without valid ZIP64 EOCD locator are not supported', eocdOffset);
  }
  const zip64EocdOffset = readU64LE(bytes, locOffset + 8);
  if (zip64EocdOffset + 56 > locOffset || readU32LE(bytes, zip64EocdOffset) !== ZIP64_EOCD_SIG) {
    throw new FigParseError('UNSUPPORTED_ZIP64', 'Invalid ZIP64 EOCD record', zip64EocdOffset);
  }
  const resolvedTotal = totalEntries === 0xffff ? readU64LE(bytes, zip64EocdOffset + 32) : totalEntries;
  const resolvedCdSize = cdSize === 0xffffffff ? readU64LE(bytes, zip64EocdOffset + 40) : cdSize;
  const resolvedCdOffset = cdOffset === 0xffffffff ? readU64LE(bytes, zip64EocdOffset + 48) : cdOffset;
  return {
    totalEntries: resolvedTotal,
    cdSize: resolvedCdSize,
    cdOffset: resolvedCdOffset,
  };
}

function parseZipDirectory(bytes) {
  const eocdOffset = findEocdOffset(bytes);
  const rawTotalEntries = readU16LE(bytes, eocdOffset + 10);
  const rawCdSize = readU32LE(bytes, eocdOffset + 12);
  const rawCdOffset = readU32LE(bytes, eocdOffset + 16);

  const { totalEntries, cdSize, cdOffset } = resolveZip64DirectoryHeader(
    bytes,
    eocdOffset,
    rawTotalEntries,
    rawCdSize,
    rawCdOffset,
  );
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
    const rawCompressedSize = readU32LE(bytes, pos + 20);
    const rawUncompressedSize = readU32LE(bytes, pos + 24);
    const nameLen = readU16LE(bytes, pos + 28);
    const extraLen = readU16LE(bytes, pos + 30);
    const commentLen = readU16LE(bytes, pos + 32);
    const diskNumberStart = readU16LE(bytes, pos + 34);
    const rawLocalHeaderOffset = readU32LE(bytes, pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) {
      throw new FigParseError('TRUNCATED_ZIP_CD', `Central Directory entry ${i} exceeds CD bounds`, pos);
    }

    const { compressedSize, uncompressedSize, localHeaderOffset } = parseZip64ExtraField(
      bytes,
      pos + 46 + nameLen,
      extraLen,
      {
        compressedSize: rawCompressedSize,
        uncompressedSize: rawUncompressedSize,
        localHeaderOffset: rawLocalHeaderOffset,
        diskNumberStart,
      },
    );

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

  const actualCrc = zlib.crc32(decompressed) >>> 0;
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
  const bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
  const includeEntryBytes = options.includeEntryBytes === true;
  const includeChunkBytes = options.includeChunkBytes === true;

  if (!isZipSignature(bytes)) {
    throw new FigParseError(
      'INVALID_MAGIC',
      `Expected ZIP signature (504b0304 or 504b0506), got ${bytesToHex(bytes, 0, Math.min(4, bytes.length))}`,
      0,
    );
  }

  const records = parseZipDirectory(bytes);
  const entries = [];
  const kiwis = [];

  for (const rec of records) {
    const compressedSlice = bytes.subarray(rec.dataOffset, rec.dataOffset + rec.compressedSize);
    const compressedSha256 = sha256Bytes(compressedSlice);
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
      sha256: decompressed ? sha256Bytes(decompressed) : null,
      decompression,
    };
    if (includeEntryBytes) {
      entry.bytes = decompressed ?? bytes.slice(rec.dataOffset, rec.dataOffset + rec.compressedSize);
    }
    entries.push(entry);

    if (decompressed && detectKiwiMagic(decompressed) !== null) {
      kiwis.push({
        entryPath: rec.path,
        ...parseFigKiwiCore(decompressed, { includeChunkBytes }),
      });
    }
  }

  return {
    container: 'zip',
    byteLength: bytes.length,
    sha256: sha256Bytes(bytes),
    entryCount: entries.length,
    entries,
    kiwi: kiwis[0] ?? null,
    kiwis,
    containerEncoding: {
      status: 'raw-carried',
      span: { offset: 0, byteLength: bytes.length },
    },
  };
}





export function extractFigZipEntry(inputBytes, entryPath) {
  const bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new FigParseError('INVALID_PATH', 'entryPath must be a non-empty string');
  }
  const records = parseZipDirectory(bytes);
  const rec = records.find((r) => r.path === entryPath);
  if (!rec) {
    throw new FigParseError('ENTRY_NOT_FOUND', `ZIP entry not found: "${entryPath}"`);
  }
  if ((rec.flags & 1) !== 0) {
    throw new FigParseError('ENCRYPTED_ENTRY', `ZIP entry "${entryPath}" is encrypted and cannot be extracted`, rec.localHeaderOffset);
  }
  return inflateZipRecord(bytes, rec).decompressed;
}





function parseFigCore(inputBytes, options = {}) {
  const bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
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







function hasZstdMagic(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  );
}

function hasZlibHeader(bytes) {
  if (bytes.length < 2) return false;
  const cmf = bytes[0];
  const flg = bytes[1];
  return (cmf & 0x0f) === 8 && (cmf >> 4) <= 7 && (((cmf << 8) | flg) % 31) === 0;
}

function decodeFigChunkAuto(rawBytes, label) {
  if (hasZstdMagic(rawBytes)) {
    return {
      encoding: 'zstd',
      status: 'detected',
      bytes: inflateFigChunk(rawBytes, 'zstd', label),
    };
  }
  try {
    return {
      encoding: 'deflate-raw',
      status: 'detected',
      bytes: inflateFigChunk(rawBytes, 'deflate-raw', label),
    };
  } catch (deflateErr) {
    if (hasZlibHeader(rawBytes)) {
      return {
        encoding: 'zlib',
        status: 'detected',
        bytes: inflateFigChunk(rawBytes, 'zlib', label),
      };
    }
    throw deflateErr;
  }
}

function resolveChunkEncodingForIndex(options, idx) {
  if (Array.isArray(options.chunkEncodings) && typeof options.chunkEncodings[idx] === 'string') {
    return options.chunkEncodings[idx];
  }
  if (typeof options.chunkEncoding === 'string') {
    return options.chunkEncoding;
  }
  return 'auto';
}

function decodeFigChunk(rawBytes, encodingSpec, label) {
  if (encodingSpec === 'auto') {
    return decodeFigChunkAuto(rawBytes, label);
  }
  return {
    encoding: encodingSpec,
    status: 'explicit',
    bytes: inflateFigChunk(rawBytes, encodingSpec, label),
  };
}

function decodeFigKiwiCore(inputBytes, options = {}) {
  const bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
  const rootType = options.rootType === undefined ? null : options.rootType;
  const includeData = options.includeData !== false;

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

  const chunkDecodings = new Map();
  const schemaDecoded = decodeFigChunk(kiwiStream.chunks[0].bytes, resolveChunkEncodingForIndex(options, 0), 'chunk 0');
  chunkDecodings.set(0, { encoding: schemaDecoded.encoding, status: schemaDecoded.status });
  const schemaResult = decodeKiwiSchema(schemaDecoded.bytes);
  if (!schemaResult.ok) {
    throw new FigParseError('SCHEMA_DECODE_FAILED', schemaResult.error.message, kiwiStream.chunks[0].dataOffset, schemaResult.error);
  }
  const schema = schemaResult.value;
  let resolvedRootType = null;
  let data = null;

  if (includeData && kiwiStream.chunks.length >= 2) {
    const dataDecoded = decodeFigChunk(kiwiStream.chunks[1].bytes, resolveChunkEncodingForIndex(options, 1), 'chunk 1');
    chunkDecodings.set(1, { encoding: dataDecoded.encoding, status: dataDecoded.status });
    const decoded = decodeKiwiMessage(schema, dataDecoded.bytes, { rootType });
    if (!decoded.ok) {
      throw new FigParseError('MESSAGE_DECODE_FAILED', decoded.error.message, kiwiStream.chunks[1].dataOffset, decoded.error);
    }
    resolvedRootType = decoded.value.rootType;
    data = decoded.value.data;
  }

  const chunks = kiwiStream.chunks.map(({ bytes: _omit, ...meta }) => ({
    ...meta,
    decoding: chunkDecodings.get(meta.index) ?? {
      encoding: null,
      status: meta.index === 1 && !includeData ? 'skipped' : 'raw-carried',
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
    bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = parser(bytes);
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
    bytes = ensureBytes(inputBytes, FigParseError, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = decodeFigKiwiCore(bytes, options);
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'FIG_KIWI_DECODE_FAILED', bytes.length);
  }
}
