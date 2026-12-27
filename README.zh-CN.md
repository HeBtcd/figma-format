# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

离线 Node.js 二进制编解码库：`.fig` ZIP/Kiwi 容器、Kiwi schema/消息、Electron ASAR 归档与 WASM 流。

* [`./fig`](src/fig.mjs)：解析 `Buffer`、`Uint8Array`、`ArrayBuffer` 中的 `.fig` ZIP 与 Kiwi 容器
* [`./kiwi`](src/kiwi.mjs)：Kiwi schema 与消息编解码，未知字段抛出 `KiwiParseError`
* ASAR 归档解包对比、`acorn` JS chunk 索引，经 [`rewasm`](https://github.com/HeBtcd/rewasm) 定位 WASM 流

## 快速开始

Node.js 22.15+：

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
