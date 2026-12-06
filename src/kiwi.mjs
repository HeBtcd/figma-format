


import { ensureBytes, errorResult, normalizeParseError, successResult, unwrapResult } from 'rewasm/result';

export class KiwiParseError extends Error {
  constructor(code, message, offset = null, detail = null) {
    super(offset === null ? `[${code}] ${message}` : `[${code}] ${message} (at offset ${offset})`);
    this.name = 'KiwiParseError';
    this.code = code;
    this.offset = offset;
    this.detail = detail;
  }
}

export const KIWI_PRIMITIVE_TYPES = Object.freeze({
  [-1]: 'bool',
  [-2]: 'byte',
  [-3]: 'int',
  [-4]: 'uint',
  [-5]: 'float',
  [-6]: 'string',
  [-7]: 'int64',
  [-8]: 'uint64',
});

const PRIMITIVE_NAME_TO_ID = Object.freeze({
  bool: -1,
  byte: -2,
  int: -3,
  uint: -4,
  float: -5,
  string: -6,
  int64: -7,
  uint64: -8,
});

const KIND_BYTE_TO_NAME = Object.freeze({
  0: 'ENUM',
  1: 'STRUCT',
  2: 'MESSAGE',
});

const KIND_NAME_TO_BYTE = Object.freeze({
  ENUM: 0,
  STRUCT: 1,
  MESSAGE: 2,
});

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const UTF8_ENCODER = new TextEncoder();

const FLOAT_SCRATCH_BUF = new ArrayBuffer(4);
const FLOAT_SCRATCH_VIEW = new DataView(FLOAT_SCRATCH_BUF);

class KiwiReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
    this.end = bytes.length;
  }

  get remaining() {
    return this.end - this.pos;
  }

  readByte(context = 'byte') {
    if (this.pos >= this.end) {
      throw new KiwiParseError('UNEXPECTED_EOF', `Unexpected EOF while reading ${context}`, this.pos);
    }
    return this.bytes[this.pos++];
  }

  readBool(context = 'bool') {
    const off = this.pos;
    const b = this.readByte(context);
    if (b !== 0 && b !== 1) {
      throw new KiwiParseError('INVALID_BOOL', `Invalid bool byte 0x${b.toString(16)}`, off);
    }
    return b === 1;
  }

  readVarUint(context = 'varuint') {
    const startOff = this.pos;
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      if (this.pos >= this.end) {
        throw new KiwiParseError('TRUNCATED_VARINT', `Truncated ${context}`, startOff);
      }
      const b = this.bytes[this.pos++];
      if (i === 4 && (b & 0xf0) !== 0) {
        throw new KiwiParseError('OVERLONG_VARINT', `Overflowing ${context}`, startOff);
      }
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return value >>> 0;
      }
      shift += 7;
    }
    throw new KiwiParseError('OVERLONG_VARINT', `Overlong ${context} (>5 bytes)`, startOff);
  }

  readVarInt(context = 'varint') {
    const u = this.readVarUint(context);
    return ((u >>> 1) ^ -(u & 1)) | 0;
  }


  readVarUint64(context = 'varuint64') {
    const startOff = this.pos;
    let value = 0n;
    let shift = 0n;
    for (let i = 0; i < 8; i++) {
      if (this.pos >= this.end) {
        throw new KiwiParseError('TRUNCATED_VARINT', `Truncated ${context}`, startOff);
      }
      const b = this.bytes[this.pos++];
      value |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return value;
      }
      shift += 7n;
    }
    if (this.pos >= this.end) {
      throw new KiwiParseError('TRUNCATED_VARINT', `Truncated ${context} (9th byte)`, startOff);
    }
    const b8 = this.bytes[this.pos++];
    value |= BigInt(b8) << 56n;
    return value;
  }

  readVarInt64(context = 'varint64') {
    const u = this.readVarUint64(context);
    return (u >> 1n) ^ -(u & 1n);
  }


  readVarFloat(context = 'varfloat') {
    const startOff = this.pos;
    const first = this.readByte(context);
    if (first === 0) return 0;
    if (this.pos + 3 > this.end) {
      throw new KiwiParseError('UNEXPECTED_EOF', `Truncated ${context}`, startOff);
    }
    const b1 = this.bytes[this.pos++];
    const b2 = this.bytes[this.pos++];
    const b3 = this.bytes[this.pos++];
    const rotated = (first | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    const bits = ((rotated << 23) | (rotated >>> 9)) >>> 0;
    FLOAT_SCRATCH_VIEW.setUint32(0, bits, true);
    const val = FLOAT_SCRATCH_VIEW.getFloat32(0, true);
    if (!Number.isFinite(val)) {
      return {
        value: String(val),
        bits: bits.toString(16).padStart(8, '0'),
        encoding: 'kiwi-varfloat-ieee754-binary32',
      };
    }
    return val;
  }

  readString(context = 'string') {
    const startOff = this.pos;
    let end = this.pos;
    while (end < this.end && this.bytes[end] !== 0) {
      end++;
    }
    if (end >= this.end) {
      throw new KiwiParseError('UNTERMINATED_STRING', `Unterminated NUL-delimited ${context}`, startOff);
    }
    const slice = this.bytes.subarray(this.pos, end);
    this.pos = end + 1;
    try {
      return UTF8_DECODER.decode(slice);
    } catch {
      throw new KiwiParseError('INVALID_UTF8', `Invalid UTF-8 in ${context}`, startOff);
    }
  }

  readBytes(len, context = 'byte array') {
    if (len < 0 || this.pos + len > this.end) {
      throw new KiwiParseError(
        'UNEXPECTED_EOF',
        `Unexpected EOF reading ${context} (needed ${len} bytes, ${this.remaining} remaining)`,
        this.pos,
      );
    }
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }
}

class KiwiWriter {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  writeByte(b) {
    this.chunks.push(Uint8Array.of(b & 0xff));
    this.length += 1;
  }

  writeBytes(arr) {
    const u8 = arr instanceof Uint8Array ? arr : Uint8Array.from(arr);
    this.chunks.push(u8);
    this.length += u8.length;
  }

  writeBool(val) {
    this.writeByte(val ? 1 : 0);
  }

  writeVarUint(value) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new KiwiParseError('INVALID_VALUE', `Expected uint32, got ${JSON.stringify(value)}`);
    }
    const out = [];
    let v = value >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    this.writeBytes(out);
  }

  writeVarInt(value) {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
      throw new KiwiParseError('INVALID_VALUE', `Expected int32, got ${JSON.stringify(value)}`);
    }
    const zigzag = ((value << 1) ^ (value >> 31)) >>> 0;
    this.writeVarUint(zigzag);
  }

  writeVarUint64(rawVal) {
    let v;
    try {
      v = typeof rawVal === 'bigint' ? rawVal : BigInt(rawVal);
    } catch {
      throw new KiwiParseError('INVALID_VALUE', `Invalid uint64 value: ${JSON.stringify(rawVal)}`);
    }
    if (v < 0n || v > 0xffffffffffffffffn) {
      throw new KiwiParseError('INVALID_VALUE', `uint64 out of range: ${rawVal}`);
    }
    const out = [];
    for (let i = 0; i < 8; i++) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if (v === 0n) {
        out.push(b);
        this.writeBytes(out);
        return;
      }
      out.push(b | 0x80);
    }
    out.push(Number(v & 0xffn));
    this.writeBytes(out);
  }

  writeVarInt64(rawVal) {
    let v;
    try {
      v = typeof rawVal === 'bigint' ? rawVal : BigInt(rawVal);
    } catch {
      throw new KiwiParseError('INVALID_VALUE', `Invalid int64 value: ${JSON.stringify(rawVal)}`);
    }
    if (v < -0x8000000000000000n || v > 0x7fffffffffffffffn) {
      throw new KiwiParseError('INVALID_VALUE', `int64 out of range: ${rawVal}`);
    }
    const zigzag = BigInt.asUintN(64, (v << 1n) ^ (v >> 63n));
    this.writeVarUint64(zigzag);
  }

  writeVarFloat(value) {
    let bits = null;
    if (value && typeof value === 'object' && typeof value.bits === 'string' && /^[0-9a-fA-F]{8}$/.test(value.bits)) {
      bits = Number.parseInt(value.bits, 16) >>> 0;
    } else {
      const num = typeof value === 'string' ? Number(value) : value;
      if (typeof num !== 'number') {
        throw new KiwiParseError('INVALID_VALUE', `Expected float number, got ${JSON.stringify(value)}`);
      }
      FLOAT_SCRATCH_VIEW.setFloat32(0, num, true);
      bits = FLOAT_SCRATCH_VIEW.getUint32(0, true);
    }
    const rotated = ((bits >>> 23) | (bits << 9)) >>> 0;
    if ((rotated & 0xff) === 0) {
      this.writeByte(0);
    } else {
      this.writeBytes([
        rotated & 0xff,
        (rotated >>> 8) & 0xff,
        (rotated >>> 16) & 0xff,
        (rotated >>> 24) & 0xff,
      ]);
    }
  }

  writeString(str) {
    if (typeof str !== 'string') {
      throw new KiwiParseError('INVALID_VALUE', `Expected string, got ${typeof str}`);
    }
    if (str.includes('\0')) {
      throw new KiwiParseError('INVALID_VALUE', 'Kiwi NUL-terminated string cannot contain NUL byte');
    }
    const encoded = UTF8_ENCODER.encode(str);
    this.writeBytes(encoded);
    this.writeByte(0);
  }

  toUint8Array() {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }
}




function decodeKiwiSchemaCore(inputBytes) {
  const bytes = ensureBytes(inputBytes, KiwiParseError, 'bytes');
  const reader = new KiwiReader(bytes);
  const definitionCount = reader.readVarUint('definitionCount');
  const definitions = [];

  for (let i = 0; i < definitionCount; i++) {
    const name = reader.readString(`definition[${i}].name`);
    const kindOff = reader.pos;
    const kindByte = reader.readByte(`definition[${i}].kind`);
    const kind = KIND_BYTE_TO_NAME[kindByte];
    if (!kind) {
      throw new KiwiParseError('INVALID_DEF_KIND', `Unknown Kiwi definition kind ${kindByte}`, kindOff);
    }
    const fieldCount = reader.readVarUint(`definition[${i}].fieldCount`);
    const fields = [];
    for (let j = 0; j < fieldCount; j++) {
      const fieldName = reader.readString(`definition[${i}].fields[${j}].name`);
      const typeId = reader.readVarInt(`definition[${i}].fields[${j}].typeId`);
      const isArrayOff = reader.pos;
      const isArrayByte = reader.readByte(`definition[${i}].fields[${j}].isArray`);
      if (isArrayByte !== 0 && isArrayByte !== 1) {
        throw new KiwiParseError('INVALID_BOOL', `Invalid isArray byte ${isArrayByte}`, isArrayOff);
      }
      const value = reader.readVarUint(`definition[${i}].fields[${j}].value`);
      fields.push({
        name: fieldName,
        typeId,
        typeName: null,
        isArray: isArrayByte === 1,
        value,
      });
    }
    definitions.push({
      index: i,
      name,
      kind,
      fields,
    });
  }

  const consumedByteLength = reader.pos;


  for (const def of definitions) {
    if (def.kind === 'ENUM') continue;
    for (const field of def.fields) {
      if (field.typeId < 0) {
        const prim = KIWI_PRIMITIVE_TYPES[field.typeId];
        if (!prim) {
          throw new KiwiParseError(
            'INVALID_TYPE_ID',
            `Unknown primitive typeId ${field.typeId} in ${def.name}.${field.name}`,
          );
        }
        field.typeName = prim;
      } else if (field.typeId < definitions.length) {
        field.typeName = definitions[field.typeId].name;
      } else {
        throw new KiwiParseError(
          'INVALID_TYPE_ID',
          `Out-of-range typeId ${field.typeId} in ${def.name}.${field.name} (definitionCount=${definitions.length})`,
        );
      }
    }
  }

  return {
    definitionCount,
    definitions,
    consumedByteLength,
    unconsumedByteLength: bytes.length - consumedByteLength,
  };
}




export function encodeKiwiSchema(schemaInput) {
  const schema = unwrapResult(schemaInput);
  if (!schema || typeof schema !== 'object' || !Array.isArray(schema.definitions)) {
    throw new KiwiParseError('INVALID_SCHEMA', 'schema must be an object with a definitions array');
  }

  const nameToIndex = new Map();
  for (let i = 0; i < schema.definitions.length; i++) {
    const def = schema.definitions[i];
    if (!def || typeof def.name !== 'string' || def.name.length === 0) {
      throw new KiwiParseError('INVALID_SCHEMA', `Definition at index ${i} must have a non-empty name`);
    }
    nameToIndex.set(def.name, i);
  }

  const writer = new KiwiWriter();
  writer.writeVarUint(schema.definitions.length);

  for (let i = 0; i < schema.definitions.length; i++) {
    const def = schema.definitions[i];
    const kindByte = KIND_NAME_TO_BYTE[def.kind];
    if (kindByte === undefined) {
      throw new KiwiParseError('INVALID_SCHEMA', `Invalid kind "${def.kind}" on definition "${def.name}"`);
    }
    if (!Array.isArray(def.fields)) {
      throw new KiwiParseError('INVALID_SCHEMA', `Definition "${def.name}" missing fields array`);
    }
    writer.writeString(def.name);
    writer.writeByte(kindByte);
    writer.writeVarUint(def.fields.length);

    for (let j = 0; j < def.fields.length; j++) {
      const f = def.fields[j];
      writer.writeString(f.name);
      let typeId;
      if (def.kind === 'ENUM') {
        typeId = Number.isInteger(f.typeId) ? f.typeId : 0;
      } else if (typeof f.typeName === 'string' && f.typeName.length > 0) {
        if (PRIMITIVE_NAME_TO_ID[f.typeName] !== undefined) {
          typeId = PRIMITIVE_NAME_TO_ID[f.typeName];
        } else if (nameToIndex.has(f.typeName)) {
          typeId = nameToIndex.get(f.typeName);
        } else {
          throw new KiwiParseError('INVALID_SCHEMA', `Unknown typeName "${f.typeName}" on ${def.name}.${f.name}`);
        }
      } else if (Number.isInteger(f.typeId)) {
        typeId = f.typeId;
      } else {
        throw new KiwiParseError('INVALID_SCHEMA', `Field ${def.name}.${f.name} must specify typeId or typeName`);
      }
      writer.writeVarInt(typeId);
      writer.writeBool(f.isArray === true);
      writer.writeVarUint(Number.isInteger(f.value) ? f.value : (def.kind === 'MESSAGE' ? j + 1 : j));
    }
  }

  return writer.toUint8Array();
}

function normalizeSchemaObject(schemaOrBytes) {
  if (
    schemaOrBytes instanceof Uint8Array ||
    schemaOrBytes instanceof ArrayBuffer ||
    ArrayBuffer.isView(schemaOrBytes)
  ) {
    return decodeKiwiSchemaCore(schemaOrBytes);
  }
  if (schemaOrBytes && typeof schemaOrBytes === 'object' && schemaOrBytes.ok === true && schemaOrBytes.value) {
    return schemaOrBytes.value;
  }
  if (!schemaOrBytes || typeof schemaOrBytes !== 'object' || !Array.isArray(schemaOrBytes.definitions)) {
    throw new KiwiParseError('INVALID_SCHEMA', 'schema must be a decoded Kiwi schema object or Uint8Array');
  }
  return schemaOrBytes;
}

function resolveRootDefinition(schema, rootType) {
  const defs = schema.definitions;
  if (rootType !== null && rootType !== undefined) {
    if (typeof rootType !== 'string' || rootType.length === 0) {
      throw new KiwiParseError('INVALID_OPTION', 'rootType must be a non-empty string or null');
    }
    const found = defs.find((d) => d.name === rootType);
    if (!found) {
      throw new KiwiParseError('UNKNOWN_ROOT_TYPE', `Root type "${rootType}" not found in Kiwi schema`);
    }
    return found;
  }

  const messages = defs.filter((d) => d.kind === 'MESSAGE');
  if (messages.length === 1) {
    return messages[0];
  }


  const candidates = messages.map((d) => d.name);
  throw new KiwiParseError(
    'AMBIGUOUS_ROOT_TYPE',
    `Cannot determine unique root message type without explicit rootType (candidates: ${candidates.join(', ') || 'none'})`,
    null,
    { candidates },
  );
}

function buildSchemaIndex(schema) {
  const defs = schema.definitions;
  const byIndex = defs.map((def) => {
    const fieldById = new Map();
    const fieldByName = new Map();
    const enumByValue = new Map();
    const enumByName = new Map();
    for (const f of def.fields) {
      fieldByName.set(f.name, f);
      if (def.kind === 'MESSAGE') {
        fieldById.set(f.value, f);
      } else if (def.kind === 'ENUM') {
        enumByValue.set(f.value, f.name);
        enumByName.set(f.name, f.value);
      }
    }
    return { def, fieldById, fieldByName, enumByValue, enumByName };
  });
  return byIndex;
}





function decodeKiwiMessageCore(schemaOrBytes, messageBytes, options = {}) {
  const schema = normalizeSchemaObject(schemaOrBytes);
  const bytes = ensureBytes(messageBytes, KiwiParseError, 'bytes');
  const rootType = options.rootType === undefined ? null : options.rootType;
  const rootDef = resolveRootDefinition(schema, rootType);
  const indexed = buildSchemaIndex(schema);
  const reader = new KiwiReader(bytes);

  function decodeScalar(typeId, context) {
    if (typeId < 0) {
      switch (typeId) {
        case -1: return reader.readBool(context);
        case -2: return reader.readByte(context);
        case -3: return reader.readVarInt(context);
        case -4: return reader.readVarUint(context);
        case -5: return reader.readVarFloat(context);
        case -6: return reader.readString(context);
        case -7: return reader.readVarInt64(context).toString();
        case -8: return reader.readVarUint64(context).toString();
        default:
          throw new KiwiParseError('INVALID_TYPE_ID', `Unknown primitive typeId ${typeId} at ${context}`, reader.pos);
      }
    }
    const entry = indexed[typeId];
    if (!entry) {
      throw new KiwiParseError('INVALID_TYPE_ID', `Out-of-range typeId ${typeId} at ${context}`, reader.pos);
    }
    return decodeDefinition(entry);
  }

  function decodeFieldValue(field, context) {
    if (!field.isArray) {
      return decodeScalar(field.typeId, context);
    }
    const len = reader.readVarUint(`${context}.length`);
    if (field.typeId === -2) {

      const raw = reader.readBytes(len, context);
      return Array.from(raw);
    }
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
      arr[i] = decodeScalar(field.typeId, `${context}[${i}]`);
    }
    return arr;
  }

  function decodeDefinition(entry) {
    const { def, fieldById, enumByValue } = entry;
    if (def.kind === 'ENUM') {
      const rawVal = reader.readVarUint(`enum ${def.name}`);
      return enumByValue.has(rawVal) ? enumByValue.get(rawVal) : rawVal;
    }
    if (def.kind === 'STRUCT') {
      const obj = {};
      for (const field of def.fields) {
        obj[field.name] = decodeFieldValue(field, `${def.name}.${field.name}`);
      }
      return obj;
    }

    const obj = {};
    while (true) {
      const fieldIdOff = reader.pos;
      const fieldId = reader.readVarUint(`${def.name} fieldId`);
      if (fieldId === 0) break;
      const field = fieldById.get(fieldId);
      if (!field) {
        throw new KiwiParseError(
          'UNKNOWN_FIELD_ID',
          `Unknown field id ${fieldId} in MESSAGE "${def.name}"`,
          fieldIdOff,
        );
      }
      obj[field.name] = decodeFieldValue(field, `${def.name}.${field.name}`);
    }
    return obj;
  }

  const rootIndex = schema.definitions.indexOf(rootDef);
  const data = decodeDefinition(indexed[rootIndex]);
  const consumedByteLength = reader.pos;

  return {
    rootType: rootDef.name,
    byteLength: bytes.length,
    consumedByteLength,
    unconsumedByteLength: bytes.length - consumedByteLength,
    data,
  };
}




export function encodeKiwiMessage(schemaOrBytes, valueInput, options = {}) {
  const isWrappedResult =
    valueInput &&
    typeof valueInput === 'object' &&
    valueInput.ok === true &&
    valueInput.value &&
    typeof valueInput.value === 'object';
  const unwrappedValue = unwrapResult(valueInput);
  const isDecodedEnvelope =
    unwrappedValue &&
    typeof unwrappedValue === 'object' &&
    typeof unwrappedValue.rootType === 'string' &&
    Object.prototype.hasOwnProperty.call(unwrappedValue, 'data') &&
    (isWrappedResult ||
      (Number.isInteger(unwrappedValue.byteLength) &&
        Number.isInteger(unwrappedValue.consumedByteLength) &&
        Number.isInteger(unwrappedValue.unconsumedByteLength)));
  const value = isDecodedEnvelope ? unwrappedValue.data : unwrappedValue;
  const schema = normalizeSchemaObject(schemaOrBytes);
  const rootType = options.rootType === undefined ? (isDecodedEnvelope ? unwrappedValue.rootType : null) : options.rootType;
  const rootDef = resolveRootDefinition(schema, rootType);
  const indexed = buildSchemaIndex(schema);
  const writer = new KiwiWriter();

  function encodeScalar(typeId, val, context) {
    if (typeId < 0) {
      switch (typeId) {
        case -1:
          if (typeof val !== 'boolean') {
            throw new KiwiParseError('INVALID_VALUE', `Expected boolean at ${context}, got ${JSON.stringify(val)}`);
          }
          writer.writeBool(val);
          return;
        case -2:
          if (!Number.isInteger(val) || val < 0 || val > 255) {
            throw new KiwiParseError('INVALID_VALUE', `Expected byte (0..255) at ${context}`);
          }
          writer.writeByte(val);
          return;
        case -3: writer.writeVarInt(val); return;
        case -4: writer.writeVarUint(val); return;
        case -5: writer.writeVarFloat(val); return;
        case -6: writer.writeString(val); return;
        case -7: writer.writeVarInt64(val); return;
        case -8: writer.writeVarUint64(val); return;
        default:
          throw new KiwiParseError('INVALID_TYPE_ID', `Unknown primitive typeId ${typeId} at ${context}`);
      }
    }
    const entry = indexed[typeId];
    if (!entry) {
      throw new KiwiParseError('INVALID_TYPE_ID', `Out-of-range typeId ${typeId} at ${context}`);
    }
    encodeDefinition(entry, val);
  }

  function encodeFieldValue(field, val, context) {
    if (!field.isArray) {
      encodeScalar(field.typeId, val, context);
      return;
    }
    if (field.typeId === -2 && (val instanceof Uint8Array || ArrayBuffer.isView(val))) {
      const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      writer.writeVarUint(u8.length);
      writer.writeBytes(u8);
      return;
    }
    if (!Array.isArray(val)) {
      throw new KiwiParseError('INVALID_VALUE', `Expected array for ${context}`);
    }
    writer.writeVarUint(val.length);
    if (field.typeId === -2) {
      const u8 = new Uint8Array(val.length);
      for (let i = 0; i < val.length; i++) {
        if (!Number.isInteger(val[i]) || val[i] < 0 || val[i] > 255) {
          throw new KiwiParseError('INVALID_VALUE', `Expected byte (0..255) at ${context}[${i}]`);
        }
        u8[i] = val[i];
      }
      writer.writeBytes(u8);
      return;
    }
    for (let i = 0; i < val.length; i++) {
      encodeScalar(field.typeId, val[i], `${context}[${i}]`);
    }
  }

  function encodeDefinition(entry, val) {
    const { def, enumByName } = entry;
    if (def.kind === 'ENUM') {
      if (typeof val === 'string') {
        if (!enumByName.has(val)) {
          throw new KiwiParseError('INVALID_VALUE', `Unknown enum value "${val}" for ${def.name}`);
        }
        writer.writeVarUint(enumByName.get(val));
      } else if (Number.isInteger(val) && val >= 0) {
        writer.writeVarUint(val);
      } else {
        throw new KiwiParseError('INVALID_VALUE', `Invalid enum value ${JSON.stringify(val)} for ${def.name}`);
      }
      return;
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new KiwiParseError('INVALID_VALUE', `Expected object for ${def.kind} "${def.name}"`);
    }
    if (def.kind === 'STRUCT') {
      for (const field of def.fields) {
        if (!Object.prototype.hasOwnProperty.call(val, field.name)) {
          throw new KiwiParseError('MISSING_FIELD', `Missing required STRUCT field "${def.name}.${field.name}"`);
        }
        encodeFieldValue(field, val[field.name], `${def.name}.${field.name}`);
      }
      return;
    }

    const knownNames = new Set(def.fields.map((f) => f.name));
    const unknownFields = Object.keys(val).filter((k) => val[k] !== undefined && !knownNames.has(k));
    if (unknownFields.length > 0) {
      throw new KiwiParseError(
        'UNKNOWN_FIELD',
        `Unknown field(s) ${unknownFields.map((k) => JSON.stringify(k)).join(', ')} on MESSAGE "${def.name}"`,
        null,
        { definition: def.name, unknownFields, unknownFieldCount: unknownFields.length },
      );
    }

    for (const field of def.fields) {
      if (Object.prototype.hasOwnProperty.call(val, field.name) && val[field.name] !== undefined) {
        writer.writeVarUint(field.value);
        encodeFieldValue(field, val[field.name], `${def.name}.${field.name}`);
      }
    }
    writer.writeVarUint(0);
  }

  const rootIndex = schema.definitions.indexOf(rootDef);
  encodeDefinition(indexed[rootIndex], value);
  return writer.toUint8Array();
}

export function decodeKiwiSchema(inputBytes) {
  let bytes;
  try {
    bytes = ensureBytes(inputBytes, KiwiParseError, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'bytes' }, null, true);
  }
  try {
    const value = decodeKiwiSchemaCore(bytes);
    const offset = value.consumedByteLength;
    return successResult(value, bytes.length, { offset, length: bytes.length - offset });
  } catch (err) {
    return normalizeParseError(err, 'KIWI_SCHEMA_PARSE_FAILED', bytes.length);
  }
}

export function decodeKiwiMessage(schemaOrBytes, messageBytes, options = {}) {
  let bytes;
  try {
    bytes = ensureBytes(messageBytes, KiwiParseError, 'bytes');
  } catch {
    return errorResult('INVALID_INPUT', 'bytes must be a Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'messageBytes' }, null, true);
  }
  try {
    const value = decodeKiwiMessageCore(schemaOrBytes, bytes, options);
    const offset = value.consumedByteLength;
    return successResult(value, bytes.length, { offset, length: bytes.length - offset });
  } catch (err) {
    return normalizeParseError(err, 'KIWI_MESSAGE_PARSE_FAILED', bytes.length);
  }
}
