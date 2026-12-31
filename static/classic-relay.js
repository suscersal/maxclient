// ========================================
// Запрос-ответ поверх WS: apiCall(opcode, payload) -> Promise
// ========================================
// bridge.py присылает {_seqAck, opcode, seq} сразу после отправки
// запроса, а ответ сервера приходит с тем же seq — по нему и
// сопоставляем (та же схема, что Komet: Api.sendRequest).
// Только для опкодов, где нет собственных обработчиков в onmessage.
// Очередь ожиданий ack по опкоду: элемент — запись apiCall либо null
// (обычный send() того же опкода). Так ack/ответ на apiCall(49, …)
// не путается с обычными запросами истории чата.
const _apiAckQueue = {};
const _apiTracked = new Set([49, 64, 73, 91, 215, 221, 222, 223, 272, 274]);
const _apiPending = new Map();
let _apiSending = false;

function apiTrackPlainSend(opcode) {
    if (_apiSending || !_apiTracked.has(opcode)) return;
    (_apiAckQueue[opcode] = _apiAckQueue[opcode] || []).push(null);
}

function apiCall(opcode, payload, timeoutMs) {
    return new Promise((resolve) => {
        if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
            resolve({ ok: false, error: 'offline' });
            return;
        }
        const entry = { opcode, resolve, done: false, seq: null };
        entry.timer = setTimeout(
            () => _apiFinish(entry, { ok: false, error: 'timeout' }),
            timeoutMs || 15000
        );
        (_apiAckQueue[opcode] = _apiAckQueue[opcode] || []).push(entry);
        _apiSending = true;
        try {
            send(opcode, payload);
        } finally {
            _apiSending = false;
        }
    });
}

function _apiFinish(entry, res) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    if (entry.seq != null) _apiPending.delete(entry.seq);
    const q = _apiAckQueue[entry.opcode];
    if (q) {
        const i = q.indexOf(entry);
        if (i >= 0) q.splice(i, 1);
    }
    entry.resolve(res);
}

// true — ack принадлежит apiCall (обычный обработчик ack пропускаем)
function apiOnAck(data) {
    const q = _apiAckQueue[data.opcode];
    if (!q || !q.length) return false;
    const entry = q.shift();
    if (!entry) return false;
    entry.seq = data.seq;
    _apiPending.set(data.seq, entry);
    return true;
}

// true — ответ принадлежит apiCall (обычные обработчики пропускаем)
function apiOnResponse(data) {
    if (data.seq == null || (data.cmd !== 256 && data.cmd !== 768)) return false;
    const entry = _apiPending.get(data.seq);
    if (!entry) return false;
    _apiFinish(entry, { ok: data.cmd === 256, payload: data.payload });
    return true;
}

function refreshChatAfterSend(chatId) {
    if (chatId == null) return;
    if (chatsById[chatId]) {
        chatsById[chatId].lastEventTime = Date.now();
        chatsSortedCache = sortChatsForDisplay(chatsSortedCache);
        renderChatsList();
    }
    if (chatId === currentChatId) {
        send(49, { chatId, from: Date.now() + 86400000, forward: 0, backward: 50, getMessages: true });
    }
}

function mxToast(text) {
    const el = document.createElement('div');
    el.className = 'mx-toast';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
}

function mxModal(innerHtml) {
    const back = document.createElement('div');
    back.className = 'mx-modal-back';
    back.innerHTML = '<div class="mx-modal">' + innerHtml + '</div>';
    back.addEventListener('mousedown', (e) => {
        if (e.target === back) back.remove();
    });
    document.body.appendChild(back);
    return back;
}

// ========================================
// Опросы (формат: Komet polls.dart / poll.dart)
//   GET_POLL_UPDATES 306 {chatId, polls:[{messageId, pollId}]}
//   SEND_VOTE 304 {messageId, chatId, pollId, answersIds}
//   создание: MSG_SEND 64, attach {_type:'POLL', title, settings, answers:[{text}]}
//   settings: 1 = несколько ответов, 4 = анонимный
// ========================================
const pollCache = new Map(); // pollId -> { raw, poll }
const pollInFlight = new Set();

function parsePoll(raw) {
    const st = raw.state || {};
    const res = {};
    (st.result || []).forEach((r) => {
        if (r && r.answerId != null) res[String(r.answerId)] = r;
    });
    const answers = (raw.answers || []).map((a) => {
        const r = res[String(a.answerId)] || {};
        return {
            answerId: a.answerId,
            text: a.text || '',
            voteCount: Number(r.voteCount) || 0,
            mine: ((Number(r.options) || 0) & 1) !== 0,
        };
    });
    return {
        pollId: raw.pollId,
        title: raw.title || '',
        settings: Number(raw.settings) || 0,
        total: Number(st.total) || 0,
        answers,
    };
}

function renderPollAttach(a, m) {
    const pid = a.pollId ?? a.id;
    return `<div class="msg-attach msg-poll" data-poll-id="${escapeHtml(String(pid ?? ''))}" data-poll-msg="${escapeHtml(String(m.id))}"><div class="poll-title">${escapeHtml(a.title || 'Опрос')}</div><div class="poll-meta">Загрузка…</div></div>`;
}

function paintPoll(el) {
    const entry = pollCache.get(el.dataset.pollId);
    if (!entry) return;
    const p = entry.poll;
    const voted = p.answers.some((x) => x.mine);
    const multi = (p.settings & 1) !== 0;
    const anon = (p.settings & 4) !== 0;
    const sel = el._pollSel || (el._pollSel = new Set());
    const totalVotes = p.answers.reduce((s, x) => s + x.voteCount, 0) || p.total || 0;
    let html = `<div class="poll-title">${escapeHtml(p.title)}</div>`;
    html += `<div class="poll-meta">${anon ? 'Анонимный опрос' : 'Опрос'}${multi ? ' · несколько ответов' : ''}${p.total ? ' · ' + p.total + ' голос.' : ''}</div>`;
    p.answers.forEach((x) => {
        const pct = totalVotes > 0 ? Math.round((x.voteCount * 100) / totalVotes) : 0;
        const cls = [
            'poll-ans',
            multi ? 'multi' : '',
            voted ? 'voted' : '',
            x.mine ? 'mine' : '',
            sel.has(String(x.answerId)) ? 'selected' : '',
        ]
            .filter(Boolean)
            .join(' ');
        html += `<div class="${cls}" data-answer-id="${escapeHtml(String(x.answerId))}">${voted ? `<div class="poll-bar" style="width:${pct}%"></div>` : ''}<span class="poll-mark"></span><span class="poll-text">${escapeHtml(x.text)}</span>${voted ? `<span class="poll-pct">${pct}%</span>` : ''}</div>`;
    });
    if (multi && !voted) {
        html += `<button type="button" class="poll-submit" ${sel.size ? '' : 'disabled'}>Проголосовать</button>`;
    }
    el.innerHTML = html;
}

async function fetchPoll(el, force) {
    const pollId = el.dataset.pollId;
    if (!pollId || pollId === '0' || pollId === 'undefined') return;
    if (!force && pollCache.has(pollId)) {
        paintPoll(el);
        return;
    }
    if (pollInFlight.has(pollId)) return;
    pollInFlight.add(pollId);
    try {
        const res = await apiCall(306, {
            chatId: currentChatId,
            polls: [
                {
                    messageId: el.dataset.pollMsg,
                    pollId: /^\d{1,15}$/.test(pollId) ? Number(pollId) : pollId,
                },
            ],
        });
        const list = res.ok && res.payload && Array.isArray(res.payload.polls) ? res.payload.polls : [];
        list.forEach((raw) => {
            if (raw && raw.pollId != null) pollCache.set(String(raw.pollId), { raw, poll: parsePoll(raw) });
        });
    } finally {
        pollInFlight.delete(pollId);
    }
    document
        .querySelectorAll(`#messagesList .msg-poll[data-poll-id="${CSS.escape(pollId)}"]`)
        .forEach(paintPoll);
}

function hydratePolls(list) {
    (list || document).querySelectorAll('.msg-poll[data-poll-id]').forEach((el) => {
        if (!el.dataset.pollHydrated) {
            el.dataset.pollHydrated = '1';
            fetchPoll(el, false);
        }
    });
}

async function submitPollVote(el, answerIds) {
    const pollId = el.dataset.pollId;
    const num = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : v);
    const res = await apiCall(304, {
        messageId: el.dataset.pollMsg,
        chatId: currentChatId,
        pollId: num(pollId),
        answersIds: answerIds.map(num),
    });
    if (!res.ok) {
        mxToast('Не удалось проголосовать');
        return;
    }
    const cached = pollCache.get(pollId);
    const state = res.payload && res.payload.state;
    if (state && cached) {
        const raw = Object.assign({}, cached.raw, { state });
        pollCache.set(pollId, { raw, poll: parsePoll(raw) });
        document
            .querySelectorAll(`#messagesList .msg-poll[data-poll-id="${CSS.escape(pollId)}"]`)
            .forEach((x) => {
                x._pollSel = null;
                paintPoll(x);
            });
    } else {
        fetchPoll(el, true);
    }
}

document.getElementById('messagesList').addEventListener('click', function (e) {
    const pollEl = e.target.closest && e.target.closest('.msg-poll');
    if (!pollEl) return;
    const entry = pollCache.get(pollEl.dataset.pollId);
    if (!entry) return;
    const p = entry.poll;
    if (p.answers.some((x) => x.mine)) return; // повторное/отзыв голоса: формат не подтверждён
    const multi = (p.settings & 1) !== 0;
    if (e.target.closest('.poll-submit')) {
        const ids = Array.from(pollEl._pollSel || []);
        if (ids.length) submitPollVote(pollEl, ids);
        return;
    }
    const ans = e.target.closest('.poll-ans');
    if (!ans) return;
    const id = ans.dataset.answerId;
    if (multi) {
        const sel = pollEl._pollSel || (pollEl._pollSel = new Set());
        if (sel.has(id)) sel.delete(id);
        else sel.add(id);
        paintPoll(pollEl);
    } else {
        submitPollVote(pollEl, [id]);
    }
});

function openPollCreator() {
    if (currentChatId == null) return;
    const back = mxModal(`
        <h4>Новый опрос</h4>
        <input type="text" id="pollQ" maxlength="200" placeholder="Вопрос">
        <div id="pollOpts"></div>
        <button type="button" class="mx-btn" id="pollAddOpt">${icon('plus', 14)} Вариант</button>
        <label class="mx-check"><input type="checkbox" id="pollAnon" checked> Анонимное голосование</label>
        <label class="mx-check"><input type="checkbox" id="pollMulti"> Несколько ответов</label>
        <div class="mx-row"><button type="button" class="mx-btn" id="pollCancel">Отмена</button><button type="button" class="mx-btn primary" id="pollSend">Отправить</button></div>`);
    const optsBox = back.querySelector('#pollOpts');
    const addOpt = () => {
        if (optsBox.children.length >= 10) return;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.maxLength = 100;
        inp.placeholder = 'Вариант ' + (optsBox.children.length + 1);
        optsBox.appendChild(inp);
    };
    addOpt();
    addOpt();
    back.querySelector('#pollAddOpt').onclick = addOpt;
    back.querySelector('#pollCancel').onclick = () => back.remove();
    back.querySelector('#pollSend').onclick = () => {
        const title = back.querySelector('#pollQ').value.trim();
        const answers = Array.from(optsBox.querySelectorAll('input'))
            .map((i) => i.value.trim())
            .filter(Boolean);
        if (!title || answers.length < 2) {
            mxToast('Нужен вопрос и минимум два варианта');
            return;
        }
        const settings =
            (back.querySelector('#pollAnon').checked ? 4 : 0) |
            (back.querySelector('#pollMulti').checked ? 1 : 0);
        send(64, {
            chatId: currentChatId,
            message: {
                cid: -Date.now(),
                attaches: [{ _type: 'POLL', title, settings, answers: answers.map((text) => ({ text })) }],
            },
            notify: true,
        });
        back.remove();
    };
    back.querySelector('#pollQ').focus();
}

// ========================================
// Поиск по чату (формат: Komet messages.dart searchMessages)
//   MSG_SEARCH 73 {chatId, query, count} -> {result: [...сообщения...]}
// ========================================
let _chatSearchSeq = 0;

function openChatSearch() {
    if (currentChatId == null) return;
    const back = mxModal(`
        <h4>Поиск по чату</h4>
        <input type="text" id="chatSearchInput" placeholder="Текст сообщения" autocomplete="off">
        <div class="mx-row" style="justify-content:flex-start;gap:10px;flex-wrap:wrap;margin-top:6px;">
            <label style="font-size:12px;color:var(--tg-text-secondary,#888);">С <input type="date" id="chatSearchFrom" style="font-size:12px;"></label>
            <label style="font-size:12px;color:var(--tg-text-secondary,#888);">По <input type="date" id="chatSearchTo" style="font-size:12px;"></label>
        </div>
        <div id="chatSearchResults" style="max-height:45vh;overflow-y:auto;margin-top:8px;"></div>
        <button type="button" class="mx-btn" id="chatSearchMore" style="display:none;width:100%;margin-top:6px;">Показать ещё</button>
        <div class="mx-row"><button type="button" class="mx-btn" id="chatSearchClose">Закрыть</button></div>`);
    back.querySelector('#chatSearchClose').onclick = () => back.remove();
    const input = back.querySelector('#chatSearchInput');
    const resultsBox = back.querySelector('#chatSearchResults');
    const moreBtn = back.querySelector('#chatSearchMore');
    const fromEl = back.querySelector('#chatSearchFrom');
    const toEl = back.querySelector('#chatSearchTo');
    let timer = null;
    let currentCount = 30;
    const rerun = () => {
        const q = input.value.trim();
        if (!q) {
            resultsBox.innerHTML = '';
            moreBtn.style.display = 'none';
            return;
        }
        currentCount = 30;
        runChatSearch(q, currentCount, resultsBox, moreBtn, back, fromEl, toEl);
    };
    input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(rerun, 350);
    });
    fromEl.addEventListener('change', rerun);
    toEl.addEventListener('change', rerun);
    moreBtn.onclick = () => {
        currentCount += 30;
        runChatSearch(input.value.trim(), currentCount, resultsBox, moreBtn, back, fromEl, toEl);
    };
    input.focus();
}

async function runChatSearch(query, count, resultsBox, moreBtn, modalBack, fromEl, toEl) {
    const mySeq = ++_chatSearchSeq;
    resultsBox.innerHTML = '<div class="cm-empty">Ищу…</div>';
    moreBtn.style.display = 'none';
    // count — единственный параметр ограничения результатов, который
    // реально поддерживает сервер (MSG_SEARCH не умеет смещение
    // /offset, так и в Komet). «Показать ещё» — просто повторный
    // запрос с бОльшим count, а не honest-пагинация.
    const res = await apiCall(73, { chatId: currentChatId, query, count });
    if (mySeq !== _chatSearchSeq || !modalBack.isConnected) return; // устарело или окно уже закрыто
    let list = res.ok && res.payload && Array.isArray(res.payload.result) ? res.payload.result : [];
    // Диапазон дат — фильтр чисто на клиенте: в самом MSG_SEARCH
    // такого параметра нет, сервер его не поддерживает.
    const fromTs = fromEl.value ? new Date(fromEl.value + 'T00:00:00').getTime() : null;
    const toTs = toEl.value ? new Date(toEl.value + 'T23:59:59').getTime() : null;
    if (fromTs != null) list = list.filter((m) => (m.time || 0) >= fromTs);
    if (toTs != null) list = list.filter((m) => (m.time || 0) <= toTs);
    if (!list.length) {
        resultsBox.innerHTML = '<div class="cm-empty">Ничего не найдено</div>';
        return;
    }
    resultsBox.innerHTML = '';
    list.slice()
        .sort((a, b) => (b.time || 0) - (a.time || 0))
        .forEach((m) => {
            const row = document.createElement('div');
            row.className = 'mx-reason';
            row.style.cssText = 'display:block;';
            const when = m.time ? new Date(m.time).toLocaleString() : '';
            const sender = m.sender === selfId ? 'Вы' : commentSenderName(m);
            const snippet = (m.text ? String(m.text) : '[вложение]').slice(0, 140);
            row.innerHTML = `<div style="font-size:12px;color:var(--tg-text-secondary,#888);">${escapeHtml(sender)} · ${escapeHtml(when)}</div><div>${escapeHtml(snippet)}</div>`;
            row.onclick = () => {
                modalBack.remove();
                jumpToChatMessage(currentChatId, m.id, m.time);
            };
            resultsBox.appendChild(row);
        });
    // Если сервер вернул ровно столько, сколько просили, — вероятно,
    // есть ещё; если меньше — это все совпадения, кнопку прячем.
    moreBtn.style.display =
        res.ok && res.payload && Array.isArray(res.payload.result) && res.payload.result.length >= count
            ? ''
            : 'none';
}

// Если сообщение уже отрисовано — просто скроллим и подсвечиваем.
// Если нет (результат поиска может быть далеко в истории) — честный
// способ без угадывания формата: заново запрашиваем историю (тот же
// chatHistory, что и обычная подгрузка по скроллу), заякорившись на
// времени найденного сообщения, вместо текущего хвоста списка.
// Ограничение: после такого прыжка список не "дотягивается" заново
// до самых новых сообщений автоматически — обычная подгрузка истории
// тут умеет грузить только более старое, более новое при открытом
// чате сервер и так пушит сам, но после прыжка в прошлое придётся
// переоткрыть чат, чтобы вернуться к актуальному хвосту.
async function jumpToChatMessage(chatId, msgId, msgTime) {
    const existing = document.querySelector(`.msg-bubble[data-msg-id="${CSS.escape(String(msgId))}"]`);
    if (existing) {
        highlightMessageBubble(existing);
        return;
    }
    if (currentChatId !== chatId) return;
    mxToast('Загружаю сообщение…');
    const res = await apiCall(49, {
        chatId,
        from: (msgTime || 0) + 1,
        forward: 0,
        backward: 30,
        getMessages: true,
    });
    if (!res.ok || !res.payload) {
        mxToast('Не удалось загрузить сообщение');
        return;
    }
    const list = document.getElementById('messagesList');
    list.innerHTML = '';
    earliestMessageTime = null;
    isLoadingMore = false;
    await renderMessages(res.payload, true); // prepend=true — список пуст, без побочной отметки "прочитано"
    setTimeout(() => {
        const b = document.querySelector(`.msg-bubble[data-msg-id="${CSS.escape(String(msgId))}"]`);
        if (b) highlightMessageBubble(b);
        else mxToast('Сообщение не нашлось в загруженном диапазоне');
    }, 50);
}

function highlightMessageBubble(bubble) {
    bubble.scrollIntoView({ behavior: 'smooth', block: 'center' });
    bubble.style.outline = '2px solid #4fc3f7';
    setTimeout(() => {
        bubble.style.outline = '';
    }, 1200);
}

// ========================================
// Жалобы (формат: Komet complaints.dart)
//   COMPLAIN_REASONS_GET 162 {complainSync:0} -> {complains:[{typeId, reasons:[{reasonId, reasonTitle}]}]}
//   COMPLAIN 161 {reasonId, typeId, ids:[messageId], parentId: chatId} -> {success:true}
//   typeId: 3 = диалог, 4 = группа, 5 = канал
// ========================================
let _complaintReasonsCache = null;

function complaintTypeIdForChat(chat) {
    if (chat && chat.type === 'CHANNEL') return 5;
    if (chat && chat.type === 'CHAT') return 4;
    return 3;
}

async function loadComplaintReasons(typeId) {
    if (!_complaintReasonsCache) {
        const res = await apiCall(162, { complainSync: 0 });
        const map = {};
        const arr =
            res.ok && res.payload && Array.isArray(res.payload.complains) ? res.payload.complains : [];
        arr.forEach((c) => {
            if (c && typeof c.typeId === 'number' && Array.isArray(c.reasons)) {
                map[c.typeId] = c.reasons
                    .filter((r) => r && r.reasonId)
                    .map((r) => ({ id: r.reasonId, title: String(r.reasonTitle || '') }));
            }
        });
        if (!Object.keys(map).length) return [];
        _complaintReasonsCache = map;
    }
    const own = _complaintReasonsCache[typeId];
    if (own && own.length) return own;
    for (const k of Object.keys(_complaintReasonsCache)) {
        if (_complaintReasonsCache[k].length) return _complaintReasonsCache[k];
    }
    return [];
}

async function reportMessageAction(m) {
    const chat = chatsById[currentChatId];
    const typeId = complaintTypeIdForChat(chat);
    const back = mxModal(
        '<h4>Пожаловаться</h4><div id="repBody">Загрузка…</div><div class="mx-row"><button type="button" class="mx-btn" id="repCancel">Отмена</button></div>'
    );
    back.querySelector('#repCancel').onclick = () => back.remove();
    const reasons = await loadComplaintReasons(typeId);
    const body = back.querySelector('#repBody');
    if (!body) return;
    if (!reasons.length) {
        body.textContent = 'Не удалось загрузить причины';
        return;
    }
    body.innerHTML = '';
    reasons.forEach((r) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mx-reason';
        b.textContent = r.title;
        b.onclick = async () => {
            body.querySelectorAll('button').forEach((x) => (x.disabled = true));
            const idNum = /^\d{1,15}$/.test(String(m.id)) ? Number(m.id) : m.id;
            const res = await apiCall(161, { reasonId: r.id, typeId, ids: [idNum], parentId: currentChatId });
            back.remove();
            mxToast(
                res.ok && res.payload && res.payload.success === true
                    ? 'Жалоба отправлена'
                    : 'Не удалось отправить жалобу'
            );
        };
        body.appendChild(b);
    });
}

function connect() {
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        log('❌ Достигнут лимит попыток переподключения', 'error');
        setStatus('Connection lost', 'error');
        showConnBanner('Нет соединения', true);
        hideLoadingOverlay();
        showOfflineCachedChats();
        return;
    }
    // Если у устройства физически нет сети (самолётный режим, нет
    // wi-fi/данных) — не долбим /relay безуспешными WS-хендшейками
    // (это лишь плодит WS-ошибки в консоли и тратит время), а сразу
    // показываем то, что есть локально.
    if ('onLine' in navigator && !navigator.onLine) {
        log('📴 Устройство офлайн — подключение не выполняется', 'info');
        setStatus('Нет интернета', 'error');
        showConnBanner('Нет интернета', true);
        hideLoadingOverlay();
        showOfflineCachedChats();
        return;
    }
    log('Подключение... (попытка ' + (reconnectAttempts + 1) + ')');
    setStatus('Подключение...', 'info');
    showConnBanner(reconnectAttempts > 0 ? 'Переподключение...' : 'Соединение...', false);
    ws = new WebSocket(`ws://${window.location.host}/relay`);
    ws.onopen = () => {
        isConnected = true;
        reconnectAttempts = 0;
        explicitOfflineErrors = 0;
        isOfflineCacheMode = false;
        offlineBannerShown = false;
        removeOfflineBanner();
        hideConnBanner();
        setStatus('Подключено', 'success');
        document.getElementById('connectionBadge').textContent = 'В сети';
        document.getElementById('connectionBadge').className = 'badge online';
        log('✅ Подключено');
        if (pingInterval) clearInterval(pingInterval);
        pingInterval = setInterval(() => {
            if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ opcode: 0, payload: {} }));
            }
        }, 25000);
    };
    ws.onmessage = async (e) => {
        try {
            const data = JSON.parse(e.data);
            if (data._seqAck) {
                if (apiOnAck(data)) return;
            } else if (apiOnResponse(data)) return;
            if (data.error && data.offline && !data.opcode && !data.type) {
                // Наш собственный bridge.py не смог достучаться до сервера
                // MAX (нет интернета / сервер недоступен) — это надёжный
                // сигнал, не ждём, пока израсходуются все попытки
                // переподключения, а реагируем сразу.
                explicitOfflineErrors++;
                log(`🌐 Нет соединения с сервером MAX: ${data.details}`, 'error');
                setStatus('Нет интернета', 'error');
                showConnBanner('Нет интернета', true);
                if (explicitOfflineErrors >= 1) {
                    showOfflineCachedChats();
                }
                return;
            }
            if (data.opcode === 0 && data.payload?.pong) return;
            if (data._seqAck) {
                // Подтверждение seq от bridge.py сразу после отправки запроса
                // (см. relay() в bridge.py) — используем только для
                // chatHistory (opcode 49), чтобы отличать ответы на
                // актуальный открытый чат от опоздавших ответов на
                // уже закрытый (см. openChat: _validHistorySeqs.clear()).
                if (data.opcode === 49) _validHistorySeqs.add(data.seq);
                return;
            }
            if (data.type === 'connected') {
                log(`✅ ${data.message}`, 'success');
                return;
            }
            if (data.type === 'session_restored') {
                log(`✅ ${data.message}`, 'success');
                setStatus('Авторизован', 'success');
                showAuthenticatedUI();
                send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
                return;
            }
            if (data.type === 'auth_required') {
                log('🔒 Требуется авторизация', 'info');
                showLoginUI();
                return;
            }
            if (
                data._auth_error ||
                (data.opcode === 19 &&
                    data.cmd === 768 &&
                    data.payload?.localizedMessage?.includes('авторизируйтесь'))
            ) {
                log('❌ Сессия истекла. Требуется повторная авторизация.', 'error');
                setStatus('Сессия истекла', 'error');
                showLoginUI();
                document.getElementById('connectionBadge').className = 'badge auth-error';
                document.getElementById('connectionBadge').textContent = 'Auth Error';
                return;
            }
            if (data.opcode === 32 && data.cmd === 768) {
                // Фоновый дозапрос инфо о боте/собеседнике — не показываем
                // пользователю ошибку, просто оставляем как "Контакт #ID".
                return;
            }
            if ((data.opcode === 46 || data.opcode === 60 || data.opcode === 89) && data.cmd === 768) {
                handleSearchOrLinkError(data.opcode, data.payload);
                return;
            }
            // opcode 66 = MSG_DELETE. Сообщение уже помечено удалённым
            // оптимистично (см. deleteMessageAction) до ответа сервера —
            // если сервер вернул ошибку, откатываем эту пометку обратно,
            // иначе сообщение так и останется зачёркнутым локально,
            // хотя на сервере оно никуда не делось (рассинхрон с другими
            // устройствами и выглядит как "удаление не работает"). Так как
            // relay не даёт сопоставить ответ сервера с конкретным
            // запросом, откатываем последнюю попытку удаления — этого
            // достаточно, т.к. UI блокирует повторное удаление того же
            // сообщения, пока не подтвердится/откатится предыдущее.
            if (data.opcode === 66 && data.cmd === 768) {
                const p = data.payload || {};
                const err = p.localizedMessage || p.error || 'Не удалось удалить сообщение';
                log(`❌ ${err}`, 'error');
                setStatus(`Ошибка удаления: ${err}`, 'error');
                if (lastDeleteAttempt) {
                    unmarkMessagesDeleted(lastDeleteAttempt.chatId, lastDeleteAttempt.messageIds);
                    lastDeleteAttempt = null;
                }
                return;
            }
            if (data.opcode === 66 && data.cmd === 256) {
                // Успех — оптимистичная пометка подтвердилась, просто
                // забываем последнюю попытку, откатывать больше нечего.
                lastDeleteAttempt = null;
                return;
            }
            if (data.cmd === 768) {
                const err = data.payload?.localizedMessage || data.payload?.error || 'Ошибка';
                pendingJoinLink = null;
                pendingJoinChatId = null;

                // Сервер не знает опкод (истории/другой новый функционал) —
                // тихо игнорируем, чтобы не пугать пользователя.
                if (err === 'Неизвестный opcode' || err === 'Unknown opcode' || err === 'unknown opcode') {
                    return;
                }

                if (err === 'Ошибка валидации') {
                    log('Ошибка отправки сообщения', 'error');
                    setStatus(
                        'Ошибка валидации сообщения. Возможно вы привысили лимит символов в одном сообщении',
                        'error'
                    );
                } else {
                    log(`❌ ${err}`, 'error');
                    setStatus(`Ошибка: ${err}`, 'error');
                }
                return;
            }
            if (data.opcode === 17 && data.cmd === 256) {
                otpToken = data.payload.token;
                log('✅ Код отправлен!', 'success');
                document.getElementById('authStatus').textContent = '✅ Код отправлен. Введите код из SMS.';
                startResendTimer(60);
                return;
            }
            if (data.opcode === 18 && data.cmd === 256) {
                if (data.payload?.passwordChallenge) {
                    const pc = data.payload.passwordChallenge;
                    document.getElementById('passwordSection').classList.remove('hidden');
                    document.getElementById('passwordHint').textContent = '💡 Подсказка: ' + (pc.hint || '');
                    document.getElementById('passwordEmail').textContent = '📧 ' + (pc.email || '');
                    document.getElementById('authStatus').textContent = '🔒 Требуется ввод пароля';
                    log('🔒 Требуется ввод пароля', 'info');
                    return;
                }
                log('✅ Авторизация успешна!', 'success');
                setStatus('Авторизован', 'success');
                showAuthenticatedUI();
                send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
                return;
            }
            if (data.opcode === 20 && data.cmd === 256) {
                log('✅ Авторизация с паролем успешна!', 'success');
                setStatus('Авторизован', 'success');
                showAuthenticatedUI();
                document.getElementById('passwordSection').classList.add('hidden');
                document.getElementById('password').value = '';
                send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
                return;
            }
            if (data.opcode === 19 && data.cmd === 256) {
                if (getDebugDumpEnabled()) {
                    console.log(JSON.stringify(data.payload, null, 2));
                }

                if (data.payload?.profile?.contact) {
                    currentProfilePayload = data.payload.profile.contact;

                    // Обновляем selfId для совместимости со старым кодом
                    selfId = currentProfilePayload.id;

                    // Также сразу кладем себя в справочник контактов,
                    // чтобы функции аватаров могли найти нас по contactsById[selfId]
                    contactsById[selfId] = currentProfilePayload;
                }

                renderChats(data.payload);
                setTimeout(hideLoadingOverlay, 500);
                return;
            }
            if (data.opcode === 49 && data.cmd === 256) {
                // Отбрасываем опоздавший ответ от чата, который уже закрыт
                // (см. _validHistorySeqs и комментарий в openChat) — иначе
                // сообщения старого чата рендерились бы в новый открытый,
                // либо ответ нового чата терялся бы в этой путанице.
                if (!_validHistorySeqs.has(data.seq)) {
                    log(`⏭️ Пропущен опоздавший ответ chatHistory (seq=${data.seq})`, 'info');
                    return;
                }
                _validHistorySeqs.delete(data.seq);

                if (getDebugDumpEnabled()) {
                    console.log(JSON.stringify(data.payload, null, 2));
                }

                renderMessages(data.payload, isLoadingMore);
                return;
            }
            if (data.opcode === 32 && data.cmd === 256) {
                const contacts = data.payload?.contacts;
                if (Array.isArray(contacts) && contacts.length) {
                    contacts.forEach((c) => {
                        if (c && typeof c.id === 'number') contactsById[c.id] = c;
                    });
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                    refreshChatProfileMembersIfOpen();
                    refreshVisibleMessageSenders();
                    renderStoriesFeed();
                    if (_callHistory.length) renderCallsList();
                    const openOwnerId = _storyViewOwnerIds[_storyViewOwnerIdx];
                    if (openOwnerId && document.getElementById('storyViewer').style.display !== 'none') {
                        showCurrentStory();
                    }
                }
                return;
            }
            if (data.opcode === 48 && data.cmd === 256) {
                const infoChats = data.payload?.chats;
                if (Array.isArray(infoChats)) {
                    infoChats.forEach((c) => {
                        if (c && typeof c.id === 'number' && typeof c.participantsCount === 'number') {
                            chatParticipantsCountCache[c.id] = c.participantsCount;
                            if (currentChatId === c.id) {
                                renderChatDetailStatus(chatsById[c.id] || c);
                            }
                        }
                    });
                }
                return;
            }
            if (data.opcode === 46 && data.cmd === 256) {
                handlePhoneSearchResult(data.payload);
                return;
            }
            if (data.opcode === 60 && data.cmd === 256) {
                handlePublicSearchResult(data.payload);
                return;
            }
            if (data.opcode === 89 && data.cmd === 256) {
                handleLinkResolved(data.payload);
                return;
            }
            if (data.opcode === 64 && data.cmd === 256) {
                // Если это был запрос создания группы (см. submitCreateGroup) —
                // сервер вернул новый чат в payload.chat, а не обычный ответ на
                // отправку сообщения в текущий чат.
                if (pendingGroupCreate) {
                    pendingGroupCreate = false;
                    const newChat = data.payload?.chat;
                    if (newChat && typeof newChat.id === 'number') {
                        chatsById[newChat.id] = newChat;
                        renderChats({
                            chats: Object.values(chatsById),
                            contacts: Object.values(contactsById),
                        });
                        log('✅ Группа создана', 'success');
                        openChat(newChat.id);
                    } else {
                        log('❌ Не удалось создать группу', 'error');
                    }
                    return;
                }
                document.getElementById('messageText').value = '';
                updateComposerSendState();
                refreshChatAfterSend(currentChatId);
                return;
            }
            if (data.opcode === 57 && data.cmd === 256) {
                // chatJoin — вступили в чат (по ссылке или по chatId
                // из уже открытого превью — см. joinChatAction).
                pendingJoinLink = null;
                const joinedForId = pendingJoinChatId;
                pendingJoinChatId = null;
                const joinedChat = data.payload?.chat;
                if (joinedChat && typeof joinedChat.id === 'number') {
                    chatsById[joinedChat.id] = joinedChat;
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                    log('✅ Вы вступили в чат', 'success');
                    openChat(joinedChat.id);
                } else {
                    log('✅ Вступление выполнено', 'success');
                    send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
                    // Сервер не вернул объект чата напрямую (например,
                    // при вступлении по chatId) — переоткрываем текущий
                    // просматриваемый чат сразу после ресинка, чтобы
                    // кнопка «Вступить» сменилась на поле ввода.
                    if (joinedForId != null) {
                        setTimeout(() => {
                            if (currentChatId === joinedForId && chatsById[joinedForId]) {
                                updateComposerVisibility(chatsById[joinedForId]);
                            }
                        }, 500);
                    }
                }
                return;
            }
            if (data.opcode === 55 && data.cmd === 256) {
                // chatUpdate — переименование / смена фото / другие настройки чата.
                const updatedChat = data.payload?.chat;
                if (updatedChat && typeof updatedChat.id === 'number') {
                    chatsById[updatedChat.id] = Object.assign({}, chatsById[updatedChat.id], updatedChat);
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                    if (currentChatId === updatedChat.id) renderChatDetailStatus(chatsById[updatedChat.id]);
                }
                log('✅ Настройки чата обновлены', 'success');
                return;
            }
            if (data.opcode === 52 && data.cmd === 256) {
                // chatDelete
                const deletedId = lastChatDeleteId;
                if (deletedId != null) {
                    delete chatsById[deletedId];
                    if (currentChatId === deletedId) {
                        document.getElementById('chatDetailSection').classList.add('hidden');
                        document.getElementById('chatsSection').classList.remove('hidden');
                        currentChatId = null;
                    }
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                }
                closeChatProfile();
                log('✅ Чат удалён', 'success');
                return;
            }
            if (data.opcode === 58 && data.cmd === 256) {
                // chatLeave
                const leftId = lastChatLeaveId;
                const wasChannel = lastChatLeaveIsChannel;
                if (leftId != null) {
                    delete chatsById[leftId];
                    if (currentChatId === leftId) {
                        document.getElementById('chatDetailSection').classList.add('hidden');
                        document.getElementById('chatsSection').classList.remove('hidden');
                        currentChatId = null;
                    }
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                }
                closeChatProfile();
                log(wasChannel ? '✅ Вы покинули канал' : '✅ Вы покинули группу', 'success');
                return;
            }
            if (data.opcode === 54 && data.cmd === 256) {
                // chatClear
                if (currentChatId != null) {
                    document.getElementById('messagesList').innerHTML = '';
                }
                log('✅ Чат очищен', 'success');
                return;
            }
            if (data.opcode === 22 && data.cmd === 256) {
                // config — используется для mute чата (и других настроек в будущем).
                return;
            }
            if (data.opcode === 34 && data.cmd === 256) {
                // contactUpdate (добавление/изменение контакта)
                const c = data.payload?.contact;
                if (c && typeof c.id === 'number') {
                    contactsById[c.id] = c;
                    renderChats({ chats: Object.values(chatsById), contacts: Object.values(contactsById) });
                }
                log('✅ Контакт добавлен', 'success');
                return;
            }
            if (data.opcode === 36 && data.cmd === 256) {
                // contactList (status=BLOCKED) — заблокированные контакты
                const list = data.payload?.contacts;
                const container = document.getElementById('blockedContactsList');
                if (!Array.isArray(list) || !list.length) {
                    container.innerHTML =
                        '<div style="padding:12px;color:#888;font-size:13px;">Список пуст</div>';
                    return;
                }
                container.innerHTML = list
                    .map((c) => {
                        const name = escapeHtml(c.names?.[0]?.firstName || c.name || '#' + c.id);
                        return `
                <div class="chat-profile-option">
                    <span class="opt-label">${name}</span>
                </div>`;
                    })
                    .join('');
                return;
            }
            if (data.opcode === 39 && data.cmd === 256) {
                // contactPhotos
                const urls = data.payload?.urls;
                const grid = document.getElementById('contactPhotosGrid');
                if (!Array.isArray(urls) || !urls.length) {
                    grid.innerHTML =
                        '<div style="grid-column:1/-1;padding:12px;color:#888;font-size:13px;">Фотографий нет</div>';
                    return;
                }
                grid.innerHTML = urls
                    .map(
                        (u) => `
                <img src="${u}" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;" loading="lazy">
            `
                    )
                    .join('');
                return;
            }
            if (data.opcode === 51 && data.cmd === 256) {
                // chatMedia — рендер зависит от активной вкладки
                // (Медиа/Файлы/Голосовые), как SharedContentKind в Komet.
                const messages = data.payload?.messages;
                const grid = document.getElementById('chatMediaGrid');
                const wantedTypes = CHAT_MEDIA_ATTACH_TYPES[chatMediaKind] || ['PHOTO', 'VIDEO'];
                const items = [];
                if (Array.isArray(messages)) {
                    messages.forEach((m) => {
                        (m.attaches || []).forEach((a) => {
                            if (wantedTypes.includes(a._type)) items.push({ m, a });
                        });
                    });
                }
                if (!items.length) {
                    const emptyLabel =
                        chatMediaKind === 'files'
                            ? 'Файлов нет'
                            : chatMediaKind === 'voice'
                              ? 'Голосовых нет'
                              : 'Медиафайлов нет';
                    grid.innerHTML = `<div style="grid-column:1/-1;padding:12px;color:#888;font-size:13px;">${emptyLabel}</div>`;
                    return;
                }
                if (chatMediaKind === 'media') {
                    grid.innerHTML = items
                        .map(({ a }) => {
                            const url = a.baseUrl || a.url;
                            return url
                                ? `<img src="${url}" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;" loading="lazy">`
                                : '';
                        })
                        .join('');
                } else if (chatMediaKind === 'voice') {
                    grid.innerHTML = items
                        .map(
                            ({ m, a }) => `
                        <div style="padding:6px 0;border-bottom:1px solid var(--tg-border,#eee);">${createAudioPlayer(m.id, chatMediaTargetId, a)}</div>
                    `
                        )
                        .join('');
                } else {
                    // files
                    grid.innerHTML = items
                        .map(({ a }) => {
                            const fileName = a.name || 'файл';
                            let sizeText = '';
                            if (a.size) {
                                sizeText =
                                    a.size >= 1024 * 1024
                                        ? `${(a.size / (1024 * 1024)).toFixed(2)} МБ`
                                        : `${(a.size / 1024).toFixed(1)} КБ`;
                            }
                            return `
                            <div style="display:flex;align-items:center;gap:10px;padding:8px 4px;border-bottom:1px solid var(--tg-border,#eee);">
                                <span style="font-size:22px;display:inline-flex;">${icon('clip', 20)}</span>
                                <div style="min-width:0;">
                                    <div style="font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(fileName)}</div>
                                    <div style="font-size:12px;color:#888;">${sizeText}</div>
                                </div>
                            </div>
                        `;
                        })
                        .join('');
                }
                return;
            }
            if (data.opcode === 208 && data.cmd === 256) {
                // storiesList — лента историй
                handleStoriesListResponse(data.payload);
                return;
            }
            if (data.opcode === 210 && data.cmd === 256) {
                // storiesGetByOwner — полные истории автора
                handleStoriesGetByOwnerResponse(data.payload);
                return;
            }
            if (data.opcode === 215) {
                // storiesSend — ответ на публикацию истории
                if (data.cmd === 256) {
                    handleStoriesSendResponse(data.payload);
                } else {
                    log(
                        '❌ Ошибка публикации истории: ' +
                            (data.payload?.localizedMessage || 'сервер отклонил запрос'),
                        'error'
                    );
                }
                return;
            }
            if (data.opcode === 216) {
                // notifStoriesUpdate — сервер говорит «обнови ленту»
                loadStoriesFeed();
                return;
            }
            if (data.opcode === 16) {
                // profile — ответ на изменение имени/аватара своего профиля
                if (data.cmd === 256) {
                    handleProfileUpdateResponse(data.payload);
                } else {
                    log(
                        '❌ Не удалось обновить профиль: ' +
                            (data.payload?.localizedMessage || 'сервер отклонил запрос'),
                        'error'
                    );
                }
                return;
            }
            if (data.opcode === 163) {
                // CALL_HISTORY — новая история звонков (MAX 26.19.2)
                if (data.cmd === 256) {
                    handleCallHistory163(data.payload);
                } else if (_callHistoryUse163) {
                    _callHistoryUse163 = false; // сервер не принял — старый опкод 79
                    send(79, {});
                }
                return;
            }
            if (data.opcode === 165) {
                // NOTIF_CALL_HISTORY — инкрементальный пуш (MAX 26.19.2):
                // {action: ADD|REMOVE, callHistorySync, prevCallHistorySync,
                //  callHistoryItems, historyIds}. Формат из декомпиляции APK.
                handleCallHistoryNotif(data.payload);
                return;
            }
            if (data.opcode === 164 && data.cmd === 256) {
                // CALL_HISTORY_CLEAR выполнен
                _callHistory = [];
                _callHistorySync = 0;
                renderCallsList();
                return;
            }
            if (data.opcode === 79) {
                // videoChatHistory — история звонков
                if (data.cmd === 256) {
                    handleCallHistoryResponse(data.payload);
                } else {
                    document.getElementById('callsList').innerHTML =
                        '<div style="padding:16px;color:#888;font-size:13px;text-align:center;">Не удалось загрузить историю звонков</div>';
                }
                return;
            }
            if (data.opcode === 96 && data.cmd === 256) {
                // sessionsInfo — список активных сессий
                handleSessionsListResponse(data.payload);
                return;
            }
            if (data.opcode === 97) {
                // sessionsClose — завершение остальных сессий
                if (data.cmd === 256) {
                    log('✅ Остальные сессии завершены', 'success');
                    loadSessions();
                } else {
                    log('❌ Не удалось завершить сессии: ' + (data.payload?.localizedMessage || ''), 'error');
                }
                return;
            }
            if (
                data.opcode === 272 ||
                data.opcode === 274 ||
                data.opcode === 275 ||
                data.opcode === 276 ||
                data.opcode === 277
            ) {
                // foldersGet / foldersUpdate / foldersReorder / foldersDelete / notifFolders(push).
                // Только foldersGet (272) присылает ПОЛНЫЙ список и должен
                // заменить локальный кэш целиком — остальные лишь
                // добавляют/обновляют одну папку (см. handleFoldersListResponse).
                if (data.cmd === 256 || data.opcode === 277) {
                    handleFoldersListResponse(data.payload, { replace: data.opcode === 272 });
                } else {
                    log(
                        '❌ Ошибка папок: ' + (data.payload?.localizedMessage || 'сервер отклонил запрос'),
                        'error'
                    );
                }
                return;
            }
            if (data.opcode === 27 && data.cmd === 256) {
                // assetsUpdate — секции стикеров (новые паки + недавние + избранное)
                handleAssetsUpdateResponse(data.payload);
                return;
            }
            if (data.opcode === 26 && data.cmd === 256) {
                // assetsGet — донагрузка страницы NEW_STICKER_SETS (пагинация, marker)
                const page = data.payload;
                if (page && Array.isArray(page.stickerSets) && page.stickerSets.length) {
                    page.stickerSets.forEach((id) => {
                        if (!stickerSetOrder.includes(id)) stickerSetOrder.push(id);
                    });
                    const missing = page.stickerSets.filter((id) => !stickerSetsById[id]);
                    if (missing.length) {
                        queueStickerFetch({ type: 'STICKER_SET', ids: missing }, 'favSetMeta');
                    }
                }
                return;
            }
            if (data.opcode === 28 && data.cmd === 256) {
                // assetsGetByIds — метаданные паков ИЛИ сами стикеры набора/вкладки
                // (см. stickerFetchInFlight/stickerFetchQueue — строгая очередь,
                // без гонки между несколькими одновременными запросами)
                handleAssetsGetByIdsResponse(data.payload);
                return;
            }
            if ((data.opcode === 29 || data.opcode === 259) && data.cmd === 256) {
                // assetsAdd/assetsRemove (избранные стикерпаки) — состояние уже
                // обновлено оптимистично в toggleFavoriteStickerSet.
                return;
            }
            if (data.opcode === 130 && data.payload) {
                const p = data.payload;
                if (p.chatId != null && p.userId != null && p.mark != null) {
                    const chat = chatsById[p.chatId];
                    if (chat) {
                        if (!chat.participants) chat.participants = {};
                        chat.participants[p.userId] = p.mark;
                        if (p.chatId === currentChatId) {
                            document.querySelectorAll('#messagesList .msg-bubble.own').forEach((bubble) => {
                                const msgId = bubble.dataset.msgId;
                                const statusEl = bubble.querySelector('.msg-status');
                                if (statusEl && msgId != null) {
                                    try {
                                        if (BigInt(msgId) <= BigInt(p.mark)) {
                                            statusEl.outerHTML = '<span class="msg-status read">✓✓</span>';
                                        }
                                    } catch (e) {}
                                }
                            });
                        }
                    }
                }
                return;
            }
            if (data.opcode === 129 && data.payload) {
                const p = data.payload;
                if (p.chatId != null && p.userId != null) markTypingActivity(p.chatId, p.userId, p.type);
                return;
            }
            if (data.opcode === 132 && data.payload) {
                const uid = data.payload.userId;
                const p = data.payload.presence;

                if (uid != null && p) {
                    // Обновляем текущий статус (seen — эпоха в мс, как и
                    // остальные таймстемпы в протоколе MAX).
                    presenceById[uid] = {
                        online: p.status === 1,
                        seen: p.seen || 0,
                    };
                    schedulePresenceSave();

                    // Шапка личного чата, если сейчас открыт диалог с этим человеком.
                    if (currentChatId) {
                        const chat = chatsById[currentChatId];
                        if (chat && chat.type === 'DIALOG' && otherParticipantId(chat) == uid) {
                            const statusEl = document.getElementById('chatDetailStatus');
                            if (statusEl && !isBotChat(chat)) {
                                if (p.status === 1) {
                                    statusEl.textContent = 'в сети';
                                    statusEl.style.color = '#4caf50';
                                } else {
                                    statusEl.textContent = formatLastSeen(p.seen || 0) || 'не в сети';
                                    statusEl.style.color = '';
                                }
                            }
                        }
                    }

                    // Строка этого человека в открытом списке участников группы.
                    const memberRow = document.querySelector(
                        `.member-row[data-member-id="${uid}"] .member-status`
                    );
                    if (memberRow) {
                        const statusText = presenceStatusText(uid);
                        memberRow.textContent = statusText;
                        memberRow.style.display = statusText ? '' : 'none';
                    }

                    // Открытый мини-профиль этого же участника.
                    if (openMemberProfileId === uid) {
                        const subEl = document.getElementById('chatProfileSub');
                        if (subEl) subEl.textContent = presenceStatusText(uid) || '⚪ не в сети';
                    }
                }
                return;
            }

            // notifMessage — новое входящее сообщение в реальном времени
            if (data.opcode === 91 && data.payload && Array.isArray(data.payload.commentsInfoUpdates)) {
                const cid = data.payload.chatId ?? currentChatId;
                if (cid != null) applyCommentsInfoUpdates(cid, data.payload.commentsInfoUpdates);
                return;
            }
            if (data.opcode === 128 && data.payload) {
                const msg = data.payload.message || data.payload;
                const chatId = data.payload.chatId ?? msg.chatId;
                if (chatId == null) return;

                const commentPostId = commentPostIdOf(data.payload, msg);
                if (commentPostId != null) {
                    handleCommentPush(chatId, commentPostId, msg);
                    return;
                }

                await e2ePreprocessMessage(msg, chatId);

                if (chatsById[chatId]) {
                    chatsById[chatId].lastMessage = msg;
                    chatsById[chatId].lastEventTime = msg.time || Date.now();
                    // Поднимаем чат наверх списка сразу — раньше это
                    // тоже (как и для своих отправленных) происходило
                    // только после полной пересинхронизации/
                    // перезагрузки страницы, а не сразу по приходу
                    // сообщения.
                    if (msg.sender !== selfId && chatId !== currentChatId) {
                        chatsById[chatId].newMessages = (chatsById[chatId].newMessages || 0) + 1;
                    }
                    chatsSortedCache = sortChatsForDisplay(chatsSortedCache);
                    renderChatsList();
                }

                // Функция для очистки текста от HTML-тегов
                const stripHtml = (html) => {
                    const tmp = document.createElement('DIV');
                    tmp.innerHTML = html;
                    return tmp.textContent || tmp.innerText || '';
                };

                const chatDetailOpen = !document
                    .getElementById('chatDetailSection')
                    .classList.contains('hidden');

                if (chatId === currentChatId && chatDetailOpen) {
                    const list = document.getElementById('messagesList');
                    const el = createMessageElement(msg);
                    insertMessageInOrder(list, el);
                    reconcileDateSeparators(list);
                    list.scrollTop = list.scrollHeight;
                    // Сообщение видно прямо сейчас в открытом чате — читаем.
                    sendReadMark(chatId, msg);
                } else if (msg.sender !== selfId) {
                    // Чат не открыт — показываем системное уведомление
                    const chat = chatsById[chatId];
                    const senderName = chat ? chatDisplayName(chat) : 'Новое сообщение';

                    if ('Notification' in window && Notification.permission === 'granted') {
                        const avatar = chat ? chatAvatarUrl(chat) : null;
                        const icon = avatar && avatar.startsWith('http') ? avatar : undefined;

                        // Очищаем имя и текст сообщения от тегов перед отправкой в Notification
                        const cleanSenderName = stripHtml(senderName);
                        const cleanBodyText = getNotifPreviewEnabled()
                            ? msg.text
                                ? stripHtml(msg.text)
                                : '📎 Вложение'
                            : 'Новое сообщение';

                        const n = new Notification(cleanSenderName, {
                            body: cleanBodyText,
                            icon,
                        });

                        n.onclick = () => {
                            window.focus();
                            if (chatsById[chatId]) openChat(chatId);
                        };
                    }
                }

                return;
            }

            // notifMsgDelete — сообщение удалено (у себя или у всех).
            // Не убираем его из истории, а помечаем как удалённое,
            // чтобы оно осталось видно (красным, с плашкой «Удалено»),
            // как в клиентах с историей удалений.
            if ((data.opcode === 142 || data.opcode === 140) && data.payload) {
                const p = data.payload;
                const chatId = p.chatId ?? p.chat?.id;
                const ids = (p.messageIds || (p.messageId != null ? [p.messageId] : [])).map((id) =>
                    String(id)
                );
                if (chatId == null || !ids.length) return;

                markMessagesDeleted(chatId, ids);
                return;
            }
        } catch (err) {
            console.error('[ws error]', err);
        }
    };
    ws.onclose = () => {
        isConnected = false;
        if (pingInterval) clearInterval(pingInterval);
        setStatus('Отключено', 'error');
        showConnBanner('Переподключение...', false);
        document.getElementById('connectionBadge').textContent = 'Нет сети';
        document.getElementById('connectionBadge').className = 'badge offline';
        log('🔌 Отключено', 'error');
        const delay = 300;
        reconnectAttempts++;
        if (reconnectAttempts <= MAX_RECONNECT_ATTEMPTS) {
            log('🔄 Переподключение...', 'info');
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(connect, delay);
        } else {
            log('❌ Достигнут лимит попыток переподключения', 'error');
            showOfflineCachedChats();
        }
    };
}
