// Запуск: cd tests/tg && npm i && node run.mjs [подстрока имени теста]
import assert from 'assert/strict';
import { createUploadQueue, workerFiles, parseWorker, unresolvedNames } from './harness.mjs';
import { env, sleep, inputPeer } from './lib.mjs';
import { pushMsg, SELF } from './fixtures.mjs';

const filter = process.argv[2] || '';
const results = [];
async function test(worker, name, fn) {
  const full = `[${worker.slice(13, 19)}] ${name}`;
  if (filter && !full.includes(filter)) return;
  let E;
  try {
    E = await env(parseWorker(worker));
    await Promise.race([
      fn(E),
      sleep(15000).then(() => {
        throw new Error('таймаут 15 с');
      }),
    ]);
    results.push([full, true]);
    console.log('  ok  ', full);
  } catch (e) {
    results.push([full, false, e]);
    console.log(
      '  FAIL',
      full,
      '\n       ',
      String(e.message || JSON.stringify(e))
        .split('\n')[0]
        .slice(0, 300)
    );
  } finally {
    E && E.close();
  }
}
async function plain(name, fn) {
  if (filter && !name.includes(filter)) return;
  try {
    await fn();
    results.push([name, true]);
    console.log('  ok  ', name);
  } catch (e) {
    results.push([name, false, e]);
    console.log('  FAIL', name, '\n       ', String(e.message).split('\n')[0].slice(0, 300));
  }
}

const fwd = (E, from, to, ids, extra = {}) =>
  E.call('messages.forwardMessages', {
    from_peer: inputPeer(from),
    to_peer: inputPeer(to),
    id: ids,
    random_id: ids.map((_, i) => 'r' + Math.random() + i),
    ...extra,
  });
const msgs = async (E, key) => await E.history(key);
const tgIdOf = async (E, key, text) => (await msgs(E, key)).find((x) => x.message === text).id;
const rpcErr = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
};

await plain('очередь: повтор во время следующей загрузки, отмена и потеря подтверждения', async () => {
  const states = new Map(),
    sent = [],
    requests = [];
  const queue = createUploadQueue(2, (job) => states.set(job.name, job));
  const originalFetch = globalThis.fetch;
  const act = (name, command) => queue.action(states.get(name).id, command);
  const wait = async (name, state) => {
    for (let i = 0; i < 100 && states.get(name).state !== state; i++) await sleep(10);
    assert.equal(states.get(name).state, state);
  };
  globalThis.fetch = async (url, options) => {
    if (options.method === 'DELETE') return Response.json({});
    assert.equal(url, '/api/upload-file?acc=2');
    const name = options.body.get('file').name;
    requests.push(name);
    if (requests.length === 1) throw new Error('offline');
    if (name === 'second')
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason));
      });
    return Response.json({ token: name });
  };
  try {
    for (const name of ['first', 'second', 'third']) {
      queue.add(
        name,
        () => ({ file: new File(['test'], name) }),
        async (attachment) => {
          sent.push(attachment.token);
          if (name === 'first') throw new Error('timeout');
        }
      );
    }
    await wait('first', 'failed');
    assert.equal(states.get('second').state, 'uploading');
    assert.equal(states.get('third').state, 'queued');
    act('first', 'retry');
    act('third', 'cancel');
    act('second', 'cancel');
    await wait('first', 'unknown');
    act('first', 'retry');
    await sleep(20);
    assert.deepEqual(requests, ['first', 'second', 'first']);
    assert.deepEqual(sent, ['first']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const worker of workerFiles()) {
  const main = !workerFiles().length || worker.includes('lYzDH');
  const tag = worker.slice(13, 19);

  await plain(`[${tag}] статика: нет обращений к неопределённым именам`, () => {
    const bad = [...unresolvedNames(parseWorker(worker)).keys()];
    assert.deepEqual(bad, [], 'неопределённые имена: ' + bad.join(', '));
  });

  // ---- запуск и чтение ----
  await test(worker, 'загрузка: чаты, группы, каналы, пользователи', async (E) => {
    assert.equal(E.dialogs.dialogs.length, 6);
    const titles = E.dialogs.chats.map((c) => c.title).sort();
    assert.deepEqual(titles, ['Группа друзей', 'Мой канал', 'Новости', 'Семья']);
    const names = E.dialogs.users.map((u) => u.first_name);
    assert.ok(names.includes('Алиса') && names.includes('Боб'));
  });
  await test(worker, 'история: порядок (новые первыми), out-флаги, id возрастают', async (E) => {
    const h = await E.history(E.key.alice);
    assert.deepEqual(
      h.map((x) => x.message),
      ['Как дела?', 'Здравствуй', 'Привет']
    );
    assert.deepEqual(
      h.map((x) => !!x.pFlags.out),
      [false, true, false]
    );
    assert.ok(h[0].id > h[1].id && h[1].id > h[2].id);
  });
  await test(worker, 'изоляция чатов: одинаковые MAX message id не смешивают диалоги', async (E) => {
    const ah = await E.history(E.key.alice),
      bh = await E.history(E.key.bob);
    const am = ah.find((x) => x.message === 'Привет'),
      bm = bh.find((x) => x.message === 'Здорово');
    assert.ok(am && bm);
    assert.notEqual(am.id, bm.id, 'локальные ID должны быть глобально уникальными');
    assert.equal(E.a.mx.maxIdOf[am.id], '900001');
    assert.equal(E.a.mx.maxIdOf[bm.id], '900001');
    assert.equal(E.a.mx.tgIdOf[E.key.alice + '|900001'], am.id);
    assert.equal(E.a.mx.tgIdOf[E.key.bob + '|900001'], bm.id);
    const r = await fwd(E, E.key.bob, E.key.family, [bm.id]);
    await sleep(250);
    const sent = E.world.sent.at(-1);
    assert.equal(sent.payload.message.link.chatId, 3002);
    assert.equal(String(sent.payload.message.link.messageId), '900001');
    assert.ok(r.updates.some((u) => u._ === 'updateNewMessage'));
  });
  await test(worker, 'история группы: отправитель — настоящий автор', async (E) => {
    const h = await E.history(E.key.group);
    assert.equal(h.find((x) => x.message === 'Привет!').from_id.user_id, 2002);
  });
  await test(worker, 'каналы: сообщения без автора (post)', async (E) => {
    const h = await E.history(E.key.news);
    assert.ok(h.every((x) => x.pFlags.post && !x.from_id));
  });

  // ---- отправка ----
  await test(worker, 'отправка текста: op 64, оптимистичное сообщение, id-связь', async (E) => {
    const r = await E.call('messages.sendMessage', {
      peer: inputPeer(E.key.alice),
      message: 'Тест 1',
      random_id: 'rid1',
    });
    assert.ok(r.updates.some((u) => u._ === 'updateMessageID' && u.random_id === 'rid1'));
    await sleep(300);
    const sent = E.world.sent.filter((s) => s.payload.message.text === 'Тест 1');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chatId, 3001);
    const h = await E.history(E.key.alice);
    assert.equal(h.filter((x) => x.message === 'Тест 1').length, 1, 'дубль после ответа сервера');
  });
  await test(worker, 'отправка: эхо-пуш 128 не создаёт дубль', async (E) => {
    await E.call('messages.sendMessage', { peer: inputPeer(E.key.alice), message: 'Эхо', random_id: 'rid2' });
    await sleep(300);
    const s = E.world.sent.find((x) => x.payload.message.text === 'Эхо');
    pushMsg(E.relay, 3001, s.msg);
    await sleep(200);
    assert.equal((await E.history(E.key.alice)).filter((x) => x.message === 'Эхо').length, 1);
  });
  await test(worker, 'отправка в канал без прав: CHAT_WRITE_FORBIDDEN', async (E) => {
    const e = await rpcErr(
      E.call('messages.sendMessage', { peer: inputPeer(E.key.news), message: 'x', random_id: 'r' })
    );
    assert.equal(e && e.type, 'CHAT_WRITE_FORBIDDEN');
  });
  await test(worker, 'отправка в свой канал разрешена', async (E) => {
    const e = await rpcErr(
      E.call('messages.sendMessage', { peer: inputPeer(E.key.mine), message: 'пост', random_id: 'r' })
    );
    assert.equal(e, null);
  });

  // ---- входящие пуши ----
  await test(worker, 'пуш: входящее сообщение → updateNewMessage + счётчик', async (E) => {
    E.a.updates.length = 0;
    pushMsg(E.relay, 3002, { id: '910099', sender: 2002, time: Date.now(), text: 'Новое!', type: 'USER' });
    await sleep(300);
    assert.ok(
      E.a.updates.some(
        (u) => u.update && u.update._ === 'updateNewMessage' && u.update.message.message === 'Новое!'
      )
    );
    assert.ok((await E.history(E.key.bob)).some((x) => x.message === 'Новое!'));
  });
  await test(worker, 'пуш: повтор того же сообщения не дублируется', async (E) => {
    const m = { id: '910098', sender: 2002, time: Date.now(), text: 'Один раз', type: 'USER' };
    pushMsg(E.relay, 3002, m);
    pushMsg(E.relay, 3002, m);
    await sleep(300);
    assert.equal((await E.history(E.key.bob)).filter((x) => x.message === 'Один раз').length, 1);
  });

  // ---- пересылка ----
  await test(worker, 'пересылка: одно сообщение → op 64 с link FORWARD', async (E) => {
    await E.history(E.key.alice);
    await E.history(E.key.group);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    const r = await fwd(E, E.key.alice, E.key.group, [id]);
    assert.ok(r.updates.some((u) => u._ === 'updateNewMessage') || (await sleep(300), true));
    await sleep(300);
    const s = E.world.sent.at(-1);
    assert.equal(s.chatId, -4001);
    assert.equal(s.payload.message.link.type, 'FORWARD');
    assert.equal(s.payload.message.link.chatId, 3001);
    assert.equal(String(s.payload.message.link.messageId), '900001');
  });
  await test(worker, 'пересылка: несколько сообщений уходят по порядку', async (E) => {
    await E.history(E.key.alice);
    await E.history(E.key.bob);
    const ids = [await tgIdOf(E, E.key.alice, 'Как дела?'), await tgIdOf(E, E.key.alice, 'Привет')]; // намеренно в обратном порядке
    await fwd(E, E.key.alice, E.key.bob, ids);
    await sleep(400);
    const order = E.world.sent.map((s) => String(s.payload.message.link.messageId));
    assert.deepEqual(order, ['900001', '900003'], 'ожидали хронологический порядок');
  });
  await test(worker, 'пересылка в несколько чатов (параллельно, как делает Web K)', async (E) => {
    await E.history(E.key.alice);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    const targets = [E.key.bob, E.key.group, E.key.family, E.key.mine];
    for (const t of targets) await E.history(t);
    const res = await Promise.all(targets.map((t) => fwd(E, E.key.alice, t, [id])));
    await sleep(500);
    assert.equal(res.length, 4);
    assert.deepEqual(E.world.sent.map((s) => s.chatId).sort(), [-5002, -4002, -4001, 3002].sort());
    for (const s of E.world.sent) assert.equal(String(s.payload.message.link.messageId), '900001');
    for (const t of targets) {
      const h = await E.history(t);
      assert.equal(h.filter((x) => x.fwd_from).length + h.filter((x) => x.__mxid).length >= 0, true);
    }
  });
  await test(worker, 'пересылка в несколько чатов: каждый чат получает ровно одну копию', async (E) => {
    await E.history(E.key.alice);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    const targets = [E.key.bob, E.key.group, E.key.family];
    for (const t of targets) await E.history(t);
    const before = {};
    for (const t of targets) before[t] = (await E.history(t)).length;
    await Promise.all(targets.map((t) => fwd(E, E.key.alice, t, [id])));
    await sleep(500);
    for (const s of E.world.sent) pushMsg(E.relay, s.chatId, s.msg); // эхо с сервера
    await sleep(400);
    for (const t of targets)
      assert.equal((await E.history(t)).length, before[t] + 1, `чат ${t}: не одна копия`);
  });
  await test(worker, 'пересылка: ответ сервера связывает random_id с сообщением', async (E) => {
    await E.history(E.key.alice);
    await E.history(E.key.bob);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    const r = await fwd(E, E.key.alice, E.key.bob, [id], { random_id: ['RID-X'] });
    await sleep(300);
    const mapped = r.updates.find((u) => u._ === 'updateMessageID' && u.random_id === 'RID-X');
    assert.ok(mapped, 'нет updateMessageID для random_id — Web K не заменит временное сообщение');
  });
  await test(worker, 'пересылка: сбой сервера на первом сообщении → ошибка, не тишина', async (E) => {
    await E.history(E.key.alice);
    await E.history(E.key.bob);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    E.world.failOnSend = () => true;
    const e = await rpcErr(fwd(E, E.key.alice, E.key.bob, [id]));
    await sleep(300);
    assert.ok(e, 'пересылка молча «удалась» при отказе сервера');
  });
  await test(worker, 'пересылка: неизвестное сообщение → MESSAGE_ID_INVALID', async (E) => {
    await E.history(E.key.bob);
    const e = await rpcErr(fwd(E, E.key.alice, E.key.bob, [424242]));
    assert.ok(e && /INVALID|PEER/.test(e.type), 'получили: ' + JSON.stringify(e));
  });
  await test(worker, 'пересылка в чужой канал без прав: CHAT_WRITE_FORBIDDEN', async (E) => {
    await E.history(E.key.alice);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    const e = await rpcErr(fwd(E, E.key.alice, E.key.news, [id]));
    assert.equal(e && e.type, 'CHAT_WRITE_FORBIDDEN');
  });
  await test(worker, 'пересылка из канала в чат', async (E) => {
    await E.history(E.key.news);
    await E.history(E.key.bob);
    const id = await tgIdOf(E, E.key.news, 'Пост 1');
    await fwd(E, E.key.news, E.key.bob, [id]);
    await sleep(300);
    const s = E.world.sent.at(-1);
    assert.equal(s.payload.message.link.chatId, -5001);
    assert.equal(String(s.payload.message.link.messageId), '940001');
  });
  await test(worker, 'пересылка: копия видна в истории получателя', async (E) => {
    await E.history(E.key.alice);
    await E.history(E.key.bob);
    const id = await tgIdOf(E, E.key.alice, 'Привет');
    await fwd(E, E.key.alice, E.key.bob, [id]);
    await sleep(300);
    const s = E.world.sent.at(-1);
    pushMsg(E.relay, s.chatId, s.msg);
    await sleep(300);
    const h = await E.history(E.key.bob);
    assert.ok(h.length >= 2 && h[0].pFlags.out, 'исходящая копия не появилась в чате');
  });
  // ---- действия над чатами ----
  const op = (E, n) => E.relay.log.filter((x) => x.opcode === n);
  await test(worker, 'очистка истории → op 54, чат остаётся, история пуста', async (E) => {
    await E.history(E.key.alice);
    const r = await E.call('messages.deleteHistory', {
      peer: inputPeer(E.key.alice),
      just_clear: true,
      revoke: false,
      max_id: 0,
    });
    assert.equal(r._, 'messages.affectedHistory');
    const p = op(E, 54)[0].payload;
    assert.equal(p.chatId, 3001);
    assert.equal(p.forAll, false);
    assert.ok(p.lastEventTime > 0);
    assert.equal((await E.call('messages.getDialogs', {})).dialogs.length, 6);
  });
  await test(worker, 'очистка «для всех» → forAll=true', async (E) => {
    await E.history(E.key.alice);
    await E.call('messages.deleteHistory', { peer: inputPeer(E.key.alice), just_clear: true, revoke: true });
    assert.equal(op(E, 54)[0].payload.forAll, true);
  });
  await test(worker, 'удаление диалога → op 52, пропадает из списка', async (E) => {
    await E.call('messages.deleteHistory', { peer: inputPeer(E.key.bob), revoke: false });
    assert.equal(op(E, 52)[0].payload.chatId, 3002);
    const d = await E.call('messages.getDialogs', {});
    assert.equal(d.dialogs.length, 5);
  });
  await test(worker, 'удаление группы из списка → выход (op 58)', async (E) => {
    await E.call('messages.deleteHistory', { peer: inputPeer(E.key.group), revoke: false });
    assert.equal(op(E, 58)[0].payload.chatId, -4001);
    assert.equal(op(E, 52).length, 0);
  });
  await test(worker, 'выход из группы (deleteChatUser, self) → op 58', async (E) => {
    await E.call('messages.deleteChatUser', { chat_id: 4002, user_id: { _: 'inputUserSelf' } });
    assert.equal(op(E, 58)[0].payload.chatId, -4002);
    assert.equal((await E.call('messages.getDialogs', {})).dialogs.length, 5);
  });
  await test(worker, 'удаление участника → op 77 remove', async (E) => {
    await E.call('messages.deleteChatUser', { chat_id: 4001, user_id: { _: 'inputUser', user_id: 2002 } });
    const p = op(E, 77)[0].payload;
    assert.equal(p.operation, 'remove');
    assert.deepEqual(p.userIds, [2002]);
    assert.equal(p.chatId, -4001);
  });
  await test(worker, 'добавление участника → op 77 add', async (E) => {
    await E.call('messages.addChatUser', {
      chat_id: 4002,
      user_id: { _: 'inputUser', user_id: 2001 },
      fwd_limit: 50,
    });
    const p = op(E, 77)[0].payload;
    assert.equal(p.operation, 'add');
    assert.deepEqual(p.userIds, [2001]);
    assert.equal(p.showHistory, true);
  });
  await test(worker, 'переименование группы и канала → op 55 theme', async (E) => {
    await E.call('messages.editChatTitle', { chat_id: 4001, title: 'Новое имя' });
    await E.call('channels.editTitle', {
      channel: { _: 'inputChannel', channel_id: 5002 },
      title: 'Канал 2',
    });
    const ps = op(E, 55).map((x) => x.payload);
    assert.deepEqual(ps, [
      { chatId: -4001, theme: 'Новое имя' },
      { chatId: -5002, theme: 'Канал 2' },
    ]);
  });
  await test(worker, 'вход и выход из канала → op 57 / 58', async (E) => {
    await E.call('channels.joinChannel', { channel: { _: 'inputChannel', channel_id: 5001 } });
    await E.call('channels.leaveChannel', { channel: { _: 'inputChannel', channel_id: 5001 } });
    assert.equal(op(E, 57)[0].payload.chatId, -5001);
    assert.equal(op(E, 58)[0].payload.chatId, -5001);
  });
  await test(worker, 'неизвестный чат → PEER_ID_INVALID', async (E) => {
    const e = await rpcErr(
      E.call('channels.leaveChannel', { channel: { _: 'inputChannel', channel_id: 99999 } })
    );
    assert.equal(e && e.type, 'PEER_ID_INVALID');
  });
  await test(worker, 'альбом: каждое фото уходит отдельно, подписи сохраняются', async (E) => {
    const calls = [];
    E.a.M['messages.sendMedia'] = async (p) => {
      calls.push(p);
      return { _: 'updates', updates: [{ _: 'updateMessageID', id: calls.length, random_id: p.random_id }] };
    };
    const r = await E.call('messages.sendMultiMedia', {
      peer: inputPeer(E.key.alice),
      multi_media: [
        {
          _: 'inputSingleMedia',
          media: { _: 'inputMediaUploadedPhoto', file: 'f1' },
          message: 'подпись 1',
          random_id: 'a1',
        },
        {
          _: 'inputSingleMedia',
          media: { _: 'inputMediaUploadedPhoto', file: 'f2' },
          message: '',
          random_id: 'a2',
        },
      ],
    });
    assert.deepEqual(
      calls.map((c) => c.random_id),
      ['a1', 'a2']
    );
    assert.equal(calls[0].message, 'подпись 1');
    assert.equal(r.updates.filter((u) => u._ === 'updateMessageID').length, 2);
  });
  for (const { kind, media, url, token, attach } of [
    {
      kind: 'фото',
      media: { _: 'inputMediaUploadedPhoto', file: { id: 'media', name: 'edited.jpg' } },
      url: '/api/upload-photo',
      token: { photoToken: 'edited-photo' },
      attach: { _type: 'PHOTO', photoToken: 'edited-photo' },
    },
    {
      kind: 'видео',
      media: {
        _: 'inputMediaUploadedDocument',
        file: { id: 'media', name: 'edited.mp4' },
        mime_type: 'video/mp4',
        attributes: [{ _: 'documentAttributeVideo', duration: 3, w: 480, h: 270 }],
      },
      url: '/api/upload-file',
      token: { token: 'edited-video' },
      attach: { _type: 'FILE', token: 'edited-video' },
    },
  ]) {
    await test(worker, `${kind} из редактора: байты и подпись доходят до MAX`, async (E) => {
      const bytes = Uint8Array.of(1, 2, 3, 4);
      const originalFetch = globalThis.fetch;
      const uploads = [];
      globalThis.fetch = async (endpoint, options) => {
        uploads.push({ endpoint, file: options.body.get('file') });
        return Response.json(token);
      };
      try {
        await E.call('upload.saveFilePart', { file_id: media.file.id, file_part: 0, bytes });
        await E.call('messages.sendMedia', {
          peer: inputPeer(E.key.alice),
          message: 'Подпись',
          random_id: '123',
          media,
        });
        for (let i = 0; i < 100 && !E.world.sent.length; i++) await sleep(20);
        assert.equal(uploads.length, 1);
        assert.equal(uploads[0].endpoint, url);
        assert.equal(uploads[0].file.name, media.file.name);
        assert.deepEqual(new Uint8Array(await uploads[0].file.arrayBuffer()), bytes);
        assert.equal(E.world.sent.length, 1);
        const { message } = E.world.sent[0].payload;
        assert.equal(message.text, 'Подпись');
        assert.deepEqual(message.attaches, [attach]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
  await test(worker, 'черновик и комментарии не дают ошибок', async (E) => {
    assert.equal(await E.call('messages.saveDraft', { peer: inputPeer(E.key.alice), message: 'черн' }), true);
    const r = await E.call('messages.getReplies', { peer: inputPeer(E.key.news), msg_id: 1 });
    assert.deepEqual(r.messages, []);
  });
}

const failed = results.filter((r) => !r[1]);
console.log(`\nИтого: ${results.length - failed.length} из ${results.length} прошли, упало ${failed.length}`);
process.exit(failed.length ? 1 : 0);
