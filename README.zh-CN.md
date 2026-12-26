# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

Node.js 离线二进制编解码库，可读取 `.fig` 容器、编解码 Kiwi 消息以及解包 Electron 产物。

* 用 [`./fig`](src/fig.mjs) 解析 `Buffer`、`Uint8Array` 或 `ArrayBuffer` 中的 `.fig` ZIP 与 Kiwi 容器
* 用 [`./kiwi`](src/kiwi.mjs) 编解码 Kiwi 模式与消息，遇未知字段抛 `KiwiParseError`
* 解包对比 ASAR 归档，用 `acorn` 拆 JS 块并借 [`rewasm`](https://github.com/HeBtcd/rewasm) 定位 WASM 流

## 快速开始

需要 Node.js 22.15+。

```sh
npm ci --ignore-scripts && npm test
```

```js
import { encodeKiwiSchema, encodeKiwiMessage, decodeKiwiMessage } from './src/kiwi.mjs'
const s = encodeKiwiSchema({ definitions: [{ name: 'Doc', kind: 'MESSAGE', fields: [{ name: 'v', typeId: -6, typeName: 'string', isArray: false, value: 1 }] }] })
const b = encodeKiwiMessage(s, { v: 'ok' }, { rootType: 'Doc' })
console.log(decodeKiwiMessage(s, b, { rootType: 'Doc' }).value.data.v)
```

导出见 [`package.json`](package.json)，测试见 [`codecs`](test/codecs.test.mjs)。[MIT](LICENSE)。
