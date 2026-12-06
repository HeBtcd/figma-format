import * as acorn from 'acorn';
import { errorResult, normalizeParseError, successResult, toBytes } from 'rewasm/result';

export class JsChunkParseError extends Error {
  constructor(code, message, offset = null, detail = null) {
    super(offset === null ? `[${code}] ${message}` : `[${code}] ${message} (at offset ${offset})`);
    this.name = 'JsChunkParseError';
    this.code = code;
    this.offset = offset;
    this.detail = detail;
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function ensureSourceText(input, label = 'text') {
  if (typeof input === 'string') {
    return input;
  }
  const converted = toBytes(input);
  if (converted.ok) {
    try {
      return UTF8_DECODER.decode(converted.bytes);
    } catch {
      throw new JsChunkParseError('INVALID_UTF8', `${label} is not valid UTF-8`);
    }
  }
  throw new JsChunkParseError('INVALID_INPUT', `${label} must be a string or Uint8Array`);
}

function isAsciiOnly(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) >= 0x80) return false;
  }
  return true;
}

function createByteOffsetMapper(src) {
  const totalByteLength = Buffer.byteLength(src, 'utf8');
  if (totalByteLength === src.length && isAsciiOnly(src)) {
    return {
      totalByteLength,
      toByteOffset: (charOffset) => charOffset,
    };
  }

  const map = new Uint32Array(src.length + 1);
  let bytePos = 0;
  for (let i = 0; i < src.length; i++) {
    map[i] = bytePos;
    const c = src.charCodeAt(i);
    if (c < 0x80) {
      bytePos += 1;
    } else if (c < 0x800) {
      bytePos += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < src.length) {
      const next = src.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        map[i + 1] = bytePos;
        bytePos += 4;
        i++;
      } else {
        bytePos += 3;
      }
    } else {
      bytePos += 3;
    }
  }
  map[src.length] = bytePos;
  return {
    totalByteLength: bytePos,
    toByteOffset: (charOffset) => map[charOffset],
  };
}

function mapAcornTokenType(tokType) {
  if (tokType === acorn.tokTypes.name || tokType === acorn.tokTypes.privateId || tokType.keyword) {
    return 'ident';
  }
  if (tokType === acorn.tokTypes.num || tokType === acorn.tokTypes.bigint) {
    return 'number';
  }
  if (tokType === acorn.tokTypes.string) {
    return 'string';
  }
  if (tokType === acorn.tokTypes.regexp) {
    return 'regex';
  }
  if (tokType === acorn.tokTypes.template) {
    return 'template';
  }
  return 'punct';
}

function tokenizeJsCore(input) {
  const src = ensureSourceText(input, 'text');
  const tokens = [];
  try {
    const iter = acorn.tokenizer(src, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowHashBang: true,
    });
    for (const tok of iter) {
      if (tok.type === acorn.tokTypes.eof) break;
      tokens.push({
        type: mapAcornTokenType(tok.type),
        value: src.slice(tok.start, tok.end),
        start: tok.start,
        end: tok.end,
      });
    }
    return tokens;
  } catch (err) {
    throw new JsChunkParseError('JS_TOKENIZE_FAILED', err.message, Number.isInteger(err.pos) ? err.pos : null);
  }
}

function parseAst(src) {
  const baseOpts = {
    ecmaVersion: 'latest',
    allowHashBang: true,
    locations: true,
  };
  try {
    return acorn.parse(src, {
      ...baseOpts,
      sourceType: 'script',
      allowImportExportEverywhere: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
  } catch (scriptErr) {
    try {
      return acorn.parse(src, {
        ...baseOpts,
        sourceType: 'module',
      });
    } catch {
      throw new JsChunkParseError(
        'JS_PARSE_FAILED',
        scriptErr.message,
        Number.isInteger(scriptErr.pos) ? scriptErr.pos : null,
      );
    }
  }
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      walkAst(node[i], visitor);
    }
    return;
  }
  if (typeof node.type === 'string') {
    visitor(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const child = node[key];
    if (child && typeof child === 'object') {
      walkAst(child, visitor);
    }
  }
}

function unwrapChain(node) {
  return node && node.type === 'ChainExpression' ? node.expression : node;
}

function parseAstChunkIdList(src, arrNode) {
  const ids = [];
  for (const el of arrNode.elements) {
    if (!el) continue;
    if (el.type === 'Literal') {
      if (typeof el.bigint === 'string') {
        ids.push(`${el.bigint}n`);
      } else if (typeof el.value === 'number' || typeof el.value === 'string') {
        ids.push(el.value);
      } else {
        ids.push(src.slice(el.start, el.end));
      }
    } else if (el.type === 'UnaryExpression' && el.operator === '-' && el.argument.type === 'Literal') {
      if (typeof el.argument.bigint === 'string') {
        ids.push(`-${el.argument.bigint}n`);
      } else if (typeof el.argument.value === 'number') {
        ids.push(-el.argument.value);
      } else {
        ids.push(src.slice(el.start, el.end));
      }
    } else if (el.type === 'Identifier') {
      ids.push(el.name);
    } else {
      ids.push(src.slice(el.start, el.end));
    }
  }
  return ids;
}

function extractAstModuleMap(src, objNode, byteMapper) {
  const modules = [];
  const spreads = [];

  for (const prop of objNode.properties) {
    if (prop.type === 'SpreadElement') {
      spreads.push({
        raw: src.slice(prop.start, prop.end),
        start: prop.start,
        end: prop.end,
      });
      continue;
    }
    if (prop.type !== 'Property') continue;

    let id;
    const rawKey = src.slice(prop.key.start, prop.key.end);
    if (!prop.computed) {
      if (prop.key.type === 'Literal') {
        id = typeof prop.key.bigint === 'string' ? `${prop.key.bigint}n` : prop.key.value;
      } else if (prop.key.type === 'Identifier') {
        id = prop.key.name;
      } else {
        id = rawKey;
      }
    } else if (prop.key.type === 'Literal' && (typeof prop.key.value === 'string' || typeof prop.key.value === 'number')) {
      id = prop.key.value;
    } else {
      id = `[${rawKey}]`;
    }

    const valStart = prop.method ? prop.start : prop.value.start;
    const valEnd = prop.method ? prop.end : prop.value.end;
    const byteStart = byteMapper.toByteOffset(valStart);
    const byteEnd = byteMapper.toByteOffset(valEnd);

    modules.push({
      id,
      rawKey,
      start: valStart,
      end: valEnd,
      byteStart,
      byteEnd,
      byteLength: byteEnd - byteStart,
      propertyStart: prop.start,
      propertyEnd: prop.end,
    });
  }

  return { modules, spreads };
}

function extractAstReceiverInfo(src, callNode) {
  const callee = callNode.callee;
  const obj = callee.object;
  const receiverRaw = src.slice(callNode.start, callee.property.start - (callee.optional ? 2 : 1)).trimEnd();
  let globalName = src.slice(obj.start, obj.end).trim();
  if (obj.type === 'AssignmentExpression') {
    globalName = src.slice(obj.left.start, obj.left.end).trim();
  }
  return {
    globalName,
    receiverRaw,
  };
}

export function tokenizeJs(input) {
  if (typeof input === 'string') {
    const byteLength = Buffer.byteLength(input, 'utf8');
    try {
      const value = tokenizeJsCore(input);
      return successResult(value, byteLength);
    } catch (err) {
      return normalizeParseError(err, 'JS_TOKENIZE_FAILED', byteLength);
    }
  }
  const converted = toBytes(input);
  if (!converted.ok) {
    return errorResult('INVALID_INPUT', 'text must be a string, Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'text' }, null, true);
  }
  const bytes = converted.bytes;
  try {
    const value = tokenizeJsCore(bytes);
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'JS_TOKENIZE_FAILED', bytes.length);
  }
}

function parseChunkPushesCore(input) {
  const src = ensureSourceText(input, 'text');
  const ast = parseAst(src);
  const byteMapper = createByteOffsetMapper(src);
  const pushes = [];
  let totalModules = 0;

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = unwrapChain(node.callee);
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
    if (callee.property.type !== 'Identifier' || callee.property.name !== 'push') return;
    if (node.arguments.length !== 1) return;

    const arg0 = node.arguments[0];
    if (!arg0 || arg0.type !== 'ArrayExpression' || arg0.elements.length < 2) return;

    const el0 = arg0.elements[0];
    const el1 = arg0.elements[1];
    if (!el0 || el0.type !== 'ArrayExpression') return;
    if (!el1 || el1.type !== 'ObjectExpression') return;

    const chunkIds = parseAstChunkIdList(src, el0);
    const { modules, spreads } = extractAstModuleMap(src, el1, byteMapper);
    const recv = extractAstReceiverInfo(src, node);

    const start = node.start;
    const end = node.end;
    const byteStart = byteMapper.toByteOffset(start);
    const byteEnd = byteMapper.toByteOffset(end);

    const pushEntry = {
      index: pushes.length,
      globalName: recv.globalName,
      receiverRaw: recv.receiverRaw,
      start,
      end,
      byteStart,
      byteEnd,
      chunkIds,
      hasRuntimeCallback: arg0.elements.length >= 3,
      moduleCount: modules.length,
      modules,
    };
    if (spreads.length > 0) {
      pushEntry.spreads = spreads;
    }
    pushes.push(pushEntry);
    totalModules += modules.length;
  });

  pushes.sort((a, b) => a.start - b.start);
  for (let i = 0; i < pushes.length; i++) {
    pushes[i].index = i;
  }

  return {
    sourceLength: src.length,
    sourceByteLength: byteMapper.totalByteLength,
    pushCount: pushes.length,
    totalModules,
    pushes,
  };
}

export function parseChunkPushes(input) {
  if (typeof input === 'string') {
    const byteLength = Buffer.byteLength(input, 'utf8');
    try {
      const value = parseChunkPushesCore(input);
      return successResult(value, byteLength);
    } catch (err) {
      return normalizeParseError(err, 'JS_CHUNK_PARSE_FAILED', byteLength);
    }
  }
  const converted = toBytes(input);
  if (!converted.ok) {
    return errorResult('INVALID_INPUT', 'text must be a string, Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'text' }, null, true);
  }
  const bytes = converted.bytes;
  try {
    const value = parseChunkPushesCore(bytes);
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'JS_CHUNK_PARSE_FAILED', bytes.length);
  }
}

export function extractModuleSlice(input, moduleSpan) {
  const src = ensureSourceText(input, 'text');
  if (
    !moduleSpan ||
    typeof moduleSpan !== 'object' ||
    !Number.isInteger(moduleSpan.start) ||
    !Number.isInteger(moduleSpan.end) ||
    moduleSpan.start < 0 ||
    moduleSpan.end < moduleSpan.start ||
    moduleSpan.end > src.length
  ) {
    throw new JsChunkParseError(
      'INVALID_SPAN',
      `Invalid module span: ${JSON.stringify(moduleSpan)} (source length ${src.length})`,
    );
  }
  return src.slice(moduleSpan.start, moduleSpan.end);
}

export function extractModuleById(input, moduleId, parsedPushes = null) {
  const src = ensureSourceText(input, 'text');
  if (
    (typeof moduleId !== 'string' && typeof moduleId !== 'number') ||
    (typeof moduleId === 'string' && moduleId.length === 0) ||
    (typeof moduleId === 'number' && !Number.isFinite(moduleId))
  ) {
    throw new JsChunkParseError('INVALID_MODULE_ID', 'moduleId must be a non-empty string or finite number');
  }

  let parsed = parsedPushes ?? parseChunkPushes(src);
  if (parsed && typeof parsed === 'object' && parsed.ok === false) {
    const err = parsed.error;
    throw new JsChunkParseError(
      err?.code ?? 'JS_CHUNK_PARSE_FAILED',
      err?.message ?? 'Failed to parse JS chunk pushes',
      err?.offset ?? null,
      err?.facts ?? null,
    );
  }
  if (parsed && typeof parsed === 'object' && parsed.ok === true && parsed.value) {
    parsed = parsed.value;
  }
  if (!parsed || !Array.isArray(parsed.pushes)) {
    throw new JsChunkParseError('INVALID_INPUT', 'parsedPushes must be a parseChunkPushes() result');
  }
  const targetStr = String(moduleId);

  for (const push of parsed.pushes) {
    for (const mod of push.modules) {
      if (mod.id === moduleId || String(mod.id) === targetStr) {
        return {
          id: mod.id,
          rawKey: mod.rawKey,
          pushIndex: push.index,
          globalName: push.globalName,
          chunkIds: [...push.chunkIds],
          start: mod.start,
          end: mod.end,
          byteStart: mod.byteStart,
          byteEnd: mod.byteEnd,
          byteLength: mod.byteLength,
          source: src.slice(mod.start, mod.end),
        };
      }
    }
  }
  return null;
}

function collectAstCalleeChain(calleeNode) {
  const node = unwrapChain(calleeNode);
  if (!node) return null;
  if (node.type === 'Identifier') {
    return [node.name];
  }
  if (node.type === 'MemberExpression') {
    const prefix = collectAstCalleeChain(node.object);
    if (!prefix) return null;
    if (!node.computed && node.property.type === 'Identifier') {
      prefix.push(node.property.name);
      return prefix;
    }
    if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
      prefix.push(node.property.value);
      return prefix;
    }
    return null;
  }
  return null;
}

export function findCallSites(input, calleeName, options = {}) {
  const src = ensureSourceText(input, 'text');
  if (typeof calleeName !== 'string' || calleeName.trim().length === 0) {
    throw new JsChunkParseError('INVALID_CALLEE', 'calleeName must be a non-empty string');
  }
  const targetParts = calleeName.trim().split('.').filter(Boolean);
  if (targetParts.length === 0) {
    throw new JsChunkParseError('INVALID_CALLEE', 'calleeName must contain at least one identifier segment');
  }

  const exact = options.exact === true;
  const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : null;

  const ast = parseAst(src);
  const allSites = [];

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const segs = collectAstCalleeChain(node.callee);
    if (!segs) return;
    if (exact) {
      if (segs.length !== targetParts.length) return;
    } else if (segs.length < targetParts.length) {
      return;
    }

    const base = segs.length - targetParts.length;
    for (let k = 0; k < targetParts.length; k++) {
      if (segs[base + k] !== targetParts[k]) return;
    }

    const openParenPos = src.indexOf('(', node.callee.end);
    const closeParenPos = src.lastIndexOf(')', node.end - 1);
    const argsRaw = openParenPos !== -1 && closeParenPos > openParenPos
      ? src.slice(openParenPos + 1, closeParenPos)
      : '';
    const args = node.arguments.map((a) => src.slice(a.start, a.end));

    allSites.push({
      line: node.loc.start.line,
      column: node.loc.start.column + 1,
      offset: node.start,
      callEnd: node.end,
      callee: segs.join('.'),
      argsRaw,
      args,
    });
  });

  allSites.sort((a, b) => a.offset - b.offset);

  const sliced = limit === null
    ? allSites.slice(offset)
    : allSites.slice(offset, offset + limit);

  return {
    calleeName: targetParts.join('.'),
    exact,
    totalCount: allSites.length,
    returnedCount: sliced.length,
    offset,
    limit,
    sites: sliced,
  };
}
