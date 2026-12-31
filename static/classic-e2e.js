// ========================================
// E2E-ШИФРОВАНИЕ (ECDH P-256 + AES-256-GCM)
// ========================================
const e2eSessions = {}; // chatId -> { status: 'pending'|'active', keyPair?, aesKey? }
const e2ePendingIncoming = {}; // chatId -> true, пока показан confirm() на входящий запрос
const e2eProcessedHandshakeIds = new Set(); // id сообщений с уже обработанным handshake-payload

const E2E_HS_START = '\u2063\u2063\u2063\u2063'; // invisible separator x4 — начало служебных данных
const E2E_HS_END = '\u2064\u2064\u2064\u2064'; // invisible plus x4 — конец служебных данных
const E2E_MSG_PREFIX = '⛨E2E:';

function e2eBytesToBase64(bytes) {
    let bin = '';
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return btoa(bin);
}
function e2eBase64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}

// Кодируем произвольные байты невидимыми символами (ZWSP/ZWNJ = биты 0/1)
function e2eBytesToInvisible(bytes) {
    let out = '';
    for (const b of bytes) {
        for (let i = 7; i >= 0; i--) {
            out += (b >> i) & 1 ? '\u200C' : '\u200B';
        }
    }
    return out;
}
function e2eInvisibleToBytes(str) {
    const bytes = [];
    for (let i = 0; i + 8 <= str.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++) {
            byte = (byte << 1) | (str[i + j] === '\u200C' ? 1 : 0);
        }
        bytes.push(byte);
    }
    return new Uint8Array(bytes);
}

// Прячем служебный JSON (запрос/подтверждение шифрования) в конец видимого текста
function e2eEmbedPayload(visibleText, payloadObj) {
    const bytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    return visibleText + E2E_HS_START + e2eBytesToInvisible(bytes) + E2E_HS_END;
}
function e2eExtractPayload(text) {
    if (!text) return null;
    const si = text.indexOf(E2E_HS_START);
    const ei = text.indexOf(E2E_HS_END);
    if (si === -1 || ei === -1 || ei <= si) return null;
    try {
        const bytes = e2eInvisibleToBytes(text.slice(si + E2E_HS_START.length, ei));
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
        return null;
    }
}
function e2eStripPayload(text) {
    const si = text.indexOf(E2E_HS_START);
    const ei = text.indexOf(E2E_HS_END);
    if (si === -1 || ei === -1) return text;
    return (text.slice(0, si) + text.slice(ei + E2E_HS_END.length)).trim();
}

// --- Персистентность активных сессий (localStorage) ---
function e2eLoadPersisted() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_e2e') || '{}');
    } catch (e) {
        return {};
    }
}
function e2eSavePersistedMap(map) {
    localStorage.setItem('maxclient_e2e', JSON.stringify(map));
}
async function e2ePersistActive(chatId, aesKey) {
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', aesKey));
    const map = e2eLoadPersisted();
    map[chatId] = { status: 'active', k: e2eBytesToBase64(raw), t: Date.now() };
    e2eSavePersistedMap(map);
    e2eBridgePush(chatId, map[chatId]);
}
async function e2eRestoreForChat(chatId) {
    const entry = e2eLoadPersisted()[chatId];
    if (entry && entry.status === 'active' && entry.k) {
        try {
            const aesKey = await crypto.subtle.importKey(
                'raw',
                e2eBase64ToBytes(entry.k),
                { name: 'AES-GCM', length: 256 },
                true,
                ['encrypt', 'decrypt']
            );
            e2eSessions[chatId] = { status: 'active', aesKey };
            return 'active';
        } catch (e) {
            /* повреждённый ключ — сбрасываем */
        }
    }
    delete e2eSessions[chatId];
    return 'none';
}

// --- Общие ключи с /tg/ через bridge (/api/e2e-keys) ---
function e2eBridgePush(chatId, entry) {
    try {
        fetch('/api/e2e-keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: String(chatId), entry }),
        }).catch(() => {});
    } catch (e) {
        /* bridge недоступен — остаются локальные ключи */
    }
}
async function e2eBridgePull() {
    try {
        const r = await fetch('/api/e2e-keys');
        const remote = (await r.json()).keys || {};
        const local = e2eLoadPersisted();
        let changed = false;
        for (const [cid, b] of Object.entries(remote)) {
            const l = local[cid];
            if (b.status === 'active' && b.k) {
                if (!l || (l.k !== b.k && (b.t || 0) > (l.t || 0))) {
                    local[cid] = { status: 'active', k: b.k, t: b.t || 0 };
                    delete e2eSessions[cid];
                    changed = true;
                }
            } else if (b.status === 'off' && l && (b.t || 0) > (l.t || 0)) {
                delete local[cid];
                delete e2eSessions[cid];
                changed = true;
            }
        }
        if (changed) e2eSavePersistedMap(local);
        for (const [cid, l] of Object.entries(local)) {
            if (!remote[cid] && l.status === 'active' && l.k)
                e2eBridgePush(cid, { status: 'active', k: l.k, t: l.t || Date.now() });
        }
    } catch (e) {
        /* без bridge — работаем только с localStorage */
    }
}

// --- UI ---
function e2eSetUiStatus(chatId, status) {
    if (chatId !== currentChatId) return;
    const cb = document.getElementById('e2eCheckbox');
    const icon = document.getElementById('e2eStatusIcon');
    if (!cb || !icon) return;
    if (status === 'active') {
        cb.checked = true;
        cb.disabled = false;
        icon.innerHTML = window.icon('lock', 16);
        icon.title = 'Шифрование включено';
    } else if (status === 'pending') {
        cb.checked = true;
        cb.disabled = true;
        icon.innerHTML = window.icon('clock', 16);
        icon.title = 'Ожидание подтверждения...';
    } else {
        cb.checked = false;
        cb.disabled = false;
        icon.innerHTML = window.icon('unlock', 16);
        icon.title = 'Шифрование выключено';
    }
}

function onE2eCheckboxChange() {
    const cb = document.getElementById('e2eCheckbox');
    if (currentChatId == null) {
        cb.checked = false;
        return;
    }
    if (cb.checked) {
        e2eStartHandshake(currentChatId);
    } else {
        delete e2eSessions[currentChatId];
        const map = e2eLoadPersisted();
        delete map[currentChatId];
        e2eSavePersistedMap(map);
        e2eBridgePush(currentChatId, { status: 'off', t: Date.now() });
        e2eSetUiStatus(currentChatId, 'none');
        log('🔓 Шифрование выключено для чата ' + currentChatId, 'info');
    }
}

// --- Handshake ---
async function e2eStartHandshake(chatId) {
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
        'deriveKey',
    ]);
    e2eSessions[chatId] = { status: 'pending', keyPair };
    e2eSetUiStatus(chatId, 'pending');
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const text = e2eEmbedPayload('🔐 Запрос на включение шифрования', {
        t: 'req',
        k: e2eBytesToBase64(pubRaw),
    });
    send(64, { chatId, message: { text, cid: Date.now(), attaches: [] }, notify: true });
    log('🔐 Отправлен запрос на шифрование для чата ' + chatId, 'info');
}

async function e2eHandleHandshakePayload(chatId, payload) {
    if (!payload || !payload.t || !payload.k) return;
    let peerKey;
    try {
        peerKey = await crypto.subtle.importKey(
            'raw',
            e2eBase64ToBytes(payload.k),
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            []
        );
    } catch (e) {
        return;
    }

    if (payload.t === 'req') {
        // Не включаем шифрование молча — спрашиваем пользователя перед подтверждением
        if (e2ePendingIncoming[chatId]) return; // запрос уже показан, не дублируем
        e2ePendingIncoming[chatId] = true;
        const accepted = confirm('Собеседник хочет включить E2E-шифрование для этого чата. Принять?');
        delete e2ePendingIncoming[chatId];
        if (!accepted) {
            log('🔓 Запрос на шифрование отклонён для чата ' + chatId, 'info');
            return;
        }
        const keyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
            'deriveKey',
        ]);
        const aesKey = await crypto.subtle.deriveKey(
            { name: 'ECDH', public: peerKey },
            keyPair.privateKey,
            { name: 'AES-GCM', length: 256 },
            true,
            ['encrypt', 'decrypt']
        );
        e2eSessions[chatId] = { status: 'active', aesKey };
        await e2ePersistActive(chatId, aesKey);
        e2eSetUiStatus(chatId, 'active');
        const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
        const text = e2eEmbedPayload('🔐 Шифрование включено', { t: 'ack', k: e2eBytesToBase64(pubRaw) });
        send(64, { chatId, message: { text, cid: Date.now(), attaches: [] }, notify: true });
        log('🔒 Шифрование установлено для чата ' + chatId, 'success');
    } else if (payload.t === 'ack') {
        const session = e2eSessions[chatId];
        if (!session || session.status !== 'pending' || !session.keyPair) return;
        const aesKey = await crypto.subtle.deriveKey(
            { name: 'ECDH', public: peerKey },
            session.keyPair.privateKey,
            { name: 'AES-GCM', length: 256 },
            true,
            ['encrypt', 'decrypt']
        );
        e2eSessions[chatId] = { status: 'active', aesKey };
        await e2ePersistActive(chatId, aesKey);
        e2eSetUiStatus(chatId, 'active');
        log('🔒 Шифрование установлено для чата ' + chatId, 'success');
    }
}

// --- Шифрование/расшифровка текста сообщений ---
async function e2eEncryptText(aesKey, plaintext) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ctBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        aesKey,
        new TextEncoder().encode(plaintext)
    );
    const combined = new Uint8Array(iv.length + ctBuf.byteLength);
    combined.set(iv, 0);
    combined.set(new Uint8Array(ctBuf), iv.length);
    return E2E_MSG_PREFIX + e2eBytesToBase64(combined);
}
async function e2eDecryptText(aesKey, encoded) {
    const raw = e2eBase64ToBytes(encoded.slice(E2E_MSG_PREFIX.length));
    const iv = raw.slice(0, 12);
    const ct = raw.slice(12);
    const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
    return new TextDecoder().decode(ptBuf);
}

// Обрабатывает одно входящее сообщение: расшифровывает, либо ловит handshake-payload
async function e2ePreprocessMessage(m, chatId) {
    if (!m || typeof m.text !== 'string') return;
    if (m.text.startsWith(E2E_MSG_PREFIX)) {
        const session = e2eSessions[chatId];
        if (session && session.status === 'active') {
            try {
                m.__e2e = { encrypted: true, ok: true, text: await e2eDecryptText(session.aesKey, m.text) };
            } catch (e) {
                m.__e2e = { encrypted: true, ok: false };
            }
        } else {
            m.__e2e = { encrypted: true, ok: false };
        }
        return;
    }
    const hs = e2eExtractPayload(m.text);
    if (hs) {
        m.text = e2eStripPayload(m.text);
        // Пока не знаем свой ID (профиль ещё не подгрузился/переподключение) —
        // невозможно достоверно отличить своё сообщение от чужого, поэтому
        // ничего не показываем — иначе можно словить ложный confirm() на
        // собственный же запрос.
        if (selfId == null) return;
        // Это наше собственное сообщение (мы сами отправили req/ack) —
        // не запрашивать подтверждение у самих себя. Сравниваем через
        // String(), т.к. sender иногда приходит в другом типе, чем selfId.
        if (String(m.sender) === String(selfId)) return;
        // Один и тот же handshake (например, при повторном открытии чата
        // и повторной загрузке той же истории) не должен обрабатываться
        // заново — иначе confirm() всплывал бы каждый раз.
        const msgKey = String(chatId) + ':' + String(m.id);
        if (e2eProcessedHandshakeIds.has(msgKey)) return;
        e2eProcessedHandshakeIds.add(msgKey);
        e2eHandleHandshakePayload(chatId, hs); // не блокируем рендер
    }
}
async function e2ePreprocessMessages(messages, chatId) {
    for (const m of messages) await e2ePreprocessMessage(m, chatId);
}
