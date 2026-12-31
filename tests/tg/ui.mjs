import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Script, SourceTextModule } from 'node:vm';
import { TG_DIR } from './harness.mjs';

const read = (file) => fs.readFileSync(file, 'utf8');
const modules = new Map();

function load(file) {
  if (!modules.has(file)) {
    modules.set(file, new SourceTextModule(read(file), { identifier: file }));
  }
  return modules.get(file);
}

const html = read(path.join(TG_DIR, 'index.html'));
assert.match(html, /<script type="module" src="\.\/mx-ui\.js"><\/script>/);
const entry = load(path.join(TG_DIR, 'mx-ui.js'));
const resolveModule = (specifier, parent) => load(path.resolve(path.dirname(parent.identifier), specifier));
await entry.link(resolveModule);
// Редактор открывает Web K, а очередью управляют воркеры.
for (const name of fs
  .readdirSync(TG_DIR)
  .filter((name) => /^(index\.worker|buttonMenu)-.*\.js$/.test(name))) {
  const source = read(path.join(TG_DIR, name));
  const dependency = name.startsWith('buttonMenu-') ? 'mx-ui-video.js' : 'mx-ui-uploads.js';
  assert.ok(source.includes(`from "./${dependency}"`), name);
  const module = load(path.join(TG_DIR, dependency));
  if (module.status === 'unlinked') await module.link(resolveModule);
}
for (const name of fs.readdirSync(TG_DIR).filter((name) => /^mx-ui.*\.js$/.test(name))) {
  assert.ok(modules.has(path.join(TG_DIR, name)), name + ' не подключён к mx-ui.js');
}

// Страница и оба воркера должны загрузить одинаковые переводы после OTA.
for (const [prefix, source] of [
  ['lang-', 'ru.json'],
  ['langSign-', 'ru-sign.json'],
]) {
  const expected = JSON.parse(read(path.resolve(TG_DIR, '../../scripts/tg', source)));
  const names = fs.readdirSync(TG_DIR).filter((name) => name.startsWith(prefix) && name.endsWith('.js'));
  assert.equal(names.length, 2);
  for (const name of names) {
    const table = load(path.join(TG_DIR, name));
    if (table.status === 'unlinked') {
      await table.link(resolveModule);
    }
    await table.evaluate();
    assert.deepEqual(table.namespace.default, expected, name);
  }
  if (prefix === 'lang-') {
    assert.equal(expected['PreviewSender.SendPhoto'].few_value, 'Отправить %d фото');
    assert.equal(expected['MediaEditor.Tab.Crop'], 'Обрезка');
  }
}

const effects = load(path.join(TG_DIR, 'mx-ui-effects.js'));
await effects.evaluate();
assert.deepEqual(
  effects.namespace.groupWords([
    { text: 'Доброе', start: 0, end: 0.4 },
    { text: 'утро!', start: 0.4, end: 0.8 },
    { text: 'Привет.', start: 1.8, end: 2.2 },
  ]),
  [
    { text: 'Доброе утро!', start: 0, end: 1.05 },
    { text: 'Привет.', start: 1.8, end: 2.8 },
  ]
);

const download = load(path.join(TG_DIR, 'mx-ui-download.js'));
await download.evaluate();
const { saveAndroidBlob } = download.namespace;
const parts = [];
let complete = false;
let aborted = false;
const bytes = Buffer.alloc(800000, 42);
const archive = new Blob([bytes], { type: 'application/zip' });
globalThis.window = {
  AndroidDownload: {
    beginDownload(name, mime) {
      assert.equal(name, 'chat.zip');
      assert.equal(mime, 'application/zip');
      return 'token';
    },
    appendChunk(token, encoded) {
      assert.equal(token, 'token');
      parts.push(Buffer.from(encoded, 'base64'));
      return 'true';
    },
    finishDownload() {
      complete = true;
      return 'true';
    },
    abortDownload() {
      aborted = true;
    },
  },
};
try {
  await saveAndroidBlob(archive, 'chat.zip');
  assert.ok(complete && !aborted && parts.length > 1);
  assert.deepEqual(Buffer.concat(parts), bytes);
  complete = false;
  window.AndroidDownload.appendChunk = () => 'error: запись не удалась';
  await assert.rejects(saveAndroidBlob(archive, 'chat.zip'), /запись не удалась/);
  assert.ok(aborted && !complete);
} finally {
  delete globalThis.window;
}

const classic = path.dirname(TG_DIR);
const tags = [...read(path.join(classic, 'index.html')).matchAll(/<script src="(classic-[^"]+\.js)"/g)];
assert.equal(tags.at(-1)?.[1], 'classic-start.js');
const scripts = tags.map(([, file]) => read(path.join(classic, file)));
for (const code of scripts) new Script(code);
new Script(scripts.join('\n'));

// При отказе от серверного распознавания не отправляем идентификаторы сообщения.
const transcript = { style: {} };
const requests = [];
const voice = {
  document: {
    addEventListener() {},
    getElementById: (id) => (id.endsWith('_transcript') ? transcript : null),
  },
  window: { confirm: () => false },
  showTranscriptBox() {},
  fetch: async (url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ text: 'Результат' });
  },
};
new Script(read(path.join(classic, 'classic-transcribe.js'))).runInNewContext(voice);
const messageId = '90071992547409931';
await voice.transcribeVoiceMessage('voice', messageId, 42, 17);
await voice.transcribeVideoNote('note', messageId, 42, 18);
assert.equal(requests.length, 0);
voice.window.confirm = () => true;
await voice.transcribeVideoNote('note', messageId, 42, 18);
assert.deepEqual(requests, [{ chatId: 42, messageId, mediaId: 18 }]);
assert.equal(transcript.textContent, 'Результат');

const pages = [...scripts.at(-1).matchAll(/page: (\w+)/g)];
assert.ok(pages.length);
for (const [, fn] of pages) {
  assert.ok(
    scripts.slice(0, -1).some((code) => code.includes('function ' + fn + '(')),
    fn
  );
}
console.log(
  'UI modules linked:',
  modules.size,
  'Classic scripts:',
  scripts.length,
  'Settings pages:',
  pages.length
);
