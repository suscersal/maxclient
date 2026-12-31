// Стенд для адаптера MAX в воркере /tg/: вырезает из минифицированного воркера секцию «мок + адаптер»
// (по синтаксическому дереву), запускает её в Node и подключает к поддельному серверу /relay.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as acorn from 'acorn';
import * as escope from 'eslint-scope';
import { WebSocket, WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
export const TG_DIR = path.join(here, '..', '..', 'static', 'tg');

const queueSource = fs.readFileSync(path.join(TG_DIR, 'mx-ui-uploads.js'));
export const { createUploadQueue } = await import(
  'data:text/javascript;base64,' + queueSource.toString('base64')
);

export function workerFiles() {
  return fs
    .readdirSync(TG_DIR)
    .filter((f) => /^index\.worker-.*\.js$/.test(f))
    .sort();
}

const BUILTINS = new Set(
  (
    'BroadcastChannel JSON Math Date String Set setTimeout Promise console Map Array Number Object WebSocket ' +
    'location Error clearTimeout undefined navigator indexedDB IDBKeyRange Infinity parseInt URLSearchParams self Uint8Array fetch ' +
    'encodeURIComponent BigInt CompressionStream Response Blob FormData File Boolean btoa atob TextEncoder TextDecoder crypto ' +
    'decodeURIComponent escape isFinite setInterval NaN Symbol Reflect Proxy RegExp Function Uint32Array Float64Array ArrayBuffer ' +
    'DataView Int32Array clearInterval Int8Array Uint16Array Float32Array parseFloat Intl encodeURI decodeURI unescape queueMicrotask ' +
    'structuredClone MessageChannel AbortController URL TypeError RangeError SyntaxError ReferenceError WeakMap WeakSet Uint8ClampedArray ' +
    'ReadableStream WritableStream TransformStream Image createImageBitmap OffscreenCanvas'
  ).split(' ')
);

export function parseWorker(file) {
  const src = fs.readFileSync(path.join(TG_DIR, file), 'utf8');
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', ranges: true });
  const top = ast.body;
  const startI = top.findIndex(
    (n) => n.type === 'TryStatement' && src.slice(n.start, n.start + 90).includes('BroadcastChannel(`mock`)')
  );
  const endI = top.findIndex(
    (n) =>
      n.type === 'VariableDeclaration' &&
      /^(var|const|let) \w+=\{"help\.getConfig"/.test(src.slice(n.start, n.start + 50))
  );
  if (startI < 0 || endI < 0)
    throw new Error(`${file}: не нашёл секцию адаптера (start=${startI}, end=${endI})`);
  // в «резервном» воркере после объекта Tc в том же var идут классы Web K — берём только первый declarator
  const endNode = top[endI];
  const lastNode = { ...endNode, declarations: [endNode.declarations[0]], end: endNode.declarations[0].end };
  const body = [...top.slice(startI, endI), lastNode];
  const code = src.slice(body[0].start, lastNode.end) + ';';
  return { file, src, ast, top, body, code, startI, endI };
}

// Идентификаторы секции, которых нет ни внутри неё, ни среди встроенных, ни на верхнем уровне модуля
export function unresolvedNames(w) {
  const part = { type: 'Program', body: w.body, sourceType: 'script' };
  const sm = escope.analyze(part, { ecmaVersion: 2022, sourceType: 'script' });
  const modScope = escope
    .analyze(w.ast, { ecmaVersion: 2022, sourceType: 'module' })
    .scopes.find((s) => s.type === 'module');
  const defs = new Set(modScope.set.keys());
  const bad = new Map();
  for (const r of sm.globalScope.through) {
    const n = r.identifier.name;
    if (BUILTINS.has(n) || defs.has(n)) continue;
    // оставшиеся имена из секции адаптера, объявленные в ней же как var на «верхнем» уровне, escope уже учёл
    (bad.get(n) || bad.set(n, []).get(n)).push(r.identifier.start);
  }
  return bad;
}

// Что нужно найти в коде секции (имена минифицированы по-разному в разных воркерах)
export function detectNames(w) {
  const c = w.code;
  const wc = c.match(/async function (\w+)\(e,t=\{\}\)\{await new Promise\(e=>setTimeout\(e,15\)\)/);
  const up = c.match(/function (\w+)\(e\)\{(\w+)&&\2\(\{_:`updateShort`/);
  const ac = up && c.match(new RegExp('function (\\w+)\\((\\w+)\\)\\{' + up[2] + '=\\2\\}'));
  const fc = c.match(/\.\.\.a\};return\((\w+)\[e\]\|\|\(\1\[e\]=\[\]\)\)\.push\(o\),o\}/);
  const tcName = c.match(/(?:var|const|let) (\w+)=\{"help\.getConfig"/);
  if (!wc || !ac || !fc)
    throw new Error(`${w.file}: не смог определить имена (wc=${!!wc} ac=${!!ac} fc=${!!fc})`);
  return { wc: wc[1], ac: ac[1], fc: fc[1], xc: up[1], tc: tcName && tcName[1] };
}

export function startRelay(handler) {
  return new Promise((res) => {
    const wss = new WebSocketServer({ port: 0, path: '/relay' });
    const log = [];
    let seqN = 100;
    wss.on('connection', (ws) => {
      const send = (o) => ws.send(JSON.stringify(o));
      send({ type: 'session_restored' });
      send({ opcode: 6, cmd: 256, seq: 1, payload: {} });
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        const seq = ++seqN;
        log.push({ opcode: m.opcode, payload: m.payload, seq });
        send({ _seqAck: true, opcode: m.opcode, seq });
        Promise.resolve(handler(m.opcode, m.payload, { send, seq })).then((r) => {
          if (r === undefined) return;
          if (r && r.__error) send({ opcode: m.opcode, seq, cmd: 768, payload: r.__error });
          else send({ opcode: m.opcode, seq, cmd: 256, payload: r });
        });
      });
      wss.clientSend = send;
    });
    wss.on('listening', () =>
      res({
        port: wss.address().port,
        log,
        wss,
        push: (opcode, payload) =>
          wss.clients.forEach((c) => c.send(JSON.stringify({ opcode, cmd: 0, seq: 0, payload }))),
        close: () => {
          wss.clients.forEach((c) => c.terminate());
          wss.close();
        },
      })
    );
  });
}

export function loadAdapter(w, port) {
  const n = detectNames(w);
  const updates = [];
  const logs = [];
  const fakeSelf = {
    location: { search: '', host: `127.0.0.1:${port}`, href: `http://127.0.0.1:${port}/tg/` },
    postMessage() {},
    addEventListener() {},
    close() {},
  };
  const consoleStub = {
    log: (...a) => logs.push(a.join(' ')),
    warn: () => {},
    error: () => {},
    info: () => {},
    debug: () => {},
  };
  const tail = `;return {call:${n.wc},setHandler:${n.ac},mx:__mx,fc:${n.fc},M:__mxM,T:${n.tc || 'null'}}`;
  const fn = new Function(
    'WebSocket',
    'self',
    'location',
    'indexedDB',
    'IDBKeyRange',
    'navigator',
    'console',
    '__mxQueue',
    w.code + tail
  );
  const api = fn(
    WebSocket,
    fakeSelf,
    fakeSelf.location,
    undefined,
    undefined,
    { userAgent: 'node', language: 'ru' },
    consoleStub,
    createUploadQueue
  );
  api.setHandler((u) => updates.push(u));
  return { ...api, updates, logs, names: n };
}
