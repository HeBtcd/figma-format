


import { createHash } from 'node:crypto';
import { CANONICAL_SECTION_ORDER, parseWasm, SECTION_NAMES, WASM_MAGIC } from './wasm.mjs';
import { bindRawBytes, errorResult, getRawBytes, normalizeParseError, successResult } from './result.mjs';

export class BundleParseError extends Error {
  constructor(code, message, detail = null) {
    super(`[${code}] ${message}`);
    this.name = 'BundleParseError';
    this.code = code;
    this.detail = detail;
  }
}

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
  throw new BundleParseError('INVALID_INPUT', `${label} must be a Uint8Array, Buffer, or ArrayBuffer`);
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}




export function sha256Hex(input) {
  if (typeof input === 'string') {
    return createHash('sha256').update(input, 'utf8').digest('hex');
  }
  const bytes = ensureUint8Array(input, 'input');
  return createHash('sha256').update(bytes).digest('hex');
}

function tryReadVarUint32(bytes, offset, end) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 5; i++) {
    if (pos >= end) return null;
    const byte = bytes[pos++];
    if (i === 4 && (byte & 0xf0) !== 0) return null;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
  }
  return null;
}





function measureWasmCandidate(bytes, startOffset) {
  const len = bytes.length;
  if (startOffset + 8 > len) return null;
  if (
    bytes[startOffset] !== WASM_MAGIC[0] ||
    bytes[startOffset + 1] !== WASM_MAGIC[1] ||
    bytes[startOffset + 2] !== WASM_MAGIC[2] ||
    bytes[startOffset + 3] !== WASM_MAGIC[3] ||
    bytes[startOffset + 4] !== 0x01 ||
    bytes[startOffset + 5] !== 0x00 ||
    bytes[startOffset + 6] !== 0x00 ||
    bytes[startOffset + 7] !== 0x00
  ) {
    return null;
  }

  let pos = startOffset + 8;
  let lastRank = 0;
  let sectionCount = 0;
  const sectionEndOffsets = [];

  while (pos < len) {
    const id = bytes[pos];
    if (!SECTION_NAMES[id]) break;
    if (id !== 0) {
      const rank = CANONICAL_SECTION_ORDER[id];
      if (rank <= lastRank) break;
      lastRank = rank;
    }
    const sz = tryReadVarUint32(bytes, pos + 1, len);
    if (!sz) break;
    const payloadEnd = sz.nextOffset + sz.value;
    if (payloadEnd > len) break;



    if (id === 0) {
      const nameLen = tryReadVarUint32(bytes, sz.nextOffset, payloadEnd);
      if (!nameLen || nameLen.nextOffset + nameLen.value > payloadEnd) break;
    }

    pos = payloadEnd;
    sectionCount++;
    sectionEndOffsets.push(pos);
  }

  return { endOffset: pos, sectionCount, sectionEndOffsets };
}






function carveWasmStreamsCore(inputBytes, options = {}) {
  const bytes = ensureUint8Array(inputBytes, 'bytes');
  const minSections = Number.isInteger(options.minSections) && options.minSections >= 0 ? options.minSections : 1;
  const validateFull = options.validateFull !== false;
  const includeBytes = options.includeBytes === true;
  const allowOverlapping = options.allowOverlapping === true;

  const modules = [];
  const limit = bytes.length - 8;

  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] !== 0x00 ||
      bytes[i + 1] !== 0x61 ||
      bytes[i + 2] !== 0x73 ||
      bytes[i + 3] !== 0x6d ||
      bytes[i + 4] !== 0x01 ||
      bytes[i + 5] !== 0x00 ||
      bytes[i + 6] !== 0x00 ||
      bytes[i + 7] !== 0x00
    ) {
      continue;
    }

    const measured = measureWasmCandidate(bytes, i);
    if (!measured || measured.sectionCount < minSections) {
      continue;
    }



    let parsed = null;
    let endOffset = measured.endOffset;
    if (validateFull) {
      const candidateEnds = measured.sectionCount === 0
        ? [i + 8]
        : measured.sectionEndOffsets;
      for (let k = candidateEnds.length - 1; k >= Math.max(0, minSections - 1); k--) {
        const tryEnd = candidateEnds[k];
        try {
          const candidate = parseWasm(bytes.subarray(i, tryEnd), { includeDetails: false });
          if (candidate.ok) {
            parsed = candidate.value;
            endOffset = tryEnd;
            break;
          }
        } catch {

        }
      }
      if (!parsed) {
        continue;
      }
    } else {
      parsed = {
        version: 1,
        sections: [],
        counts: null,
      };
    }

    const slice = bytes.subarray(i, endOffset);
    const mod = {
      index: modules.length,
      offset: i,
      byteLength: endOffset - i,
      endOffset,
      sha256: sha256Hex(slice),
      version: parsed.version,
      sectionCount: validateFull ? parsed.sections.length : measured.sectionCount,
      sections: parsed.sections,
      counts: parsed.counts,
    };
    if (includeBytes) {
      mod.bytes = bytes.slice(i, endOffset);
    }
    modules.push(mod);

    if (!allowOverlapping && endOffset > i) {
      i = endOffset - 1;
    }
  }

  return {
    inputByteLength: bytes.length,
    inputSha256: sha256Hex(bytes),
    count: modules.length,
    modules,
  };
}





export function buildContentManifest(entries) {
  if (!Array.isArray(entries)) {
    throw new BundleParseError('INVALID_INPUT', 'entries must be an array of { path, bytes } objects');
  }

  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || item.path.length === 0) {
      throw new BundleParseError('INVALID_ENTRY', `Manifest entry at index ${i} must have a non-empty string path`);
    }
    const normPath = item.path.replace(/\\/g, '/');
    if (seen.has(normPath)) {
      throw new BundleParseError('DUPLICATE_PATH', `Duplicate manifest path: "${normPath}"`);
    }
    seen.add(normPath);
    const bytes = ensureUint8Array(item.bytes, `entries[${i}].bytes`);
    normalized.push({
      path: normPath,
      byteLength: bytes.length,
      sha256: sha256Hex(bytes),
    });
  }

  normalized.sort((a, b) => compareStrings(a.path, b.path));

  let totalBytes = 0;
  const canonicalLines = [];
  for (const e of normalized) {
    totalBytes += e.byteLength;
    canonicalLines.push(`${e.sha256}  ${e.byteLength}  ${e.path}\n`);
  }

  return {
    algorithm: 'sha256',
    count: normalized.length,
    totalBytes,
    manifestSha256: sha256Hex(canonicalLines.join('')),
    entries: normalized,
  };
}

export function carveWasmStreams(inputBytes, options = {}) {
  let bytes;
  try {
    bytes = ensureUint8Array(inputBytes, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = carveWasmStreamsCore(bytes, options);
    bindRawBytes(value, bytes, 'bundle-scan');
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'BUNDLE_SCAN_FAILED', bytes.length);
  }
}

export function encodeCarvedBundle(carved) {
  const facts = carved && typeof carved === 'object' && carved.ok === true && carved.value ? carved.value : carved;
  const raw = getRawBytes(facts) ?? getRawBytes(carved);
  if (!raw) {
    throw new BundleParseError('MISSING_RAW_SPAN', 'carved bundle result does not carry its raw input bytes');
  }
  return raw.slice();
}
