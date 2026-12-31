// TinyASR (WASM) в отдельном потоке: {id, pcm: Float32Array 16 кГц, lang} -> {id, text} | {id, error}
let ex = null,
  model = 0;
const mem = () => new Uint8Array(ex.memory.buffer);
const str = (p) => {
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.slice(p, e));
};
const put = (b) => {
  const p = ex.tinyasr_alloc(b.length);
  mem().set(b, p);
  return [p, b.length];
};
const free = ([p, n]) => ex.tinyasr_dealloc(p, n);

async function get(name) {
  const r = await fetch('/tinyasr/' + name);
  if (!r.ok) throw new Error(name + ': HTTP ' + r.status);
  const buf = await r.arrayBuffer();
  const head = new Uint8Array(buf, 0, 2);
  if (head[0] !== 0x1f || head[1] !== 0x8b) return new Uint8Array(buf);
  const s = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function init() {
  if (model) return;
  let wasm = await get('tinyasr-relaxed.wasm');
  if (!WebAssembly.validate(wasm)) wasm = await get('tinyasr.wasm');
  const inst = await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } });
  ex = inst.instance.exports;
  const asr = await get('en-ru-uk.tzf.gz'),
    vad = await get('silero_vad.onnx.gz');
  const a = put(asr),
    v = put(vad),
    err = put(new Uint8Array(256));
  model = ex.tinyasr_load(a[0], a[1], v[0], v[1], err[0], 256);
  const why = str(err[0]);
  free(a);
  free(v);
  free(err);
  if (!model) throw new Error(why || 'модель не загрузилась');
}

function recognize(pcm, lang) {
  const l = put(new TextEncoder().encode(lang + '\0')),
    err = put(new Uint8Array(512));
  const f = ex.tinyasr_file_new(model, l[0], 1, err[0], 512);
  const why = str(err[0]);
  free(l);
  free(err);
  if (!f) throw new Error(why || 'не удалось начать распознавание');
  const words = [];
  const drain = () => {
    for (let r; (r = ex.tinyasr_file_next(f)); ) words.push(...JSON.parse(str(r)));
  };
  try {
    for (let off = 0; off < pcm.length; off += 80000) {
      const chunk = pcm.subarray(off, off + 80000),
        p = ex.tinyasr_alloc(chunk.length * 4);
      new Float32Array(ex.memory.buffer, p, chunk.length).set(chunk);
      ex.tinyasr_file_push(f, p, chunk.length);
      ex.tinyasr_dealloc(p, chunk.length * 4);
      drain();
    }
    ex.tinyasr_file_finish(f);
    drain();
  } finally {
    ex.tinyasr_file_free(f);
  }
  return words;
}

let queue = Promise.resolve();
onmessage = (e) => {
  const { id, pcm, lang } = e.data;
  queue = queue.then(async () => {
    try {
      await init();
      const words = recognize(pcm, lang);
      postMessage(
        e.data.timed
          ? { id, words }
          : {
              id,
              text: words
                .map((w) => w.text)
                .join(' ')
                .trim(),
            }
      );
    } catch (err) {
      postMessage({
        id,
        error: String((err && err.message) || err),
        fatal: err instanceof WebAssembly.RuntimeError,
      });
    }
  });
};
