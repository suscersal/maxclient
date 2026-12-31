// ============ ЗВОНКИ ============
// Сами звонки (аудио 1:1) — static/calls.js + блок «Звонки» в bridge.py;
// здесь только кнопки и подсказка имён для экрана звонка.
// История — videoChatHistory, opcode 79 (Komet: CallsModule.fetchHistory).
let _callHistory = [];

if (window.MaxCalls) {
    MaxCalls.setResolver((id) => ({
        name: contactNameFromPayload(contactsById[id] || { id }),
        avatarUrl: memberAvatarUrl(id),
    }));
}

// Позвонить можно только в личном диалоге (не боты, не «Избранное»).
function callablePeerId(chat) {
    if (!chat || chat.type !== 'DIALOG' || isBotChat(chat)) return null;
    const id = otherParticipantId(chat);
    return id != null && id !== selfId ? id : null;
}

function updateChatCallButton(chat) {
    const btn = document.getElementById('chatCallBtn');
    if (btn) btn.classList.toggle('hidden', !window.MaxCalls || callablePeerId(chat) == null);
}

function startChatCall(video = false) {
    const id = callablePeerId(chatsById[currentChatId]);
    if (id == null || !window.MaxCalls) return;
    MaxCalls.start(id, { video });
}

function bottomNavCalls() {
    document.getElementById('chatDetailSection')?.classList.add('hidden');
    document.getElementById('chatsSection')?.classList.remove('hidden');
    document.getElementById('globalSearchResultsList')?.classList.add('hidden');
    document.getElementById('chatsList')?.classList.add('hidden');
    document.getElementById('contactsList')?.classList.add('hidden');
    document.getElementById('localChatSearchWrap')?.classList.add('hidden');
    document.getElementById('callsList')?.classList.remove('hidden');
    setActiveNavTab('navCallsBtn');
    document.getElementById('callsList').innerHTML =
        '<div style="padding:16px;color:#888;font-size:13px;text-align:center;">Загрузка...</div>';
    requestCallHistory();
}

// MAX 26.19.2: CALL_HISTORY (163) вместо videoChatHistory (79).
// Запрос {callHistorySync}, ответ {callHistoryItems, callHistorySync, reset}.
// Формат взят из декомпиляции APK (Komet его пока не знает) — не подтверждён
// на живом сервере, поэтому при ошибке откатываемся на 79.
let _callHistoryUse163 = true;
let _callHistorySync = 0;
function requestCallHistory(reset) {
    if (reset) {
        _callHistorySync = 0;
        _callHistory = [];
    }
    if (_callHistoryUse163) send(163, { callHistorySync: _callHistorySync });
    else send(79, {});
}

function handleCallHistory163(payload) {
    const items = Array.isArray(payload?.callHistoryItems) ? payload.callHistoryItems : [];
    if (payload?.reset) _callHistory = [];
    if (payload?.callHistorySync) _callHistorySync = payload.callHistorySync;
    const missingIds = new Set();
    const byId = new Map(_callHistory.map((c) => [c.hid, c]));
    for (const it of items) {
        if (!it) continue;
        const outgoing = it.callerId === selfId;
        const duration = it.durationMs || 0;
        const hang = String(it.hangupType || '').toUpperCase();
        let status;
        if (outgoing) status = hang === 'CANCELED' || duration === 0 ? 'canceled' : 'outgoing';
        else
            status =
                hang === 'CANCELED' || hang === 'REJECTED' || hang === 'MISSED' || duration === 0
                    ? 'missed'
                    : 'incoming';
        // у исходящего собеседник в записи не подтверждён — берём callerId только для входящих
        const peerId = outgoing ? 0 : it.callerId || 0;
        if (peerId && !contactsById[peerId]) missingIds.add(peerId);
        byId.set(it.historyId, {
            hid: it.historyId,
            id: it.messageId || it.historyId,
            peerId,
            status,
            time: it.time || 0,
            duration,
            name: it.callName || '',
        });
    }
    _callHistory = Array.from(byId.values()).sort((a, b) => b.time - a.time);
    const ids = Array.from(missingIds).filter((id) => !requestedContactIds.has(id));
    if (ids.length) {
        ids.forEach((id) => requestedContactIds.add(id));
        send(32, { contactIds: ids });
    }
    renderCallsList();
}

function handleCallHistoryNotif(payload) {
    const action = String(payload?.action || '').toUpperCase();
    const sync = payload?.callHistorySync;
    const prev = payload?.prevCallHistorySync;
    const listOpen = !document.getElementById('callsList')?.classList.contains('hidden');
    // нет полей или разрыв цепочки синхронизации — перечитываем историю целиком
    const gap = prev && _callHistorySync && String(prev) !== String(_callHistorySync);
    if ((action !== 'ADD' && action !== 'REMOVE') || gap) {
        if (listOpen) requestCallHistory(true);
        else _callHistorySync = 0;
        return;
    }
    if (action === 'ADD') {
        handleCallHistory163({ callHistoryItems: payload.callHistoryItems, callHistorySync: sync });
    } else {
        const gone = new Set((payload.historyIds || []).map(String));
        _callHistory = _callHistory.filter((c) => !gone.has(String(c.hid)));
        if (sync) _callHistorySync = sync;
        renderCallsList();
    }
}

// Ответ на opcode 79: payload.history — массив {message:{sender,
// time, id, attaches:[{_type:'CALL', contactIds, hangupType,
// duration}]}}. Разбор в точности по Komet: CallsModule.
// parseHistoryPayload/_parseCallStatus — статус (пропущен/исходящий/
// входящий/отменён) вычисляется из hangupType и duration, а не
// приходит готовым полем.
function handleCallHistoryResponse(payload) {
    const history = Array.isArray(payload?.history) ? payload.history : [];
    const missingIds = new Set();
    _callHistory = history
        .map((item) => {
            const msg = item?.message;
            const callAttach = (msg?.attaches || []).find((a) => a?._type === 'CALL');
            if (!msg || !callAttach) return null;
            const isOutgoing = msg.sender === selfId;
            let peerId = 0;
            if (isOutgoing) {
                peerId = (callAttach.contactIds || [])[0] || 0;
            } else {
                peerId = msg.sender || 0;
            }
            const hangupType = callAttach.hangupType;
            const duration = callAttach.duration || 0;
            let status;
            if (isOutgoing) {
                status = hangupType === 'CANCELED' || duration === 0 ? 'canceled' : 'outgoing';
            } else {
                status =
                    hangupType === 'CANCELED' ||
                    hangupType === 'REJECTED' ||
                    hangupType === 'MISSED' ||
                    duration === 0
                        ? 'missed'
                        : 'incoming';
            }
            if (peerId && !contactsById[peerId]) missingIds.add(peerId);
            return { id: msg.id, peerId, status, time: msg.time || 0, duration };
        })
        .filter(Boolean);

    if (missingIds.size) {
        const ids = Array.from(missingIds).filter((id) => !requestedContactIds.has(id));
        if (ids.length) {
            ids.forEach((id) => requestedContactIds.add(id));
            send(32, { contactIds: ids });
        }
    }
    renderCallsList();
}

function renderCallsList() {
    const list = document.getElementById('callsList');
    if (!list) return;
    if (!_callHistory.length) {
        list.innerHTML =
            '<div style="padding:16px;color:#888;font-size:13px;text-align:center;">Звонков пока нет</div>';
        return;
    }
    const statusIcon = { outgoing: '↗', incoming: '↙', missed: '↙', canceled: '↗' };
    const statusColor = { outgoing: '#4CD964', incoming: '#4CD964', missed: '#E53935', canceled: '#8A9199' };
    list.innerHTML = _callHistory
        .map((c) => {
            const name = c.peerId
                ? contactNameFromPayload(contactsById[c.peerId] || { id: c.peerId })
                : c.name || 'Неизвестно';
            const avatarUrl = c.peerId ? memberAvatarUrl(c.peerId) : null;
            const initial = getInitials(name);
            const avatarHtml = avatarUrl
                ? `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`
                : initial;
            const avatarBg = avatarUrl ? '' : `background:${avatarGradient(c.peerId || 0)};`;
            const timeStr = c.time
                ? new Date(c.time).toLocaleString('ru-RU', {
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                  })
                : '';
            const durStr = c.duration ? ` (${formatTime(c.duration)})` : '';
            return `
            <div class="chat-item" style="${c.peerId ? 'cursor:pointer;' : 'cursor:default;'}"
                ${c.peerId ? `onclick="MaxCalls && MaxCalls.start(${Number(c.peerId)})" title="Перезвонить"` : ''}>
                <div class="chat-avatar" style="${avatarBg}">${avatarHtml}</div>
                <div class="chat-info">
                    <div class="chat-name">${escapeHtml(name)}</div>
                    <div class="chat-preview" style="color:${statusColor[c.status] || '#8A9199'};">
                        ${statusIcon[c.status] || ''} ${c.status === 'missed' ? 'Пропущен' : c.status === 'canceled' ? 'Отменён' : 'Звонок'}${durStr}
                    </div>
                </div>
                <div class="chat-meta"><span style="font-size:12px;">${timeStr}</span></div>
            </div>
        `;
        })
        .join('');
}
