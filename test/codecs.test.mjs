import test from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { concatBytes } from 'rewasm/result';
import * as figMod from '../src/fig.mjs';
import * as asarMod from '../src/asar.mjs';
import * as bundleMod from '../src/bundle.mjs';
import * as jschunkMod from '../src/jschunk.mjs';

function u16le(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xffff, true);
  return b;
}

function u32le(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function buildZip(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const cds = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.bytes;
    const crc = zlib.crc32(data) >>> 0;
    const localHeader = concatBytes([
      u32le(0x04034b50),
      u16le(20),
      u16le(0),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(crc),
      u32le(data.length),
      u32le(data.length),
      u16le(nameBytes.length),
      u16le(0),
      nameBytes,
      data,
    ]);
    const cd = concatBytes([
      u32le(0x02014b50),
      u16le(20),
      u16le(20),
      u16le(0),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(crc),
      u32le(data.length),
      u32le(data.length),
      u16le(nameBytes.length),
      u16le(0),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(0),
      u32le(offset),
      nameBytes,
    ]);
    locals.push(localHeader);
    cds.push(cd);
    offset += localHeader.length;
  }

  const cdBuf = concatBytes(cds);
  const eocd = concatBytes([
    u32le(0x06054b50),
    u16le(0),
    u16le(0),
    u16le(entries.length),
    u16le(entries.length),
    u32le(cdBuf.length),
    u32le(offset),
    u16le(0),
  ]);
  return concatBytes([...locals, cdBuf, eocd]);
}

function makeFakeKiwi(magic = 'fig-kiwi') {
  const enc = new TextEncoder();
  const chunk0 = Uint8Array.of(0x01, 0x02, 0x03);
  return concatBytes([enc.encode(magic), u32le(1), u32le(chunk0.length), chunk0]);
}

function buildAsar(headerObj, dataBytes = new Uint8Array(0)) {
  const headerJson = new TextEncoder().encode(JSON.stringify(headerObj));
  const paddedJsonLen = (headerJson.length + 3) & ~3;
  const headerPickleLen = 4 + paddedJsonLen;
  const headerSize = 4 + headerPickleLen;
  const out = new Uint8Array(8 + headerSize + dataBytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 4, true);
  dv.setUint32(4, headerSize, true);
  dv.setUint32(8, headerPickleLen, true);
  dv.setUint32(12, headerJson.length, true);
  out.set(headerJson, 16);
  out.set(dataBytes, 8 + headerSize);
  return out;
}

test('parseFig decodes multi-kiwi ZIP via zlib.crc32 and fails closed on ZIP64', () => {
  assert.equal('encodeFig' in figMod, false);
  assert.equal('encodeFigZip' in figMod, false);
  assert.equal('encodeFigKiwi' in figMod, false);

  const zipBytes = buildZip([
    { name: 'canvas.fig', bytes: makeFakeKiwi('fig-kiwi') },
    { name: 'secondary.fig', bytes: makeFakeKiwi('fig-jam.') },
  ]);
  const res = figMod.parseFig(zipBytes);
  assert.equal(res.ok, true);
  assert.equal(res.value.entryCount, 2);
  assert.equal(res.value.kiwi.entryPath, 'canvas.fig');
  assert.equal(res.value.kiwis.length, 2);
  assert.equal(res.value.kiwis[1].entryPath, 'secondary.fig');

  const zip64Headerless = concatBytes([
    u32le(0x04034b50),
    new Uint8Array(26),
    u32le(0x06054b50),
    u16le(0),
    u16le(0),
    u16le(0xffff),
    u16le(0xffff),
    u32le(0),
    u32le(0),
    u16le(0),
  ]);
  const zip64Res = figMod.parseFig(zip64Headerless);
  assert.equal(zip64Res.ok, false);
  assert.equal(zip64Res.error.code, 'UNSUPPORTED_ZIP64');
});

function buildZipWithOptions(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const cds = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.payload ?? e.bytes;
    const rawBytes = e.bytes;
    const crc = e.crc !== undefined ? e.crc : (zlib.crc32(rawBytes) >>> 0);
    const method = e.method ?? 0;
    const flags = e.flags ?? 0;
    const cdExtra = e.cdExtra ?? new Uint8Array(0);
    const cdCompSize = e.cdCompressedSize ?? data.length;
    const cdUncompSize = e.cdUncompressedSize ?? rawBytes.length;
    const cdLocalOffset = e.cdLocalOffset ?? offset;

    const localHeader = concatBytes([
      u32le(0x04034b50),
      u16le(20),
      u16le(flags),
      u16le(method),
      u16le(0),
      u16le(0),
      u32le(crc),
      u32le(data.length),
      u32le(rawBytes.length),
      u16le(nameBytes.length),
      u16le(0),
      nameBytes,
      data,
    ]);
    const cd = concatBytes([
      u32le(0x02014b50),
      u16le(45),
      u16le(45),
      u16le(flags),
      u16le(method),
      u16le(0),
      u16le(0),
      u32le(crc),
      u32le(cdCompSize),
      u32le(cdUncompSize),
      u16le(nameBytes.length),
      u16le(cdExtra.length),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(0),
      u32le(cdLocalOffset),
      nameBytes,
      cdExtra,
    ]);
    locals.push(localHeader);
    cds.push(cd);
    offset += localHeader.length;
  }

  const cdBuf = concatBytes(cds);
  const eocd = concatBytes([
    u32le(0x06054b50),
    u16le(0),
    u16le(0),
    u16le(entries.length),
    u16le(entries.length),
    u32le(cdBuf.length),
    u32le(offset),
    u16le(0),
  ]);
  return concatBytes([...locals, cdBuf, eocd]);
}

function u64le(v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
  return b;
}

test('jschunk handles Acorn division/regex edge cases, spreads/computed/shorthand modules, and invalid inputs', () => {
  for (const snippet of [
    'const a = of / 2;',
    'const b = obj.return / 2;',
    'const c = obj.in / 2;',
    'const d = obj.delete / 2;',
    'const e = obj.new / 2;',
    'const f = ({ a: 1 } / 2);',
    'const g = (function(){} / 2);',
  ]) {
    const tokRes = jschunkMod.tokenizeJs(snippet);
    assert.equal(tokRes.ok, true, snippet);
    assert.equal(tokRes.value.some((t) => t.type === 'punct' && t.value === '/'), true, snippet);
    assert.equal(jschunkMod.parseChunkPushes(snippet).ok, true, snippet);
  }

  const symCode = [
    'self.webpackChunk.push([[7], {',
    '  100: (e) => { return 1; },',
    '  shorthandMod,',
    '  ["litKey"]: () => 2,',
    '  [dynKey]: () => 3,',
    '  ...extraModules',
    '}]);',
  ].join('\n');
  const pushed = jschunkMod.parseChunkPushes(symCode);
  assert.equal(pushed.ok, true, pushed.error?.message);
  assert.equal(pushed.value.pushCount, 1);
  assert.equal(pushed.value.totalModules, 4);
  assert.equal(pushed.value.pushes[0].moduleCount, 4);
  assert.equal(pushed.value.pushes[0].spreads.length, 1);

  const mod100 = jschunkMod.extractModuleById(symCode, 100, pushed);
  assert.equal(mod100.id, 100);
  assert.equal(jschunkMod.extractModuleSlice(symCode, mod100), '(e) => { return 1; }');
  assert.equal(jschunkMod.extractModuleById(symCode, 'litKey', pushed).id, 'litKey');
  assert.equal(jschunkMod.extractModuleById(symCode, 'shorthandMod', pushed).id, 'shorthandMod');

  assert.throws(
    () => jschunkMod.extractModuleById('const broken = ;', 100),
    (err) => err instanceof jschunkMod.JsChunkParseError && err.code === 'JS_PARSE_FAILED',
  );
  assert.throws(
    () => jschunkMod.extractModuleById('const x = 1;', 100, { ok: false, error: { code: 'BAD', message: 'bad' } }),
    (err) => err instanceof jschunkMod.JsChunkParseError && err.code === 'BAD',
  );

  const callSrc = [
    'function register(x) { return x; }',
    'class Foo { register() {} }',
    'ns?.register("a", 1);',
    'register("b");',
  ].join('\n');
  const sitesAll = jschunkMod.findCallSites(callSrc, 'register');
  assert.equal(sitesAll.totalCount, 2);
  assert.deepEqual(sitesAll.sites.map((s) => s.callee), ['ns.register', 'register']);
  const sitesExact = jschunkMod.findCallSites(callSrc, 'register', { exact: true });
  assert.equal(sitesExact.totalCount, 1);
  assert.deepEqual(sitesExact.sites[0].args, ['"b"']);
});

test('fig.mjs decodes mixed deflate-raw + zstd .fig streams, rejects truncated chunks, and handles ZIP64/raw-carried/encrypted', async () => {
  const { encodeKiwiSchema, encodeKiwiMessage } = await import('../src/kiwi.mjs');
  const schemaObj = {
    definitions: [
      {
        name: 'Root',
        kind: 'MESSAGE',
        fields: [{ name: 'title', typeId: -6, typeName: 'string', isArray: false, value: 1 }],
      },
    ],
  };
  const schemaBytes = encodeKiwiSchema(schemaObj);
  const msgBytes = encodeKiwiMessage(schemaBytes, { title: 'mixed-zstd' }, { rootType: 'Root' });

  const chunk0 = new Uint8Array(zlib.deflateRawSync(schemaBytes));
  const chunk1 = new Uint8Array(zlib.zstdCompressSync(msgBytes));
  const chunk2 = Uint8Array.of(0xde, 0xad, 0xbe, 0xef);
  const figStream = concatBytes([
    new TextEncoder().encode('fig-kiwi'),
    u32le(104),
    u32le(chunk0.length), chunk0,
    u32le(chunk1.length), chunk1,
    u32le(chunk2.length), chunk2,
  ]);

  const figZip = buildZipWithOptions([
    { name: 'canvas.fig', bytes: figStream, payload: zlib.deflateRawSync(figStream), method: 8 },
  ]);
  const decoded = figMod.decodeFigKiwi(figZip, { rootType: 'Root' });
  assert.equal(decoded.ok, true, decoded.error?.message);
  assert.deepEqual(decoded.value.data, { title: 'mixed-zstd' });
  assert.equal(decoded.value.chunks[0].decoding.encoding, 'deflate-raw');
  assert.equal(decoded.value.chunks[0].decoding.status, 'detected');
  assert.equal(decoded.value.chunks[1].decoding.encoding, 'zstd');
  assert.equal(decoded.value.chunks[1].decoding.status, 'detected');
  assert.equal(decoded.value.chunks[2].decoding.encoding, null);
  assert.equal(decoded.value.chunks[2].decoding.status, 'raw-carried');

  const truncatedHeader = concatBytes([figStream, Uint8Array.of(0x01, 0x02)]);
  const truncRes1 = figMod.parseFigKiwi(truncatedHeader);
  assert.equal(truncRes1.ok, false);
  assert.equal(truncRes1.error.code, 'TRUNCATED_CHUNK');

  const truncatedPayload = concatBytes([figStream, u32le(100), Uint8Array.of(0x01, 0x02)]);
  const truncRes2 = figMod.parseFigKiwi(truncatedPayload);
  assert.equal(truncRes2.ok, false);
  assert.equal(truncRes2.error.code, 'TRUNCATED_CHUNK');

  const z64Payload = new TextEncoder().encode('zip64-entry-data');
  const z64Extra = concatBytes([u16le(0x0001), u16le(24), u64le(z64Payload.length), u64le(z64Payload.length), u64le(0)]);
  const z64Zip = buildZipWithOptions([
    {
      name: 'big.txt',
      bytes: z64Payload,
      cdExtra: z64Extra,
      cdCompressedSize: 0xffffffff,
      cdUncompressedSize: 0xffffffff,
      cdLocalOffset: 0xffffffff,
    },
  ]);
  assert.deepEqual(figMod.extractFigZipEntry(z64Zip, 'big.txt'), z64Payload);

  const badZ64Zip = buildZipWithOptions([
    {
      name: 'bad.txt',
      bytes: z64Payload,
      cdCompressedSize: 0xffffffff,
      cdUncompressedSize: 0xffffffff,
      cdLocalOffset: 0xffffffff,
    },
  ]);
  const badZ64Res = figMod.parseFigZip(badZ64Zip);
  assert.equal(badZ64Res.ok, false);
  assert.equal(badZ64Res.error.code, 'INVALID_ZIP64_EXTRA');

  const encData = Uint8Array.of(0x11, 0x22, 0x33, 0x44);
  const mixedFlagsZip = buildZipWithOptions([
    { name: 'secret.bin', bytes: encData, flags: 1, method: 0 },
    { name: 'bzip.bin', bytes: encData, flags: 0, method: 12 },
  ]);
  const parsedFlags = figMod.parseFigZip(mixedFlagsZip, { includeEntryBytes: true });
  assert.equal(parsedFlags.ok, true);
  assert.equal(parsedFlags.value.entries[0].decompression.status, 'raw-carried');
  assert.deepEqual(parsedFlags.value.entries[0].bytes, encData);
  assert.equal(parsedFlags.value.entries[1].decompression.status, 'raw-carried');
  assert.deepEqual(parsedFlags.value.entries[1].bytes, encData);
  assert.throws(
    () => figMod.extractFigZipEntry(mixedFlagsZip, 'secret.bin'),
    (err) => err instanceof figMod.FigParseError && err.code === 'ENCRYPTED_ENTRY',
  );
});

test('bundle.mjs carves EH wasm streams and builds deterministic content manifests', () => {
  const ehWasm = Uint8Array.of(
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
    0x0d, 0x03, 0x01, 0x00, 0x00,
    0x07, 0x05, 0x01, 0x01, 0x74, 0x04, 0x00,
  );
  const blob = concatBytes([Uint8Array.of(0xff, 0xaa, 0xbb), ehWasm, Uint8Array.of(0x99, 0x88)]);
  const carved = bundleMod.carveWasmStreams(blob, { includeBytes: true });
  assert.equal(carved.ok, true, carved.error?.message);
  assert.equal(carved.value.count, 1);
  assert.equal(carved.value.modules[0].offset, 3);
  assert.equal(carved.value.modules[0].byteLength, ehWasm.length);
  assert.deepEqual(carved.value.modules[0].bytes, ehWasm);

  const m = bundleMod.buildContentManifest([
    { path: 'b\\sub.bin', bytes: Uint8Array.of(2, 3) },
    { path: 'a.bin', bytes: Uint8Array.of(1) },
  ]);
  assert.equal(m.count, 2);
  assert.equal(m.totalBytes, 3);
  assert.deepEqual(m.entries.map((e) => e.path), ['a.bin', 'b/sub.bin']);
  assert.equal(m.manifestSha256.length, 64);
  assert.equal(bundleMod.sha256Hex('abc').length, 64);
});

test('asar.mjs reads entries, hashes trees, and enforces error paths', () => {
  const payload = new TextEncoder().encode('asar-body');
  const asar = buildAsar({
    files: {
      'dir': { files: { 'item.txt': { size: payload.length, offset: '0' } } },
      'unpacked.bin': { size: 4, unpacked: true },
      'sym': { link: 'dir/item.txt' },
    },
  }, payload);
  const parsed = asarMod.parseAsarHeader(asar);
  assert.equal(parsed.ok, true);
  assert.equal(asarMod.listAsarEntries(parsed).length, 4);
  assert.deepEqual(asarMod.readEntry(asar, parsed, 'dir/item.txt'), payload);
  assert.equal(asarMod.hashTree(asar).files.find((f) => f.path === 'dir/item.txt').size, payload.length);
  assert.throws(() => asarMod.readEntry(asar, parsed, 'dir'), (e) => e.code === 'ENTRY_IS_DIRECTORY');
  assert.throws(() => asarMod.readEntry(asar, parsed, 'sym'), (e) => e.code === 'ENTRY_IS_LINK');
  assert.throws(() => asarMod.readEntry(asar, parsed, 'unpacked.bin'), (e) => e.code === 'ENTRY_IS_UNPACKED');
});

test('diffAsar detects added empty directories and encodeAsar is removed', () => {
  assert.equal('encodeAsar' in asarMod, false);
  const payload = new TextEncoder().encode('hello');
  const asarA = buildAsar({ files: { 'a.txt': { size: payload.length, offset: '0' } } }, payload);
  const asarB = buildAsar(
    {
      files: {
        'a.txt': { size: payload.length, offset: '0' },
        emptyDir: { files: {} },
      },
    },
    payload,
  );
  const diff = asarMod.diffAsar(asarA, asarB);
  assert.equal(diff.summary.identical, false);
  assert.deepEqual(diff.added.map((e) => [e.path, e.kind]), [['emptyDir', 'directory']]);
});

test('jschunk and bundle reject fake encode stubs and parse string/binary inputs', () => {
  assert.equal('encodeJsChunkSource' in jschunkMod, false);
  assert.equal('encodeCarvedBundle' in bundleMod, false);

  const code = 'self.webpackChunk.push([[42],{100:(e)=>{console.log("ok")}}]);';
  const pushed = jschunkMod.parseChunkPushes(code);
  assert.equal(pushed.ok, true);
  assert.equal(pushed.value.pushCount, 1);
  assert.equal(pushed.value.pushes[0].chunkIds[0], 42);
  assert.equal(jschunkMod.tokenizeJs(code).ok, true);
});
