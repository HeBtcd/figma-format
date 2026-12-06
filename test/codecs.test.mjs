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
