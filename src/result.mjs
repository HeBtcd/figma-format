import { createHash } from 'node:crypto';

export const RAW_BYTES = Symbol('figmaHeadless.rawBytes');
export const RAW_KIND = Symbol('figmaHeadless.rawKind');

const INLINE_RAW_LIMIT = 1024 * 1024;

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function toBytes(input) {
  if (input instanceof Uint8Array) return { ok: true, bytes: input };
  if (input instanceof ArrayBuffer) return { ok: true, bytes: new Uint8Array(input) };
  if (ArrayBuffer.isView(input)) return { ok: true, bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength) };
  return { ok: false };
}

export function bytesToHex(bytes, start = 0, end = bytes.length) {
  let out = '';
  for (let i = start; i < end; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function bytesFromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bindRawBytes(target, bytes, kind) {
  const copy = bytes.slice();
  const raw = {
    kind,
    offset: 0,
    byteLength: copy.length,
    sha256: sha256Bytes(copy),
    carrier: copy.length <= INLINE_RAW_LIMIT ? 'inline-base64' : 'memory-span',
  };
  if (copy.length <= INLINE_RAW_LIMIT) raw.base64 = Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength).toString('base64');
  Object.defineProperty(target, RAW_BYTES, { value: copy, configurable: false, enumerable: false, writable: false });
  Object.defineProperty(target, RAW_KIND, { value: kind, configurable: false, enumerable: false, writable: false });
  target.raw = raw;
  return target;
}

export function getRawBytes(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null;
  if (value[RAW_BYTES] instanceof Uint8Array) return value[RAW_BYTES].slice();
  const raw = value.raw;
  if (raw && typeof raw.base64 === 'string') return new Uint8Array(Buffer.from(raw.base64, 'base64'));
  if (value.value) return getRawBytes(value.value);
  return null;
}

export function rawKind(value) {
  if (!value || typeof value !== 'object') return null;
  return value[RAW_KIND] ?? value.raw?.kind ?? (value.value ? rawKind(value.value) : null);
}

export function successResult(value, byteLength, unconsumed = null) {
  const end = unconsumed && Number.isInteger(unconsumed.offset) && Number.isInteger(unconsumed.length)
    ? unconsumed
    : { offset: byteLength, length: 0 };
  const result = { ok: true, value, unconsumed: end };
  if (value && typeof value === 'object' && value[RAW_BYTES] instanceof Uint8Array) {
    Object.defineProperty(result, RAW_BYTES, { value: value[RAW_BYTES], enumerable: false });
    Object.defineProperty(result, RAW_KIND, { value: value[RAW_KIND], enumerable: false });
  }
  return result;
}

export function errorResult(code, message, offset = null, facts = {}, byteLength = null, inputError = false) {
  return {
    ok: false,
    error: {
      kind: inputError ? 'invalid_input' : 'parse_error',
      code,
      message,
      offset,
      facts,
    },
    consumed: 0,
    unconsumed: {
      offset: 0,
      length: Number.isInteger(byteLength) ? byteLength : null,
    },
  };
}

export function normalizeParseError(err, fallbackCode, byteLength = null) {
  if (err && typeof err === 'object' && typeof err.code === 'string') {
    return errorResult(err.code, err.message, Number.isInteger(err.offset) ? err.offset : null, err.detail && typeof err.detail === 'object' ? err.detail : {}, byteLength);
  }
  return errorResult(fallbackCode, err instanceof Error ? err.message : String(err), null, {}, byteLength);
}

export function unwrapResult(value) {
  if (value && typeof value === 'object' && value.ok === true && value.value && typeof value.value === 'object') return value.value;
  return value;
}

export function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
