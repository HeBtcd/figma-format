# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

Offline Node.js binary codecs for `.fig` ZIP/Kiwi containers, Kiwi schemas and messages, Electron ASAR archives, and WASM streams.

* [`./fig`](src/fig.mjs): `.fig` ZIP and Kiwi container parser for `Buffer`, `Uint8Array`, and `ArrayBuffer`
* [`./kiwi`](src/kiwi.mjs): Kiwi schema/message encoder and decoder; throws `KiwiParseError` on unknown fields
* ASAR archive reader/differ, `acorn` JS chunk indexer, and WASM stream locator via [`rewasm`](https://github.com/HeBtcd/rewasm)

## Getting Started

Node.js 22.15+:

```sh
npm ci --ignore-scripts && npm test
```

```js
import { encodeKiwiSchema, encodeKiwiMessage, decodeKiwiMessage } from './src/kiwi.mjs'
const s = encodeKiwiSchema({ definitions: [{ name: 'Doc', kind: 'MESSAGE', fields: [{ name: 'v', typeId: -6, typeName: 'string', isArray: false, value: 1 }] }] })
const b = encodeKiwiMessage(s, { v: 'ok' }, { rootType: 'Doc' })
console.log(decodeKiwiMessage(s, b, { rootType: 'Doc' }).value.data.v)
```

[`package.json`](package.json) · [`test/codecs.test.mjs`](test/codecs.test.mjs) · [MIT](LICENSE)
