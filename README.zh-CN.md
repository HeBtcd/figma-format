# figma-format

[English](README.md) / [简体中文](README.zh-CN.md)

在 Node.js 中读取 Figma 文件、解码其中的 Kiwi 数据，也可以修改消息后重新编码。`.fig` 接口负责解析容器和提取条目，写入功能仅覆盖 Kiwi 模式与消息。

## 验证消息能否重新编码

在仓库根目录使用 Node.js 22.15 或更高版本。安装时会获取 `acorn` 和 [rewasm](https://github.com/HeBtcd/rewasm)。[往返测试](test/kiwi-roundtrip.test.mjs) 修改解码后的记录，重新编码，再次解码验证新值。

```sh
npm ci --ignore-scripts
node --test test/kiwi-roundtrip.test.mjs
npm test
```

将下例保存到仓库根目录的 `message.mjs`，执行 `node message.mjs`。无需设计文件，预期输出为 `Updated`。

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

## 接口选择

- [`./fig`](src/fig.mjs) 接收 `Buffer`、`Uint8Array` 或 `ArrayBuffer`。`parseFig` 自动识别容器，已知格式可用 `parseFigZip` 或 `parseFigKiwi`。`extractFigZipEntry` 提取指定条目，`decodeFigKiwi` 解码内嵌的 Kiwi 数据。读取 `value` 前先检查 `ok`。
- [`./kiwi`](src/kiwi.mjs) 提供 `decodeKiwiSchema`、`encodeKiwiSchema`、`decodeKiwiMessage` 和 `encodeKiwiMessage`。模式中有多种消息时可显式指定根类型。对含未知字段的消息编码会抛出 `KiwiParseError`。

处理 Electron 产物时，[ASAR](src/asar.mjs) 可列出和读取条目、比较归档文件。[资源包工具](src/bundle.mjs) 构建内容清单并定位 WebAssembly 数据流。[JS 分块工具](src/jschunk.mjs) 提取模块并查找调用位置。[`./wasm`](src/wasm.mjs) 转出 `rewasm/wasm` 接口。详见[导出表](package.json)和[编解码测试](test/codecs.test.mjs)。
