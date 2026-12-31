// ========================================
// Комментарии к постам каналов (формат: Komet comments.dart)
//   COMMENTS_INFO 91 {chatId, postIds:[...]} -> {commentsInfoUpdates:[{postId, commentsInfo:{totalCount}}]}
//   история:  CHAT_HISTORY 49 {chatId, postId, from, forward, backward, getMessages:true}
//   отправка: MSG_SEND 64 {chatId, postId, message:{text, cid, elements, attaches}, notify}
//   новые комментарии приходят push-ом 128 с postId, счётчики — push-ом 91
// ========================================
const commentCounts = new Map(); // 'chatId:postId' -> totalCount
const commentInfoRequested = new Set();
let commentsCtx = null; // { chatId, postId, items: Map(id -> msg), els }

const commentKey = (chatId, postId) => chatId + ':' + postId;
const numIfSafe = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : v);

function commentsLabel(n) {
    const m10 = n % 10,
        m100 = n % 100;
    if (!n) return 'Оставить комментарий';
    if (m10 === 1 && m100 !== 11) return n + ' комментарий';
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return n + ' комментария';
    return n + ' комментариев';
}

function paintCommentsLink(el) {
    const key = commentKey(el.dataset.chatId, el.dataset.postId);
    if (!commentCounts.has(key)) return;
    el.innerHTML =
        icon('chat', 15) + '<span>' + escapeHtml(commentsLabel(commentCounts.get(key))) + '</span>';
    el.classList.add('ready');
}

function repaintCommentLinks(chatId, postId) {
    document
        .querySelectorAll(`#messagesList .msg-comments[data-chat-id="${chatId}"][data-post-id="${postId}"]`)
        .forEach(paintCommentsLink);
}

function applyCommentsInfoUpdates(chatId, updates) {
    (updates || []).forEach((u) => {
        if (!u || u.postId == null || !u.commentsInfo) return;
        const raw = u.commentsInfo.totalCount;
        const n = typeof raw === 'number' ? raw : parseInt(raw, 10);
        if (!Number.isFinite(n)) return;
        commentCounts.set(commentKey(chatId, String(u.postId)), n);
        repaintCommentLinks(chatId, String(u.postId));
    });
}

async function hydrateComments(list) {
    const chat = chatsById[currentChatId];
    if (!chat || chat.type !== 'CHANNEL') return;
    const chatId = currentChatId;
    const els = Array.from((list || document).querySelectorAll('.msg-comments[data-post-id]'));
    const pending = [];
    els.forEach((el) => {
        const key = commentKey(chatId, el.dataset.postId);
        if (commentCounts.has(key)) {
            paintCommentsLink(el);
            return;
        }
        if (commentInfoRequested.has(key)) return;
        commentInfoRequested.add(key);
        pending.push(el.dataset.postId);
    });
    for (let i = 0; i < pending.length; i += 30) {
        const batch = pending.slice(i, i + 30);
        const res = await apiCall(91, { chatId, postIds: batch.map(numIfSafe) });
        if (res.ok && res.payload) applyCommentsInfoUpdates(chatId, res.payload.commentsInfoUpdates);
        // не пришло — не показываем ссылку (у поста комментарии, судя по всему, выключены);
        // ключ остаётся в requested, чтобы не долбить сервер повторно
    }
}

function commentSenderName(m) {
    if (m.sender === selfId) return 'Вы';
    const c = contactsById[m.sender];
    return (c && (c.name || c.firstName)) || 'Участник';
}

function commentAuthorsNeeded(msgs) {
    const missing = [];
    msgs.forEach((m) => {
        const id = m.sender;
        if (
            id != null &&
            id !== selfId &&
            !contactsById[id] &&
            !requestedContactIds.has(id) &&
            !missing.includes(id)
        )
            missing.push(id);
    });
    if (missing.length) {
        missing.forEach((id) => requestedContactIds.add(id));
        send(32, { contactIds: missing });
        setTimeout(paintCommentsList, 1500);
    }
}

function paintCommentsList() {
    if (!commentsCtx || !commentsCtx.listEl || !commentsCtx.listEl.isConnected) return;
    const box = commentsCtx.listEl;
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const msgs = Array.from(commentsCtx.items.values()).sort((a, b) => (a.time || 0) - (b.time || 0));
    if (!msgs.length) {
        box.innerHTML = '<div class="cm-empty">Комментариев пока нет</div>';
        return;
    }
    box.innerHTML = msgs
        .map((m) => {
            const own = m.sender === selfId;
            const hasText = !!(m.text && String(m.text).trim());
            const body = hasText
                ? buildMessageTextHtml(m)
                : Array.isArray(m.attaches) && m.attaches.length
                  ? icon('clip', 14) + ' Вложение'
                  : '';
            const time = m.time
                ? new Date(m.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                : '';
            return `<div class="cm-item${own ? ' own' : ''}"><div class="cm-name">${escapeHtml(commentSenderName(m))}</div><div>${body}</div><div class="cm-time">${time}</div></div>`;
        })
        .join('');
    if (stick) box.scrollTop = box.scrollHeight;
}

function addCommentToCtx(msg) {
    if (!commentsCtx || msg == null || msg.id == null) return;
    commentsCtx.items.set(String(msg.id), msg);
    commentAuthorsNeeded([msg]);
    paintCommentsList();
}

async function openComments(chatId, postId) {
    const back = mxModal(`
        <div class="mx-sheet">
            <div class="mx-sheet-head"><span>Комментарии</span><button type="button" id="cmClose" aria-label="Закрыть">×</button></div>
            <div class="cm-list" id="cmList"><div class="cm-empty">Загрузка…</div></div>
            <div class="cm-input"><input type="text" id="cmText" placeholder="Комментарий" maxlength="4000"><button type="button" id="cmSend" aria-label="Отправить">${icon('forward', 18)}</button></div>
        </div>`);
    back.firstElementChild.style.padding = '0';
    const ctx = { chatId, postId, items: new Map(), listEl: back.querySelector('#cmList') };
    commentsCtx = ctx;
    const close = () => {
        back.remove();
        if (commentsCtx === ctx) commentsCtx = null;
    };
    back.querySelector('#cmClose').onclick = close;
    back.addEventListener('mousedown', (e) => {
        if (e.target === back && commentsCtx === ctx) commentsCtx = null;
    });

    const input = back.querySelector('#cmText');
    const sendBtn = back.querySelector('#cmSend');
    const doSend = async () => {
        const text = input.value.trim();
        if (!text) return;
        sendBtn.disabled = true;
        const res = await apiCall(64, {
            chatId,
            postId: numIfSafe(postId),
            message: { text, cid: -Date.now(), elements: [], attaches: [] },
            notify: true,
        });
        sendBtn.disabled = false;
        if (!res.ok) {
            const p = res.payload || {};
            mxToast(p.localizedMessage || p.message || 'Не удалось отправить комментарий');
            return;
        }
        input.value = '';
        const sent = res.payload && res.payload.message;
        if (sent && commentsCtx === ctx) addCommentToCtx(sent);
        const key = commentKey(chatId, postId);
        commentCounts.set(key, (commentCounts.get(key) || 0) + 1);
        repaintCommentLinks(chatId, postId);
    };
    sendBtn.onclick = doSend;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            doSend();
        }
    });

    const res = await apiCall(49, {
        chatId,
        postId: numIfSafe(postId),
        from: Date.now() + 86400000,
        forward: 0,
        backward: 50,
        getMessages: true,
    });
    if (commentsCtx !== ctx) return;
    const msgs = res.ok && res.payload && Array.isArray(res.payload.messages) ? res.payload.messages : null;
    if (!msgs) {
        ctx.listEl.innerHTML = '<div class="cm-empty">Не удалось загрузить комментарии</div>';
        return;
    }
    msgs.forEach((m) => {
        if (m && m.id != null) ctx.items.set(String(m.id), m);
    });
    commentAuthorsNeeded(msgs);
    paintCommentsList();
    ctx.listEl.scrollTop = ctx.listEl.scrollHeight;
}

// Push 128 с postId — это комментарий, а не сообщение чата: в основной
// список его вставлять нельзя.
function commentPostIdOf(payload, msg) {
    const link = msg && msg.link;
    const v = payload.postId ?? (link && link.postId) ?? (msg && msg.postId);
    return v == null || v === '' ? null : String(v);
}

function handleCommentPush(chatId, postId, msg) {
    const key = commentKey(chatId, postId);
    if (commentCounts.has(key)) {
        const already = commentsCtx && commentsCtx.items.has(String(msg.id));
        if (!already && msg.sender !== selfId) commentCounts.set(key, commentCounts.get(key) + 1);
        repaintCommentLinks(chatId, postId);
    }
    if (commentsCtx && commentsCtx.chatId === chatId && commentsCtx.postId === postId) addCommentToCtx(msg);
}

document.getElementById('messagesList').addEventListener('click', function (e) {
    const link = e.target.closest && e.target.closest('.msg-comments.ready');
    if (!link) return;
    e.stopPropagation();
    openComments(Number(link.dataset.chatId) || link.dataset.chatId, link.dataset.postId);
});
