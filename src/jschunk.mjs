



import { bindRawBytes, errorResult, getRawBytes, normalizeParseError, successResult, toBytes } from './result.mjs';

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


const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'new',
  'else',
  'do',
  'of',
]);


const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);


const DIVISION_PRECEDING_PUNCT = new Set([')', ']', '++', '--']);


const NON_CALL_PRECEDING_KEYWORDS = new Set(['function', 'class', 'get', 'set', 'static']);

function ensureSourceText(input, label = 'text') {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof Uint8Array || ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
    const view = input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    try {
      return UTF8_DECODER.decode(view);
    } catch {
      throw new JsChunkParseError('INVALID_UTF8', `${label} is not valid UTF-8`);
    }
  }
  throw new JsChunkParseError('INVALID_INPUT', `${label} must be a string or Uint8Array`);
}

function isIdentStart(code) {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x24 ||
    code === 0x5c ||
    code >= 0x80
  );
}

function isIdentPart(code) {
  return (
    isIdentStart(code) ||
    (code >= 0x30 && code <= 0x39)
  );
}

function isDigit(code) {
  return code >= 0x30 && code <= 0x39;
}

function isWhitespace(code) {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isLineTerminator(code) {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function buildLineStarts(src) {
  const starts = [0];
  const len = src.length;
  for (let i = 0; i < len; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 0x0d) {
      if (i + 1 < len && src.charCodeAt(i + 1) === 0x0a) i++;
      starts.push(i + 1);
    } else if (ch === 0x0a || ch === 0x2028 || ch === 0x2029) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIndex = Math.max(0, hi);
  return {
    line: lineIndex + 1,
    column: offset - lineStarts[lineIndex] + 1,
  };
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







function tokenizeJsCore(input) {
  const src = ensureSourceText(input, 'text');
  const len = src.length;
  const tokens = [];
  let pos = 0;


  const braceStack = [];

  const parenStack = [];

  let prevSig = null;
  let prevWasControlCloseParen = false;


  if (len >= 2 && src.charCodeAt(0) === 0x23 && src.charCodeAt(1) === 0x21) {
    pos = 2;
    while (pos < len && !isLineTerminator(src.charCodeAt(pos))) pos++;
  }

  function canStartRegex() {
    if (!prevSig) return true;
    if (prevSig.type === 'ident') {
      return REGEX_PRECEDING_KEYWORDS.has(prevSig.value);
    }
    if (prevSig.type === 'punct') {
      if (prevSig.value === ')') return prevWasControlCloseParen;
      if (prevSig.value === '}') return true;
      return !DIVISION_PRECEDING_PUNCT.has(prevSig.value);
    }
    return false;
  }

  function scanTemplateChunk(startPos, isHead) {
    let i = startPos;
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 0x5c) {
        i += 2;
        continue;
      }
      if (ch === 0x60) {
        const end = i + 1;
        const tok = {
          type: 'template',
          value: src.slice(startPos - 1, end),
          start: startPos - 1,
          end,
          isHead,
          isTail: true,
        };
        tokens.push(tok);
        prevSig = tok;
        prevWasControlCloseParen = false;
        pos = end;
        return;
      }
      if (ch === 0x24 && i + 1 < len && src.charCodeAt(i + 1) === 0x7b) {
        const end = i + 2;
        const tok = {
          type: 'template',
          value: src.slice(startPos - 1, end),
          start: startPos - 1,
          end,
          isHead,
          isTail: false,
        };
        tokens.push(tok);
        braceStack.push(true);
        prevSig = { type: 'punct', value: '${', start: i, end };
        prevWasControlCloseParen = false;
        pos = end;
        return;
      }
      i++;
    }
    throw new JsChunkParseError('UNTERMINATED_TEMPLATE', 'Unterminated template literal', startPos - 1);
  }

  while (pos < len) {
    const ch = src.charCodeAt(pos);

    if (isWhitespace(ch)) {
      pos++;
      continue;
    }


    if (ch === 0x2f) {
      const next = pos + 1 < len ? src.charCodeAt(pos + 1) : -1;
      if (next === 0x2f) {
        pos += 2;
        while (pos < len && !isLineTerminator(src.charCodeAt(pos))) pos++;
        continue;
      }
      if (next === 0x2a) {
        const start = pos;
        pos += 2;
        let closed = false;
        while (pos + 1 < len) {
          if (src.charCodeAt(pos) === 0x2a && src.charCodeAt(pos + 1) === 0x2f) {
            pos += 2;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed) {
          throw new JsChunkParseError('UNTERMINATED_COMMENT', 'Unterminated block comment', start);
        }
        continue;
      }
      if (canStartRegex()) {
        const start = pos;
        pos++;
        let inClass = false;
        let closed = false;
        while (pos < len) {
          const c = src.charCodeAt(pos);
          if (isLineTerminator(c)) {
            throw new JsChunkParseError('UNTERMINATED_REGEX', 'Line terminator inside RegExp literal', start);
          }
          if (c === 0x5c) {
            pos += 2;
            continue;
          }
          if (c === 0x5b) {
            inClass = true;
          } else if (c === 0x5d) {
            inClass = false;
          } else if (c === 0x2f && !inClass) {
            pos++;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed) {
          throw new JsChunkParseError('UNTERMINATED_REGEX', 'Unterminated RegExp literal', start);
        }
        while (pos < len && isIdentPart(src.charCodeAt(pos))) pos++;
        const tok = { type: 'regex', value: src.slice(start, pos), start, end: pos };
        tokens.push(tok);
        prevSig = tok;
        prevWasControlCloseParen = false;
        continue;
      }

      const start = pos;
      if (next === 0x3d) {
        pos += 2;
      } else {
        pos += 1;
      }
      const tok = { type: 'punct', value: src.slice(start, pos), start, end: pos };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      continue;
    }


    if (ch === 0x22 || ch === 0x27) {
      const quote = ch;
      const start = pos;
      pos++;
      let closed = false;
      while (pos < len) {
        const c = src.charCodeAt(pos);
        if (c === 0x5c) {
          if (pos + 1 < len && src.charCodeAt(pos + 1) === 0x0d && pos + 2 < len && src.charCodeAt(pos + 2) === 0x0a) {
            pos += 3;
          } else {
            pos += 2;
          }
          continue;
        }
        if (c === quote) {
          pos++;
          closed = true;
          break;
        }
        if (c === 0x0a || c === 0x0d) {
          throw new JsChunkParseError('UNTERMINATED_STRING', 'Unterminated string literal', start);
        }
        pos++;
      }
      if (!closed) {
        throw new JsChunkParseError('UNTERMINATED_STRING', 'Unterminated string literal', start);
      }
      const tok = { type: 'string', value: src.slice(start, pos), start, end: pos };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      continue;
    }


    if (ch === 0x60) {
      scanTemplateChunk(pos + 1, true);
      continue;
    }


    if (isDigit(ch) || (ch === 0x2e && pos + 1 < len && isDigit(src.charCodeAt(pos + 1)))) {
      const start = pos;
      if (ch === 0x30 && pos + 1 < len) {
        const n = src.charCodeAt(pos + 1);
        if (n === 0x78 || n === 0x58 || n === 0x62 || n === 0x42 || n === 0x6f || n === 0x4f) {
          pos += 2;
          while (pos < len && (isIdentPart(src.charCodeAt(pos)))) pos++;
          const tok = { type: 'number', value: src.slice(start, pos), start, end: pos };
          tokens.push(tok);
          prevSig = tok;
          prevWasControlCloseParen = false;
          continue;
        }
      }
      while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 0x5f)) pos++;
      if (pos < len && src.charCodeAt(pos) === 0x2e) {
        pos++;
        while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 0x5f)) pos++;
      }
      if (pos < len && (src.charCodeAt(pos) === 0x65 || src.charCodeAt(pos) === 0x45)) {
        pos++;
        if (pos < len && (src.charCodeAt(pos) === 0x2b || src.charCodeAt(pos) === 0x2d)) pos++;
        while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 0x5f)) pos++;
      }
      if (pos < len && src.charCodeAt(pos) === 0x6e) pos++;
      const tok = { type: 'number', value: src.slice(start, pos), start, end: pos };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      continue;
    }


    if (isIdentStart(ch) || (ch === 0x23 && pos + 1 < len && isIdentStart(src.charCodeAt(pos + 1)))) {
      const start = pos;
      pos++;
      while (pos < len && isIdentPart(src.charCodeAt(pos))) pos++;
      const tok = { type: 'ident', value: src.slice(start, pos), start, end: pos };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      continue;
    }


    if (ch === 0x7b) {
      braceStack.push(false);
      const tok = { type: 'punct', value: '{', start: pos, end: pos + 1 };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      pos++;
      continue;
    }
    if (ch === 0x7d) {
      const isTemplateClose = braceStack.length > 0 ? braceStack.pop() : false;
      if (isTemplateClose) {
        scanTemplateChunk(pos + 1, false);
        continue;
      }
      const tok = { type: 'punct', value: '}', start: pos, end: pos + 1 };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      pos++;
      continue;
    }


    if (ch === 0x28) {
      const isCtrl = prevSig !== null && prevSig.type === 'ident' && CONTROL_HEADER_KEYWORDS.has(prevSig.value);
      parenStack.push(isCtrl);
      const tok = { type: 'punct', value: '(', start: pos, end: pos + 1 };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = false;
      pos++;
      continue;
    }
    if (ch === 0x29) {
      const wasCtrl = parenStack.length > 0 ? parenStack.pop() : false;
      const tok = { type: 'punct', value: ')', start: pos, end: pos + 1 };
      tokens.push(tok);
      prevSig = tok;
      prevWasControlCloseParen = wasCtrl;
      pos++;
      continue;
    }


    const start = pos;
    const c1 = src.charCodeAt(pos);
    const c2 = pos + 1 < len ? src.charCodeAt(pos + 1) : -1;
    const c3 = pos + 2 < len ? src.charCodeAt(pos + 2) : -1;
    const c4 = pos + 3 < len ? src.charCodeAt(pos + 3) : -1;

    let tokLen = 1;
    if (c1 === 0x3e && c2 === 0x3e && c3 === 0x3e && c4 === 0x3d) {
      tokLen = 4;
    } else if (
      (c1 === 0x2e && c2 === 0x2e && c3 === 0x2e) ||
      (c1 === 0x3d && c2 === 0x3d && c3 === 0x3d) ||
      (c1 === 0x21 && c2 === 0x3d && c3 === 0x3d) ||
      (c1 === 0x3e && c2 === 0x3e && c3 === 0x3e) ||
      (c1 === 0x3c && c2 === 0x3c && c3 === 0x3d) ||
      (c1 === 0x3e && c2 === 0x3e && c3 === 0x3d) ||
      (c1 === 0x2a && c2 === 0x2a && c3 === 0x3d) ||
      (c1 === 0x26 && c2 === 0x26 && c3 === 0x3d) ||
      (c1 === 0x7c && c2 === 0x7c && c3 === 0x3d) ||
      (c1 === 0x3f && c2 === 0x3f && c3 === 0x3d)
    ) {
      tokLen = 3;
    } else if (
      (c1 === 0x3d && c2 === 0x3e) ||
      (c1 === 0x3f && c2 === 0x2e && !(pos + 2 < len && isDigit(c3))) ||
      (c1 === 0x2b && c2 === 0x2b) ||
      (c1 === 0x2d && c2 === 0x2d) ||
      (c1 === 0x26 && c2 === 0x26) ||
      (c1 === 0x7c && c2 === 0x7c) ||
      (c1 === 0x3f && c2 === 0x3f) ||
      (c1 === 0x2a && c2 === 0x2a) ||
      (c1 === 0x3c && c2 === 0x3c) ||
      (c1 === 0x3e && c2 === 0x3e) ||
      (c1 === 0x3d && c2 === 0x3d) ||
      (c1 === 0x21 && c2 === 0x3d) ||
      (c1 === 0x3c && c2 === 0x3d) ||
      (c1 === 0x3e && c2 === 0x3d) ||
      ((c1 === 0x2b || c1 === 0x2d || c1 === 0x2a || c1 === 0x25 || c1 === 0x26 || c1 === 0x7c || c1 === 0x5e) && c2 === 0x3d)
    ) {
      tokLen = 2;
    }

    pos += tokLen;
    const tok = { type: 'punct', value: src.slice(start, pos), start, end: pos };
    tokens.push(tok);
    prevSig = tok;
    prevWasControlCloseParen = false;
  }

  return tokens;
}

function unquoteStringToken(raw) {
  if (raw.length < 2) return raw;
  const quote = raw[0];
  const inner = raw.slice(1, -1);
  if (!inner.includes('\\')) return inner;

  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[++i];
    switch (next) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\v'; break;
      case '0': out += '\0'; break;
      case '\\': out += '\\'; break;
      case '\'': out += '\''; break;
      case '"': out += '"'; break;
      case 'x': {
        const hex = inner.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else {
          out += 'x';
        }
        break;
      }
      case 'u': {
        if (inner[i + 1] === '{') {
          const close = inner.indexOf('}', i + 2);
          if (close !== -1) {
            const hex = inner.slice(i + 2, close);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              out += String.fromCodePoint(parseInt(hex, 16));
              i = close;
              break;
            }
          }
        } else {
          const hex = inner.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
        }
        out += 'u';
        break;
      }
      case '\r':
        if (inner[i + 1] === '\n') i++;
        break;
      case '\n':
        break;
      default:
        out += next === quote ? quote : next;
        break;
    }
  }
  return out;
}

function parseNumberLiteral(raw) {
  const cleaned = raw.replace(/_/g, '');
  if (cleaned.endsWith('n')) return cleaned;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : raw;
}

function findMatchingClose(tokens, openIndex) {
  const open = tokens[openIndex];
  const openVal = open.value;
  const closeVal = openVal === '(' ? ')' : openVal === '[' ? ']' : openVal === '{' ? '}' : null;
  if (!closeVal) return -1;

  let depth = 1;
  for (let i = openIndex + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === openVal) depth++;
      else if (t.value === closeVal) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function findMatchingOpen(tokens, closeIndex) {
  const closeVal = tokens[closeIndex].value;
  const openVal = closeVal === ')' ? '(' : closeVal === ']' ? '[' : closeVal === '}' ? '{' : null;
  if (!openVal) return -1;

  let depth = 1;
  for (let i = closeIndex - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === closeVal) depth++;
      else if (t.value === openVal) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function splitTopLevelRanges(tokens, startIdx, endIdx) {
  const ranges = [];
  let segStart = startIdx;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') parenDepth++;
      else if (t.value === ')') parenDepth--;
      else if (t.value === '[') bracketDepth++;
      else if (t.value === ']') bracketDepth--;
      else if (t.value === '{') braceDepth++;
      else if (t.value === '}') braceDepth--;
      else if (t.value === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        ranges.push([segStart, i]);
        segStart = i + 1;
      }
    }
  }
  if (segStart < endIdx) {
    ranges.push([segStart, endIdx]);
  }
  return ranges;
}

function extractReceiverInfo(src, tokens, dotIndex) {
  const recvEndIdx = dotIndex - 1;
  if (recvEndIdx < 0) return null;
  const last = tokens[recvEndIdx];


  if (last.type === 'punct' && last.value === ')') {
    const openIdx = findMatchingOpen(tokens, recvEndIdx);
    if (openIdx === -1 || openIdx + 1 >= recvEndIdx) return null;
    const receiverRaw = src.slice(tokens[openIdx].start, last.end);


    let eqIdx = -1;
    let p = 0;
    let b = 0;
    let c = 0;
    for (let i = openIdx + 1; i < recvEndIdx; i++) {
      const t = tokens[i];
      if (t.type === 'punct') {
        if (t.value === '(') p++;
        else if (t.value === ')') p--;
        else if (t.value === '[') b++;
        else if (t.value === ']') b--;
        else if (t.value === '{') c++;
        else if (t.value === '}') c--;
        else if (t.value === '=' && p === 0 && b === 0 && c === 0) {
          eqIdx = i;
          break;
        }
      }
    }

    let globalName;
    if (eqIdx > openIdx + 1) {
      globalName = src.slice(tokens[openIdx + 1].start, tokens[eqIdx - 1].end).trim();
    } else {
      globalName = src.slice(tokens[openIdx + 1].start, tokens[recvEndIdx - 1].end).trim();
    }
    return {
      startTokenIdx: openIdx,
      globalName,
      receiverRaw,
    };
  }


  let cur = recvEndIdx;
  while (cur >= 0) {
    const t = tokens[cur];
    if (t.type === 'ident') {
      if (cur >= 2 && tokens[cur - 1].type === 'punct' && (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.')) {
        cur -= 2;
        continue;
      }
      break;
    }
    if (t.type === 'punct' && t.value === ']') {
      const openBracket = findMatchingOpen(tokens, cur);
      if (openBracket <= 0) break;
      cur = openBracket - 1;
      if (cur >= 1 && tokens[cur].type === 'punct' && tokens[cur].value === '?.') {
        cur--;
      }
      continue;
    }
    return null;
  }

  if (cur < 0 || cur > recvEndIdx) return null;
  const receiverRaw = src.slice(tokens[cur].start, last.end);
  return {
    startTokenIdx: cur,
    globalName: receiverRaw,
    receiverRaw,
  };
}

function parseChunkIdList(tokens, openBracketIdx, closeBracketIdx) {
  const ranges = splitTopLevelRanges(tokens, openBracketIdx + 1, closeBracketIdx);
  const ids = [];
  for (const [s, e] of ranges) {
    if (s >= e) continue;

    if (e - s === 1) {
      const t = tokens[s];
      if (t.type === 'number') {
        ids.push(parseNumberLiteral(t.value));
      } else if (t.type === 'string') {
        ids.push(unquoteStringToken(t.value));
      } else if (t.type === 'ident') {
        ids.push(t.value);
      } else {
        return null;
      }
    } else if (e - s === 2 && tokens[s].type === 'punct' && tokens[s].value === '-' && tokens[s + 1].type === 'number') {
      const n = parseNumberLiteral(tokens[s + 1].value);
      ids.push(typeof n === 'number' ? -n : `-${n}`);
    } else {
      return null;
    }
  }
  return ids;
}

function parseModuleObjectMap(src, tokens, openBraceIdx, closeBraceIdx, byteMapper) {
  const propRanges = splitTopLevelRanges(tokens, openBraceIdx + 1, closeBraceIdx);
  const modules = [];

  for (const [s, e] of propRanges) {
    if (s >= e) continue;
    const keyTok = tokens[s];
    let id;
    let rawKey = keyTok.value;
    if (keyTok.type === 'number') {
      id = parseNumberLiteral(keyTok.value);
    } else if (keyTok.type === 'string') {
      id = unquoteStringToken(keyTok.value);
    } else if (keyTok.type === 'ident') {
      id = keyTok.value;
    } else {
      return null;
    }

    let valStartTokIdx;
    const nextTok = tokens[s + 1];
    if (!nextTok) return null;

    if (nextTok.type === 'punct' && nextTok.value === ':') {
      if (s + 2 >= e) return null;
      valStartTokIdx = s + 2;
    } else if (nextTok.type === 'punct' && nextTok.value === '(') {

      valStartTokIdx = s;
    } else {
      return null;
    }

    const start = tokens[valStartTokIdx].start;
    const end = tokens[e - 1].end;
    const byteStart = byteMapper.toByteOffset(start);
    const byteEnd = byteMapper.toByteOffset(end);

    modules.push({
      id,
      rawKey,
      start,
      end,
      byteStart,
      byteEnd,
      byteLength: byteEnd - byteStart,
      propertyStart: tokens[s].start,
      propertyEnd: end,
    });
  }

  return modules;
}







export function tokenizeJs(input) {
  let bytes;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else {
    const converted = toBytes(input);
    if (!converted.ok) {
      return errorResult('INVALID_INPUT', 'text must be a string, Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'text' }, null, true);
    }
    bytes = converted.bytes;
  }
  try {
    const value = tokenizeJsCore(bytes);
    bindRawBytes(value, bytes, 'js-token-stream');
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'JS_TOKENIZE_FAILED', bytes.length);
  }
}

function parseChunkPushesCore(input) {
  const src = ensureSourceText(input, 'text');
  const tokens = tokenizeJsCore(src);
  const byteMapper = createByteOffsetMapper(src);
  const pushes = [];
  let totalModules = 0;

  for (let i = 1; i + 5 < tokens.length; i++) {
    const dotTok = tokens[i];
    if (dotTok.type !== 'punct' || (dotTok.value !== '.' && dotTok.value !== '?.')) continue;

    const pushTok = tokens[i + 1];
    if (pushTok.type !== 'ident' || pushTok.value !== 'push') continue;

    const openParenIdx = i + 2;
    if (tokens[openParenIdx].type !== 'punct' || tokens[openParenIdx].value !== '(') continue;

    const outerArrOpenIdx = openParenIdx + 1;
    if (tokens[outerArrOpenIdx].type !== 'punct' || tokens[outerArrOpenIdx].value !== '[') continue;

    const closeParenIdx = findMatchingClose(tokens, openParenIdx);
    if (closeParenIdx === -1) {
      throw new JsChunkParseError('UNBALANCED_DELIMITERS', 'Unclosed "(" in .push(...) call', tokens[openParenIdx].start);
    }
    const outerArrCloseIdx = findMatchingClose(tokens, outerArrOpenIdx);
    if (outerArrCloseIdx === -1 || outerArrCloseIdx >= closeParenIdx) continue;


    const pushArgs = splitTopLevelRanges(tokens, openParenIdx + 1, closeParenIdx);
    if (pushArgs.length !== 1 || pushArgs[0][0] !== outerArrOpenIdx || pushArgs[0][1] - 1 !== outerArrCloseIdx) {
      continue;
    }

    const outerElems = splitTopLevelRanges(tokens, outerArrOpenIdx + 1, outerArrCloseIdx);
    if (outerElems.length < 2) continue;


    const [el0Start, el0End] = outerElems[0];
    if (
      el0Start >= el0End ||
      tokens[el0Start].type !== 'punct' ||
      tokens[el0Start].value !== '[' ||
      tokens[el0End - 1].type !== 'punct' ||
      tokens[el0End - 1].value !== ']' ||
      findMatchingClose(tokens, el0Start) !== el0End - 1
    ) {
      continue;
    }
    const chunkIds = parseChunkIdList(tokens, el0Start, el0End - 1);
    if (!chunkIds) continue;


    const [el1Start, el1End] = outerElems[1];
    if (
      el1Start >= el1End ||
      tokens[el1Start].type !== 'punct' ||
      tokens[el1Start].value !== '{' ||
      tokens[el1End - 1].type !== 'punct' ||
      tokens[el1End - 1].value !== '}' ||
      findMatchingClose(tokens, el1Start) !== el1End - 1
    ) {
      continue;
    }
    const modules = parseModuleObjectMap(src, tokens, el1Start, el1End - 1, byteMapper);
    if (!modules) continue;

    const recv = extractReceiverInfo(src, tokens, i);
    if (!recv) continue;

    const start = tokens[recv.startTokenIdx].start;
    const end = tokens[closeParenIdx].end;
    const byteStart = byteMapper.toByteOffset(start);
    const byteEnd = byteMapper.toByteOffset(end);

    pushes.push({
      index: pushes.length,
      globalName: recv.globalName,
      receiverRaw: recv.receiverRaw,
      start,
      end,
      byteStart,
      byteEnd,
      chunkIds,
      hasRuntimeCallback: outerElems.length >= 3,
      moduleCount: modules.length,
      modules,
    });
    totalModules += modules.length;


    i = closeParenIdx;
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
  let bytes;
  if (typeof input === 'string') {
    bytes = new TextEncoder().encode(input);
  } else {
    const converted = toBytes(input);
    if (!converted.ok) {
      return errorResult('INVALID_INPUT', 'text must be a string, Uint8Array, Buffer, or ArrayBuffer', null, { argument: 'text' }, null, true);
    }
    bytes = converted.bytes;
  }
  try {
    const value = parseChunkPushesCore(bytes);
    bindRawBytes(value, bytes, 'js-chunk-source');
    return successResult(value, bytes.length);
  } catch (err) {
    return normalizeParseError(err, 'JS_CHUNK_PARSE_FAILED', bytes.length);
  }
}

export function encodeJsChunkSource(parsed) {
  const facts = parsed && typeof parsed === 'object' && parsed.ok === true && parsed.value ? parsed.value : parsed;
  const raw = getRawBytes(facts) ?? getRawBytes(parsed);
  if (!raw) {
    throw new JsChunkParseError('MISSING_RAW_SPAN', 'parsed JavaScript chunk source does not carry its raw bytes');
  }
  return raw.slice();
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
  if (parsed && typeof parsed === 'object' && parsed.ok === true && parsed.value) parsed = parsed.value;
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

function collectCalleeChain(tokens, openParenIdx) {


  const segments = [];
  let cur = openParenIdx - 1;
  let startIdx = -1;

  while (cur >= 0) {
    const t = tokens[cur];
    if (t.type === 'ident') {
      segments.push({ name: t.value, tokenIdx: cur });
      startIdx = cur;
      if (cur >= 2 && tokens[cur - 1].type === 'punct' && (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.')) {
        cur -= 2;
        continue;
      }
      break;
    }
    if (t.type === 'punct' && t.value === ']') {
      const openBracket = findMatchingOpen(tokens, cur);
      if (openBracket === -1) break;
      if (cur - openBracket === 2 && tokens[openBracket + 1].type === 'string') {
        segments.push({ name: unquoteStringToken(tokens[openBracket + 1].value), tokenIdx: openBracket });
        startIdx = openBracket;
        cur = openBracket - 1;
        if (cur >= 0 && tokens[cur].type === 'punct' && tokens[cur].value === '?.') {
          cur--;
        }
        continue;
      }
      break;
    }
    break;
  }

  if (segments.length === 0) return null;
  segments.reverse();
  return {
    segments,
    startIdx,
    endIdx: openParenIdx - 1,
  };
}

function isDeclarationNotCall(tokens, chain, openParenIdx, closeParenIdx) {
  const prev = chain.startIdx > 0 ? tokens[chain.startIdx - 1] : null;
  if (prev && prev.type === 'ident' && NON_CALL_PRECEDING_KEYWORDS.has(prev.value)) {
    return true;
  }

  if (
    prev &&
    prev.type === 'punct' &&
    prev.value === '*' &&
    chain.startIdx >= 2 &&
    tokens[chain.startIdx - 2].type === 'ident' &&
    tokens[chain.startIdx - 2].value === 'function'
  ) {
    return true;
  }

  if (chain.segments.length === 1) {
    const after = closeParenIdx + 1 < tokens.length ? tokens[closeParenIdx + 1] : null;
    if (after && after.type === 'punct' && after.value === '{') {
      if (
        !prev ||
        (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '}' || prev.value === '*')) ||
        (prev.type === 'ident' && (prev.value === 'async' || prev.value === 'static' || prev.value === 'get' || prev.value === 'set'))
      ) {
        return true;
      }
    }
  }
  return false;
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

  const tokens = tokenizeJsCore(src);
  const lineStarts = buildLineStarts(src);
  const allSites = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'punct' || tok.value !== '(') continue;

    const chain = collectCalleeChain(tokens, i);
    if (!chain) continue;

    const segs = chain.segments;
    if (exact) {
      if (segs.length !== targetParts.length) continue;
    } else if (segs.length < targetParts.length) {
      continue;
    }

    let matched = true;
    const base = segs.length - targetParts.length;
    for (let k = 0; k < targetParts.length; k++) {
      if (segs[base + k].name !== targetParts[k]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const closeParenIdx = findMatchingClose(tokens, i);
    if (closeParenIdx === -1) {
      throw new JsChunkParseError('UNBALANCED_DELIMITERS', 'Unclosed "(" in call expression', tok.start);
    }

    if (isDeclarationNotCall(tokens, chain, i, closeParenIdx)) continue;

    const callStartOffset = tokens[chain.startIdx].start;
    const { line, column } = offsetToLineCol(lineStarts, callStartOffset);
    const callee = segs.map((s) => s.name).join('.');
    const argsRaw = src.slice(tok.end, tokens[closeParenIdx].start);
    const argRanges = splitTopLevelRanges(tokens, i + 1, closeParenIdx);
    const args = argRanges.map(([s, e]) => (s < e ? src.slice(tokens[s].start, tokens[e - 1].end) : ''));

    allSites.push({
      line,
      column,
      offset: callStartOffset,
      callEnd: tokens[closeParenIdx].end,
      callee,
      argsRaw,
      args,
    });
  }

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
