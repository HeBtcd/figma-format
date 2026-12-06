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
});
