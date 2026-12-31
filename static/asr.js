// Локальная расшифровка голосовых: mxAsr.transcribe(url) -> Promise<текст>.
// Декодирование здесь (в воркерах нет AudioContext), распознавание — в asr-worker.js.
(function () {
  let worker = null,
    seq = 0;
  const waiting = new Map();

  function reset(message) {
    if (worker) worker.terminate();
    worker = null;
    waiting.forEach((p) => p.reject(new Error(message)));
    waiting.clear();
  }

  function getWorker() {
    if (worker) return worker;
    worker = new Worker('/asr-worker.js');
    worker.onerror = () => reset('сбой воркера распознавания');
    worker.onmessage = (e) => {
      const { id, text, words, error, fatal } = e.data,
        p = waiting.get(id);
      waiting.delete(id);
      if (p) error ? p.reject(new Error(error)) : p.resolve(words ?? text);
      if (fatal) reset(error);
    };
    return worker;
  }

  async function decode(url) {
    const r = url instanceof Blob ? url : await fetch(url);
    if (r.ok === false) throw new Error('аудио: HTTP ' + r.status);
    const ctx = new OfflineAudioContext(1, 1, 16000); // decodeAudioData сам переведёт в 16 кГц
    const audio = await ctx.decodeAudioData(await r.arrayBuffer());
    const pcm = audio.getChannelData(0).slice();
    for (let c = 1; c < audio.numberOfChannels; c++) {
      audio.getChannelData(c).forEach((v, i) => {
        pcm[i] += v;
      });
    }
    if (audio.numberOfChannels > 1)
      pcm.forEach((v, i) => {
        pcm[i] = v / audio.numberOfChannels;
      });
    return pcm;
  }

  async function transcribe(url, lang, timed = false) {
    const pcm = await decode(url);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      getWorker().postMessage({ id, pcm, lang: lang || 'ru', timed }, [pcm.buffer]);
    });
  }
  window.mxAsr = { transcribe, words: (file) => transcribe(file, 'ru', true) };

  // Интерфейс /tg/ просит расшифровку из своего воркера. Web Locks — чтобы из нескольких вкладок отвечала одна.
  const bc = new BroadcastChannel('mx-asr');
  bc.onmessage = (e) => {
    const d = e.data;
    if (!d || d.t !== 'req') return;
    const run = async () => {
      bc.postMessage({ t: 'ack', id: d.id });
      try {
        bc.postMessage({ t: 'res', id: d.id, text: await transcribe(d.url) });
      } catch (err) {
        bc.postMessage({ t: 'res', id: d.id, error: String((err && err.message) || err) });
      }
      await new Promise((ok) => setTimeout(ok, 500));
    };
    if (navigator.locks) navigator.locks.request('mx-asr-' + d.id, { ifAvailable: true }, (l) => l && run());
    else run();
  };
})();
