import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeKiwiMessage, decodeKiwiSchema, encodeKiwiMessage, encodeKiwiSchema } from '../src/kiwi.mjs';

function buildTestSchema() {
  return {
    definitions: [
      {
        name: 'Kind',
        kind: 'ENUM',
        fields: [
          { name: 'FRAME', value: 0 },
          { name: 'TEXT', value: 1 },
        ],
      },
      {
        name: 'Header',
        kind: 'STRUCT',
        fields: [
          { name: 'id', typeId: -4, typeName: 'uint', isArray: false, value: 1 },
          { name: 'kind', typeId: 0, typeName: 'Kind', isArray: false, value: 2 },
        ],
      },
      {
        name: 'Doc',
        kind: 'MESSAGE',
        fields: [
          { name: 'header', typeId: 1, typeName: 'Header', isArray: false, value: 1 },
          { name: 'label', typeId: -6, typeName: 'string', isArray: false, value: 2 },
          { name: 'tags', typeId: -6, typeName: 'string', isArray: true, value: 3 },
        ],
      },
    ],
  };
}

test('encodeKiwiMessage serializes mutations on decoded envelopes instead of replaying stale raw bytes', () => {
  const schemaBytes = encodeKiwiSchema(buildTestSchema());
  const decodedSchemaRes = decodeKiwiSchema(schemaBytes);
  assert.equal(decodedSchemaRes.ok, true);

  const originalBytes = encodeKiwiMessage(schemaBytes, {
    header: { id: 10, kind: 'FRAME' },
    label: 'before',
    tags: ['v1'],
  }, { rootType: 'Doc' });

  const decodedMsgRes = decodeKiwiMessage(decodedSchemaRes.value, originalBytes, { rootType: 'Doc' });
  assert.equal(decodedMsgRes.ok, true);
  assert.equal(decodedMsgRes.value.data.label, 'before');
  assert.equal(decodedMsgRes.value.raw, undefined);

  decodedMsgRes.value.data.header.id = 99;
  decodedMsgRes.value.data.header.kind = 'TEXT';
  decodedMsgRes.value.data.label = 'after-mutation';
  decodedMsgRes.value.data.tags = ['v2', 'fixed'];

  const reencodedBytes = encodeKiwiMessage(decodedSchemaRes.value, decodedMsgRes);
  const reparsed = decodeKiwiMessage(schemaBytes, reencodedBytes, { rootType: 'Doc' });
  assert.equal(reparsed.ok, true);
  assert.deepEqual(reparsed.value.data, {
    header: { id: 99, kind: 'TEXT' },
    label: 'after-mutation',
    tags: ['v2', 'fixed'],
  });
});

test('encodeKiwiSchema serializes schema mutations on decoded schema results', () => {
  const schemaBytes = encodeKiwiSchema(buildTestSchema());
  const decodedSchemaRes = decodeKiwiSchema(schemaBytes);
  assert.equal(decodedSchemaRes.ok, true);

  decodedSchemaRes.value.definitions[2].fields.push({
    name: 'revision',
    typeId: -4,
    typeName: 'uint',
    isArray: false,
    value: 4,
  });

  const reencodedSchema = encodeKiwiSchema(decodedSchemaRes);
  const reparsedSchema = decodeKiwiSchema(reencodedSchema);
  assert.equal(reparsedSchema.ok, true);
  const docDef = reparsedSchema.value.definitions.find((d) => d.name === 'Doc');
  assert.equal(docDef.fields.some((f) => f.name === 'revision' && f.value === 4), true);

  const labelField = docDef.fields.find((f) => f.name === 'label');
  labelField.typeName = 'int';
  const mutatedTypeBytes = encodeKiwiSchema(reparsedSchema);
  const reparsedMutated = decodeKiwiSchema(mutatedTypeBytes);
  assert.equal(reparsedMutated.ok, true);
  const mutatedLabel = reparsedMutated.value.definitions.find((d) => d.name === 'Doc').fields.find((f) => f.name === 'label');
  assert.equal(mutatedLabel.typeId, -3);
  assert.equal(mutatedLabel.typeName, 'int');
});

test('kiwi.mjs rejects bool string coercion, surfaces unknown MESSAGE fields, avoids envelope ambiguity, and roundtrips all primitives', () => {
  const schema = encodeKiwiSchema({
    definitions: [
      {
        name: 'AllTypes',
        kind: 'MESSAGE',
        fields: [
          { name: 'flag', typeId: -1, typeName: 'bool', isArray: false, value: 1 },
          { name: 'rawByte', typeId: -2, typeName: 'byte', isArray: false, value: 2 },
          { name: 'signedInt', typeId: -3, typeName: 'int', isArray: false, value: 3 },
          { name: 'unsignedInt', typeId: -4, typeName: 'uint', isArray: false, value: 4 },
          { name: 'flt', typeId: -5, typeName: 'float', isArray: false, value: 5 },
          { name: 'str', typeId: -6, typeName: 'string', isArray: false, value: 6 },
          { name: 'i64', typeId: -7, typeName: 'int64', isArray: false, value: 7 },
          { name: 'u64', typeId: -8, typeName: 'uint64', isArray: false, value: 8 },
          { name: 'blob', typeId: -2, typeName: 'byte', isArray: true, value: 9 },
          { name: 'rootType', typeId: -6, typeName: 'string', isArray: false, value: 10 },
          { name: 'data', typeId: -6, typeName: 'string', isArray: false, value: 11 },
        ],
      },
    ],
  });

  assert.throws(
    () => encodeKiwiMessage(schema, { flag: 'false' }, { rootType: 'AllTypes' }),
    (err) => err.code === 'INVALID_VALUE',
  );

  assert.throws(
    () => encodeKiwiMessage(schema, { flag: false, typoField: 123, extraOne: 'x' }, { rootType: 'AllTypes' }),
    (err) => err.code === 'UNKNOWN_FIELD' && err.detail.unknownFieldCount === 2 && err.detail.unknownFields.includes('typoField'),
  );

  const payload = {
    flag: false,
    rawByte: 255,
    signedInt: -42,
    unsignedInt: 4000000000,
    flt: 3.5,
    str: 'kiwi-ok',
    i64: '-9007199254740993',
    u64: '18446744073709551615',
    blob: [0, 1, 255],
    rootType: 'user-payload-field',
    data: 'must-not-unwrap',
  };
  const encoded = encodeKiwiMessage(schema, payload);
  const decoded = decodeKiwiMessage(schema, encoded);
  assert.equal(decoded.ok, true, decoded.error?.message);
  assert.deepEqual(decoded.value.data, payload);
});
