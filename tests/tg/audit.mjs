// Аудит: какие методы Telegram API вызывает Web K и какие из них адаптер не умеет (→ MOCK_UNSUPPORTED в интерфейсе)
import fs from 'fs'; import path from 'path';
import { TG_DIR, parseWorker, loadAdapter, startRelay } from './harness.mjs';
const w = parseWorker('index.worker-lYzDH-5X.js');
const relay = await startRelay(async () => ({}));
const a = loadAdapter(w, relay.port);
const handled = new Set([...Object.keys(a.M), ...Object.keys(a.T), 'upload.getFile']);
const called = new Map();
const re = /(?:invokeApi(?:Single|Cacheable|After|Hashable|SingleProcess)?|invokeApiHashable)\(\s*[`'"]([a-z]+\.[A-Za-z]+)[`'"]|method:\s*[`'"]([a-z]+\.[A-Za-z]+)[`'"]/g;
for (const f of fs.readdirSync(TG_DIR).filter(f => f.endsWith('.js') && !f.startsWith('index.worker'))) {
  const s = fs.readFileSync(path.join(TG_DIR, f), 'utf8');
  for (const m of s.matchAll(re)) { const n = m[1] || m[2]; (called.get(n) || called.set(n, new Set()).get(n)).add(f.replace(/-[\w-]{8}\.js$/, '')); }
}
const wsrc = w.src; for (const m of wsrc.matchAll(re)) { const n = m[1] || m[2]; (called.get(n) || called.set(n, new Set()).get(n)).add('worker'); }
const miss = [...called.keys()].filter(n => !handled.has(n)).sort();
const interesting = /^(messages\.(forward|send|edit|delete|react|read|get(History|Dialogs|Messages|Replies|Unread)|save|pin|search|translate|report)|contacts\.(add|delete|block|search|resolve)|channels\.(join|leave|edit|delete|create|get)|users\.|account\.(update|set))/;
console.log(`вызывается Web K: ${called.size}, обрабатывается адаптером: ${[...called.keys()].filter(n => handled.has(n)).length}, не обрабатывается: ${miss.length}`);
console.log('\nНе обработаны, заметные для пользователя:');
for (const n of miss.filter(n => interesting.test(n))) console.log('  ', n.padEnd(38), [...called.get(n)].slice(0, 3).join(', '));
const core = ['messages.sendMessage','messages.sendMedia','messages.sendMultiMedia','messages.forwardMessages','messages.editMessage','messages.deleteMessages',
  'messages.readHistory','messages.getHistory','messages.getDialogs','messages.search','messages.sendReaction','messages.getMessagesReactions','messages.getMessageReactionsList',
  'messages.sendVote','messages.updatePinnedMessage','messages.toggleDialogPin','messages.saveDraft','messages.getReplies','messages.deleteHistory','messages.sendScheduledMessages',
  'messages.getWebPagePreview','messages.createChat','messages.editChatTitle','messages.addChatUser','messages.deleteChatUser','messages.exportChatInvite',
  'channels.createChannel','channels.joinChannel','channels.leaveChannel','channels.getParticipants','channels.editTitle','contacts.addContact','contacts.deleteContacts','contacts.block','contacts.unblock',
  'account.updateProfile','account.updateNotifySettings','account.updateUsername','upload.getFile','upload.saveFilePart','messages.setTyping','messages.getSavedGifs','messages.getStickerSet'];
console.log('\nКлючевые действия (✓ обработано, ✗ нет → ошибка в интерфейсе):');
for (const n of core) console.log('  ', handled.has(n) ? '✓' : '✗', n);
relay.close(); process.exit(0);
