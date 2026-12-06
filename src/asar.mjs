


import { createHash } from 'node:crypto';
import { bindRawBytes, concatBytes, errorResult, getRawBytes, normalizeParseError, successResult } from './result.mjs';

export class AsarParseError extends Error {
  constructor(code, message, offset = null, detail = null) {
    super(offset === null ? `[${code}] ${message}` : `[${code}] ${message} (at offset ${offset})`);
    this.name = 'AsarParseError';
    this.code = code;
    this.offset = offset;
    this.detail = detail;
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function ensureUint8Array(input, label = 'bytes') {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new AsarParseError('INVALID_INPUT', `${label} must be a Uint8Array, Buffer, or ArrayBuffer`);
}

function readU32LE(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function align4(n) {
  return (n + 3) & ~3;
}

function normalizeEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new AsarParseError('INVALID_PATH', 'ASAR entry path must be a non-empty string');
  }
  let normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+$/, '');
  if (normalized.length === 0) {
    throw new AsarParseError('INVALID_PATH', `ASAR entry path cannot be empty: ${JSON.stringify(rawPath)}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new AsarParseError('INVALID_PATH', `Illegal ASAR entry path segment in ${JSON.stringify(rawPath)}`);
    }
  }
  return parts.join('/');
}

function parseIntegerField(value, field, entryPath, allowNegative = false) {
  let num;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    num = Number(value);
  } else {
    throw new AsarParseError(
      'INVALID_ENTRY',
      `ASAR entry "${entryPath}" has invalid ${field}: ${JSON.stringify(value)}`,
    );
  }
  if (!Number.isSafeInteger(num) || (!allowNegative && num < 0)) {
    throw new AsarParseError(
      'INVALID_ENTRY',
      `ASAR entry "${entryPath}" has out-of-range ${field}: ${JSON.stringify(value)}`,
    );
  }
  return num;
}

function walkHeaderTree(node, prefix, dataOffset, totalByteLength, outEntries, counts) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new AsarParseError('INVALID_HEADER_NODE', `Invalid ASAR header node at "${prefix || '/'}"`);
  }
  if (!node.files || typeof node.files !== 'object' || Array.isArray(node.files)) {
    throw new AsarParseError('INVALID_HEADER_NODE', `ASAR directory node "${prefix || '/'}" missing "files" map`);
  }

  const names = Object.keys(node.files).sort(compareStrings);
  for (const name of names) {
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw new AsarParseError('INVALID_HEADER_NODE', `Illegal ASAR entry name ${JSON.stringify(name)}`);
    }
    const child = node.files[name];
    const entryPath = prefix ? `${prefix}/${name}` : name;
    if (!child || typeof child !== 'object' || Array.isArray(child)) {
      throw new AsarParseError('INVALID_ENTRY', `Invalid ASAR entry metadata at "${entryPath}"`);
    }

    if (Object.prototype.hasOwnProperty.call(child, 'files')) {
      counts.directories++;
      outEntries.push({
        path: entryPath,
        kind: 'directory',
        size: null,
        offset: null,
        absoluteOffset: null,
        unpacked: child.unpacked === true,
        executable: false,
        link: null,
        integrity: null,
      });
      walkHeaderTree(child, entryPath, dataOffset, totalByteLength, outEntries, counts);
    } else if (typeof child.link === 'string') {
      counts.links++;
      outEntries.push({
        path: entryPath,
        kind: 'link',
        size: null,
        offset: null,
        absoluteOffset: null,
        unpacked: child.unpacked === true,
        executable: false,
        link: child.link,
        integrity: null,
      });
    } else {
      const unpacked = child.unpacked === true;
      const executable = child.executable === true;
      const size = parseIntegerField(child.size, 'size', entryPath, true);
      let offset = null;
      let absoluteOffset = null;
      if (!unpacked) {
        offset = parseIntegerField(child.offset, 'offset', entryPath, false);
        absoluteOffset = dataOffset + offset;
        const effectiveSize = size > 0 ? size : 0;
        if (absoluteOffset < dataOffset || absoluteOffset + effectiveSize > totalByteLength) {
          throw new AsarParseError(
            'OUT_OF_BOUNDS',
            `ASAR entry "${entryPath}" range [${absoluteOffset}, ${absoluteOffset + effectiveSize}) exceeds archive length ${totalByteLength}`,
            absoluteOffset,
          );
        }
        counts.packedFiles++;
      } else {
        counts.unpackedFiles++;
      }
      counts.files++;
      outEntries.push({
        path: entryPath,
        kind: 'file',
        size,
        offset,
        absoluteOffset,
        unpacked,
        executable,
        link: null,
        integrity: child.integrity ?? null,
      });
    }
  }
}





function parseAsarHeaderCore(inputBytes) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  if (bytes.length < 16) {
    throw new AsarParseError(
      'TRUNCATED_HEADER',
      `ASAR archive must be at least 16 bytes (got ${bytes.length})`,
      0,
    );
  }


  const sizePicklePayloadLen = readU32LE(bytes, 0);
  if (sizePicklePayloadLen !== 4) {
    throw new AsarParseError(
      'INVALID_PICKLE_HEADER',
      `Invalid ASAR size-pickle payload size ${sizePicklePayloadLen} (expected 4)`,
      0,
    );
  }

  const headerSize = readU32LE(bytes, 4);
  if (headerSize < 8 || (headerSize & 3) !== 0) {
    throw new AsarParseError(
      'INVALID_PICKLE_HEADER',
      `Invalid ASAR headerSize ${headerSize} (must be >= 8 and 4-byte aligned)`,
      4,
    );
  }

  const dataOffset = 8 + headerSize;
  if (dataOffset > bytes.length) {
    throw new AsarParseError(
      'OUT_OF_BOUNDS',
      `ASAR header ends at offset ${dataOffset}, exceeding archive length ${bytes.length}`,
      4,
    );
  }


  const headerPicklePayloadLen = readU32LE(bytes, 8);
  if (headerPicklePayloadLen !== headerSize - 4) {
    throw new AsarParseError(
      'INVALID_PICKLE_HEADER',
      `ASAR header-pickle payload size ${headerPicklePayloadLen} does not match headerSize - 4 (${headerSize - 4})`,
      8,
    );
  }

  const jsonByteLength = readU32LE(bytes, 12);
  if (4 + align4(jsonByteLength) > headerPicklePayloadLen || 16 + jsonByteLength > dataOffset) {
    throw new AsarParseError(
      'INVALID_PICKLE_HEADER',
      `ASAR JSON string length ${jsonByteLength} exceeds header pickle payload ${headerPicklePayloadLen}`,
      12,
    );
  }

  let headerText;
  try {
    headerText = UTF8_DECODER.decode(bytes.subarray(16, 16 + jsonByteLength));
  } catch {
    throw new AsarParseError('INVALID_UTF8', 'ASAR header JSON is not valid UTF-8', 16);
  }

  let header;
  try {
    header = JSON.parse(headerText);
  } catch (err) {
    throw new AsarParseError('INVALID_HEADER_JSON', `Failed to parse ASAR header JSON: ${err.message}`, 16);
  }

  if (!header || typeof header !== 'object' || Array.isArray(header) || !header.files || typeof header.files !== 'object') {
    throw new AsarParseError('INVALID_HEADER_JSON', 'ASAR header root must be an object containing a "files" map', 16);
  }

  const entries = [];
  const counts = {
    total: 0,
    files: 0,
    packedFiles: 0,
    unpackedFiles: 0,
    directories: 0,
    links: 0,
  };
  walkHeaderTree(header, '', dataOffset, bytes.length, entries, counts);
  entries.sort((a, b) => compareStrings(a.path, b.path));
  counts.total = entries.length;

  return {
    byteLength: bytes.length,
    headerSize,
    jsonByteLength,
    dataOffset,
    header,
    entries,
    counts,
  };
}




export function listAsarEntries(bytesOrParsed) {
  if (bytesOrParsed instanceof Uint8Array || bytesOrParsed instanceof ArrayBuffer || ArrayBuffer.isView(bytesOrParsed)) {
    return parseAsarHeaderCore(bytesOrParsed).entries;
  }
  if (bytesOrParsed && typeof bytesOrParsed === 'object' && bytesOrParsed.ok === true && bytesOrParsed.value) {
    bytesOrParsed = bytesOrParsed.value;
  }
  if (bytesOrParsed && typeof bytesOrParsed === 'object' && Array.isArray(bytesOrParsed.entries)) {
    return bytesOrParsed.entries;
  }
  throw new AsarParseError('INVALID_INPUT', 'Expected ASAR Uint8Array or parseAsarHeader() result');
}

function lookupRawHeaderNode(rootHeader, normalizedPath) {
  const parts = normalizedPath.split('/');
  let cur = rootHeader;
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== 'object' || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, parts[i])) {
      return null;
    }
    cur = cur.files[parts[i]];
  }
  return cur;
}





export function readEntry(inputBytes, headerOrParsed, entryPath) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const normalizedPath = normalizeEntryPath(entryPath);

  let dataOffset;
  let rootHeader;
  if (headerOrParsed && typeof headerOrParsed === 'object' && headerOrParsed.ok === true && headerOrParsed.value) {
    headerOrParsed = headerOrParsed.value;
  }
  if (
    headerOrParsed &&
    typeof headerOrParsed === 'object' &&
    typeof headerOrParsed.dataOffset === 'number' &&
    headerOrParsed.header &&
    typeof headerOrParsed.header === 'object'
  ) {
    dataOffset = headerOrParsed.dataOffset;
    rootHeader = headerOrParsed.header;
  } else if (headerOrParsed && typeof headerOrParsed === 'object' && headerOrParsed.files) {
    const parsed = parseAsarHeaderCore(bytes);
    dataOffset = parsed.dataOffset;
    rootHeader = headerOrParsed;
  } else if (headerOrParsed === null || headerOrParsed === undefined) {
    const parsed = parseAsarHeaderCore(bytes);
    dataOffset = parsed.dataOffset;
    rootHeader = parsed.header;
  } else {
    throw new AsarParseError('INVALID_INPUT', 'headerOrParsed must be a parseAsarHeader() result, raw ASAR header, or null');
  }

  const node = lookupRawHeaderNode(rootHeader, normalizedPath);
  if (!node) {
    throw new AsarParseError('ENTRY_NOT_FOUND', `ASAR entry not found: "${normalizedPath}"`);
  }
  if (Object.prototype.hasOwnProperty.call(node, 'files')) {
    throw new AsarParseError('ENTRY_IS_DIRECTORY', `ASAR entry is a directory: "${normalizedPath}"`);
  }
  if (typeof node.link === 'string') {
    throw new AsarParseError('ENTRY_IS_LINK', `ASAR entry is a symlink: "${normalizedPath}" -> "${node.link}"`);
  }
  if (node.unpacked === true) {
    throw new AsarParseError('ENTRY_IS_UNPACKED', `ASAR entry is unpacked (not stored inside archive): "${normalizedPath}"`);
  }

  const size = parseIntegerField(node.size, 'size', normalizedPath, true);
  if (size < 0) {
    throw new AsarParseError(
      'NEGATIVE_SIZE',
      `ASAR entry "${normalizedPath}" has negative size (${size}) and cannot be read as packed bytes`,
    );
  }
  const offset = parseIntegerField(node.offset, 'offset', normalizedPath, false);
  const start = dataOffset + offset;
  const end = start + size;
  if (start < dataOffset || end > bytes.length) {
    throw new AsarParseError(
      'OUT_OF_BOUNDS',
      `ASAR entry "${normalizedPath}" range [${start}, ${end}) exceeds archive length ${bytes.length}`,
      start,
    );
  }


  return bytes.slice(start, end);
}




export function hashTree(inputBytes) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const parsed = parseAsarHeaderCore(bytes);
  const asarSha256 = sha256Hex(bytes);
  const headerSha256 = sha256Hex(bytes.subarray(16, 16 + parsed.jsonByteLength));

  const files = [];
  for (const entry of parsed.entries) {
    if (entry.kind === 'directory') continue;
    let sha256 = null;
    if (entry.kind === 'file' && !entry.unpacked && entry.size >= 0) {
      const slice = bytes.subarray(entry.absoluteOffset, entry.absoluteOffset + entry.size);
      sha256 = sha256Hex(slice);
    }
    files.push({
      path: entry.path,
      kind: entry.kind,
      size: entry.size,
      offset: entry.offset,
      unpacked: entry.unpacked,
      executable: entry.executable,
      link: entry.link,
      sha256,
      integrity: entry.integrity,
    });
  }

  return {
    byteLength: bytes.length,
    asarSha256,
    headerSha256,
    dataOffset: parsed.dataOffset,
    counts: parsed.counts,
    files,
  };
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort(compareStrings);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function stableIntegrityKey(integrity) {
  if (!integrity) return '';
  return canonicalJson(integrity);
}

function entryMetadataEqual(a, b) {
  return (
    a.kind === b.kind &&
    a.unpacked === b.unpacked &&
    a.executable === b.executable &&
    a.link === b.link &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    stableIntegrityKey(a.integrity) === stableIntegrityKey(b.integrity)
  );
}





export function diffAsar(bufA, bufB) {
  const treeA = hashTree(bufA);
  const treeB = hashTree(bufB);

  const mapA = new Map();
  for (const f of treeA.files) mapA.set(f.path, f);
  const mapB = new Map();
  for (const f of treeB.files) mapB.set(f.path, f);

  const allPaths = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort(compareStrings);
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const p of allPaths) {
    const a = mapA.get(p);
    const b = mapB.get(p);
    if (!a && b) {
      added.push({
        path: p,
        kind: b.kind,
        size: b.size,
        unpacked: b.unpacked,
        executable: b.executable,
        link: b.link,
        sha256: b.sha256,
        integrityHash: b.integrity?.hash ?? null,
      });
    } else if (a && !b) {
      removed.push({
        path: p,
        kind: a.kind,
        size: a.size,
        unpacked: a.unpacked,
        executable: a.executable,
        link: a.link,
        sha256: a.sha256,
        integrityHash: a.integrity?.hash ?? null,
      });
    } else if (entryMetadataEqual(a, b)) {
      unchanged.push({
        path: p,
        kind: a.kind,
        size: a.size,
        unpacked: a.unpacked,
        sha256: a.sha256,
        integrityHash: a.integrity?.hash ?? null,
      });
    } else {
      changed.push({
        path: p,
        kindA: a.kind,
        kindB: b.kind,
        sizeA: a.size,
        sizeB: b.size,
        sizeDelta: typeof a.size === 'number' && typeof b.size === 'number' ? b.size - a.size : null,
        unpackedA: a.unpacked,
        unpackedB: b.unpacked,
        executableA: a.executable,
        executableB: b.executable,
        linkA: a.link,
        linkB: b.link,
        sha256A: a.sha256,
        sha256B: b.sha256,
        integrityHashA: a.integrity?.hash ?? null,
        integrityHashB: b.integrity?.hash ?? null,
      });
    }
  }

  return {
    summary: {
      totalA: treeA.files.length,
      totalB: treeB.files.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
      asarSha256A: treeA.asarSha256,
      asarSha256B: treeB.asarSha256,
      identical: added.length === 0 && removed.length === 0 && changed.length === 0,
    },
    added,
    removed,
    changed,
    unchanged,
  };
}

export function parseAsarHeader(inputBytes) {
  let bytes;
  try {
    bytes = ensureUint8Array(inputBytes, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = parseAsarHeaderCore(bytes);
    bindRawBytes(value, bytes, 'asar-archive');
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'ASAR_PARSE_FAILED', bytes.length);
  }
}

export function encodeAsar(decoded) {
  const facts = decoded && typeof decoded === 'object' && decoded.ok === true && decoded.value ? decoded.value : decoded;
  if (!facts || typeof facts !== 'object' || !Number.isInteger(facts.dataOffset)) {
    throw new AsarParseError('INVALID_INPUT', 'encodeAsar requires a decoded ASAR result');
  }
  const raw = getRawBytes(facts) ?? getRawBytes(decoded);
  if (!raw) {
    throw new AsarParseError('MISSING_RAW_SPAN', 'decoded ASAR value does not carry its raw source bytes');
  }
  if (facts.dataOffset < 0 || facts.dataOffset > raw.length || facts.byteLength !== raw.length) {
    throw new AsarParseError('INVALID_RAW_SPAN', 'decoded ASAR spans do not describe its raw source bytes');
  }
  return concatBytes([raw.slice(0, facts.dataOffset), raw.slice(facts.dataOffset)]);
}
