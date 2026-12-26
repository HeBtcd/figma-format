# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

Offline Node.js codecs for `.fig` files, Kiwi messages, and Electron bundles.

* Parses `.fig` ZIP and Kiwi containers from `Buffer`, `Uint8Array`, or `ArrayBuffer` via [`./fig`](src/fig.mjs)
* Encodes and decodes Kiwi schemas and records in [`./kiwi`](src/kiwi.mjs), throwing `KiwiParseError` on unknown fields
* Reads ASAR archives, indexes JS chunks (`acorn`), and locates WASM via [`rewasm`](https://github.com/HeBtcd/rewasm)

## Getting Started

Requires Node.js 22.15+.

```sh
npm ci --ignore-scripts && npm test
```

```js
import { encodeKiwiSchema, encodeKiwiMessage, decodeKiwiMessage } from './src/kiwi.mjs'
const s = encodeKiwiSchema({ definitions: [{ name: 'Doc', kind: 'MESSAGE', fields: [{ name: 'v', typeId: -6, typeName: 'string', isArray: false, value: 1 }] }] })
const b = encodeKiwiMessage(s, { v: 'ok' }, { rootType: 'Doc' })
console.log(decodeKiwiMessage(s, b, { rootType: 'Doc' }).value.data.v)
```

Exports: [`package.json`](package.json). Tests: [`codecs`](test/codecs.test.mjs). [MIT](LICENSE).
