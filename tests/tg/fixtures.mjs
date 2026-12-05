// Поддельный сервер MAX для стенда: хранит чаты и сообщения, отвечает на опкоды, которые использует адаптер.
export const SELF = 1000;
export const ALICE = 2001, BOB = 2002;
const T0 = Date.now() - 3600e3;

export const contacts = [
  { id: ALICE, names: [{ name: 'Алиса Иванова', firstName: 'Алиса', lastName: 'Иванова', type: 'ONEME' }], phone: 79990000001 },
  { id: BOB, names: [{ name: 'Боб Петров', firstName: 'Боб', lastName: 'Петров', type: 'ONEME' }], phone: 79990000002 },
];

const m = (id, sender, minutes, text, extra = {}) => ({ id: String(id), sender, time: T0 + minutes * 60e3, text, type: 'USER', ...extra });

export function makeWorld() {
  const chats = {
    3001: { id: 3001, type: 'DIALOG', participants: { [SELF]: 0, [ALICE]: 0 }, messages: [m(900001, ALICE, 1, 'Привет'), m(900002, SELF, 2, 'Здравствуй'), m(900003, ALICE, 3, 'Как дела?')] },
    3002: { id: 3002, type: 'DIALOG', participants: { [SELF]: 0, [BOB]: 0 }, messages: [m(910001, BOB, 1, 'Здорово')] },
    '-4001': { id: -4001, type: 'CHAT', title: 'Группа друзей', participants: { [SELF]: 0, [ALICE]: 0, [BOB]: 0 }, messages: [m(920001, ALICE, 1, 'Всем привет'), m(920002, BOB, 2, 'Привет!')] },
    '-4002': { id: -4002, type: 'CHAT', title: 'Семья', participants: { [SELF]: 0, [BOB]: 0 }, messages: [m(930001, BOB, 1, 'Ужин в 7')] },
    '-5001': { id: -5001, type: 'CHANNEL', title: 'Новости', participants: {}, owner: 777, adminParticipants: {}, messages: [m(940001, 0, 1, 'Пост 1'), m(940002, 0, 2, 'Пост 2')] },
    '-5002': { id: -5002, type: 'CHANNEL', title: 'Мой канал', participants: {}, owner: SELF, adminParticipants: {}, messages: [m(950001, 0, 1, 'Мой пост')] },
  };
  return { chats, nextId: 1000000, sent: [], failOnSend: null, delay: 0 };
}

const lastOf = c => c.messages[c.messages.length - 1];
const pub = c => {
  const { messages, ...rest } = c;
  return { ...rest, lastMessage: lastOf(c), newMessages: 0, lastEventTime: lastOf(c).time };
};

export function maxServer(world) {
  return async (op, p, ctx) => {
    if (world.delay) await new Promise(r => setTimeout(r, world.delay));
    switch (op) {
      case 19: return { profile: { contact: { id: SELF, names: [{ name: 'Я', firstName: 'Я', type: 'ONEME' }] } }, chats: Object.values(world.chats).map(pub), contacts, presence: {}, config: {} };
      case 32: return { contacts: contacts.filter(c => (p.contactIds || []).includes(c.id)) };
      case 35: return { presence: {} };
      case 48: return { chats: (p.chatIds || []).map(id => world.chats[id] && pub(world.chats[id])).filter(Boolean) };
      case 49: {
        const c = world.chats[p.chatId]; if (!c) return { __error: { error: 'chat.not.found' } };
        let list = c.messages.filter(x => x.time < (p.from || Infinity));
        return { messages: list.slice(-(p.backward || 30)) };
      }
      case 50: return {};
      case 64: {
        const c = world.chats[p.chatId]; if (!c) return { __error: { error: 'chat.not.found', localizedMessage: 'нет чата' } };
        const n = world.sent.length + 1;
        if (world.failOnSend && world.failOnSend(n, p)) return { __error: { error: 'forward.restricted', localizedMessage: 'нельзя' } };
        const link = p.message.link;
        let msg = { id: String(++world.nextId), sender: SELF, time: Date.now(), text: p.message.text || '', type: 'USER' };
        if (link && link.type === 'FORWARD') {
          const src = world.chats[link.chatId], orig = src && src.messages.find(x => x.id === String(link.messageId));
          if (!orig) return { __error: { error: 'message.not.found' } };
          msg.link = { type: 'FORWARD', chatId: link.chatId, message: { ...orig } };
        }
        c.messages.push(msg);
        world.sent.push({ chatId: p.chatId, payload: p, msg });
        return { message: msg, chatId: p.chatId };
      }
      case 66: return {};
      case 67: return {};
      default: return {};
    }
  };
}

// Входящий пуш «новое сообщение» (op 128)
export const pushMsg = (relay, chatId, msg) => relay.push(128, { chatId, message: msg });
