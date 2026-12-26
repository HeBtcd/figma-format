# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

Inspect a Figma file in Node.js, decode its Kiwi records, or change a message and encode it again. The `.fig` API reads containers and extracts entries. The writers operate on Kiwi schemas and messages only.

## Try a round trip

Run from a checkout with Node.js 22.15 or later. Installation fetches `acorn` and [rewasm](https://github.com/HeBtcd/rewasm). The [round-trip test](test/kiwi-roundtrip.test.mjs) changes a decoded record, encodes it and checks that the new values survive a second decode.

```sh
npm ci --ignore-scripts
node --test test/kiwi-roundtrip.test.mjs
npm test
```

Save this example as `message.mjs` in the checkout and run `node message.mjs`. It prints `Updated` without reading a design file.

```js
import { encodeKiwiSchema, encodeKiwiMessage, decodeKiwiMessage } from './src/kiwi.mjs'

const schema = encodeKiwiSchema({
  definitions: [{
    name: 'Doc',
    kind: 'MESSAGE',
    fields: [{ name: 'label', typeId: -6, typeName: 'string', isArray: false, value: 1 }]
  }]
})
const options = { rootType: 'Doc' }
const bytes = encodeKiwiMessage(schema, { label: 'Updated' }, options)
const result = decodeKiwiMessage(schema, bytes, options)
if (!result.ok) throw new Error(JSON.stringify(result.error))
console.log(result.value.data.label)
```

## Pick an entry point

- [`./fig`](src/fig.mjs) accepts a `Buffer`, `Uint8Array` or `ArrayBuffer`. Use `parseFig` to detect the container, `parseFigZip` or `parseFigKiwi` for a known format, `extractFigZipEntry` for a named entry and `decodeFigKiwi` to decode embedded Kiwi data. Check `ok` before accessing `value`.
- [`./kiwi`](src/kiwi.mjs) exposes `decodeKiwiSchema`, `encodeKiwiSchema`, `decodeKiwiMessage` and `encodeKiwiMessage`. Pass the root type when the schema contains multiple messages. Encoding a message with unknown fields throws a `KiwiParseError`.

For Electron artifacts, [ASAR](src/asar.mjs) lists and reads entries and compares archives. [Bundle tools](src/bundle.mjs) build content manifests and locate WebAssembly streams. [JS chunk tools](src/jschunk.mjs) extract modules and locate calls. [`./wasm`](src/wasm.mjs) re-exports `rewasm/wasm`. See the [export map](package.json) and [codec tests](test/codecs.test.mjs).
