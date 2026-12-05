import { startRelay, loadAdapter } from './harness.mjs';
import { makeWorld, maxServer } from './fixtures.mjs';

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const inputPeer = key => key[0] === 'u' ? { _: 'inputPeerUser', user_id: +key.slice(1), access_hash: '1' } : { _: 'inputPeerChat', chat_id: +key.slice(1) };

export async function env(w) {
  const world = makeWorld();
  const relay = await startRelay(maxServer(world));
  const a = loadAdapter(w, relay.port);
  const dialogs = await a.call('messages.getDialogs', { limit: 100 });
  const E = {
    world, relay, a, dialogs,
    call: (m, p) => a.call(m, p),
    history: async key => (await a.call('messages.getHistory', { peer: inputPeer(key), limit: 100 })).messages,
    ops: op => relay.log.filter(x => x.opcode === op),
    close: () => { try { a.mx.ws && a.mx.ws.close(); } catch {} relay.close(); },
    key: { alice: 'u2001', bob: 'u2002', group: 'c4001', family: 'c4002', news: 'c5001', mine: 'c5002' },
  };
  return E;
}
