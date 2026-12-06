# figma-format

Stateless Node.js ESM decoders and encoders for Figma binary and bundle artifacts (`.fig`, `.kiwi`, `.asar`, `.wasm`, and JS chunks).

## Requirements

- Node.js `>=22.11.0`

## Install & Test

```sh
npm ci --ignore-scripts
npm test
```

`npm test` runs `node --test` against the `test/` suite.

## Exports

- `.` (`./src/index.mjs`): re-exports all format modules.
- `./asar` (`./src/asar.mjs`): `AsarParseError`, `parseAsarHeader`, `listAsarEntries`, `readEntry`, `hashTree`, `diffAsar`.
- `./bundle` (`./src/bundle.mjs`): `BundleParseError`, `sha256Hex`, `buildContentManifest`, `carveWasmStreams`.
- `./fig` (`./src/fig.mjs`): `FigParseError`, `parseFig`, `parseFigKiwi`, `parseFigZip`, `decodeFigKiwi`, `extractFigZipEntry`.
- `./jschunk` (`./src/jschunk.mjs`): `JsChunkParseError`, `tokenizeJs`, `parseChunkPushes`, `extractModuleSlice`, `extractModuleById`, `findCallSites`.
- `./kiwi` (`./src/kiwi.mjs`): `KiwiParseError`, `KIWI_PRIMITIVE_TYPES`, `decodeKiwiSchema`, `decodeKiwiMessage`, `encodeKiwiSchema`, `encodeKiwiMessage`.
- `./wasm` (`./src/wasm.mjs`): re-exports `rewasm/wasm`.
