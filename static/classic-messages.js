// ========================================
// ОФЛАЙН-РЕЖИМ: показываем чаты, сохранённые в файл на диске,
// когда нет сети и лимит попыток переподключения исчерпан.
// ========================================

function cacheChatsToDisk() {
    try {
        const data = {
            chats: Object.values(chatsById),
            contacts: Object.values(contactsById),
            savedAt: Date.now(),
        };
        fetch('/api/chats-cache', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        }).catch(() => {});
    } catch (e) {
        /* сохранение кэша не критично — молча пропускаем */
    }
}

// Держим в памяти последние 20 сообщений на чат и синхронизируем их
// на диск (зашифрованно, на бэкенде), чтобы при следующем офлайн-запуске
// можно было открыть чат и увидеть хотя бы недавнюю переписку.
const MESSAGES_CACHE_LIMIT = 20;

// ID удалённых сообщений по чатам — отдельно от messagesByChatId,
// т.к. при обычном (не офлайн) открытии чата список сообщений всегда
// перезапрашивается заново с сервера (send(49, ...)), и сервер, разумеется,
// ничего не знает о нашей локальной пометке "удалено, но оставить видимым
// с плашкой" — он просто присылает сообщение как обычно. Раньше это
// приводило к тому, что удалённое сообщение при следующем открытии чата
// визуально "воскресало", как будто удаление не сохранилось. Теперь при
// открытии чата мы заранее подгружаем эти ID с диска (preloadDeletedIdsForChat)
// и переприменяем пометку к свежеполученным сообщениям в renderMessages.
const deletedIdsByChatId = {};

// Весь дисковый кэш одним запросом при старте — дальше чаты
// открываются из памяти без ожидания.
let messagesCachePreload = null;
function preloadMessagesCache() {
    if (!messagesCachePreload) {
        messagesCachePreload = fetch('/api/messages-cache')
            .then((res) => res.json())
            .then((json) => {
                Object.entries(json.data || {}).forEach(([chatId, entry]) => {
                    const arr = messagesByChatId[chatId] || (messagesByChatId[chatId] = []);
                    const ids = new Set(arr.map((m) => String(m.id)));
                    (entry.messages || []).forEach((m) => {
                        if (!ids.has(String(m.id))) arr.push(m);
                    });
                    arr.sort((a, b) => (a.time || 0) - (b.time || 0));
                    const deleted = deletedIdsByChatId[chatId] || (deletedIdsByChatId[chatId] = new Set());
                    arr.forEach((m) => {
                        if (m.deleted) deleted.add(String(m.id));
                    });
                });
            })
            .catch(() => {
                messagesCachePreload = null;
            });
    }
    return messagesCachePreload;
}

async function markMessagesDeleted(chatId, messageIds) {
    if (chatId == null || !messageIds || !messageIds.length) return;
    const idSet = new Set(messageIds.map(String));

    const deletedSet = deletedIdsByChatId[chatId] || (deletedIdsByChatId[chatId] = new Set());
    idSet.forEach((id) => deletedSet.add(id));

    // Помечаем в кэше сообщений чата (используется и офлайн-кэшем).
    // ВАЖНО: раньше запись на диск происходила только если
    // messagesByChatId[chatId] уже существовал — если удаление
    // случалось раньше первой updateMessagesCache() для этого чата,
    // arr был undefined и пометка "удалено" не сохранялась на диск
    // вообще, оставаясь только в памяти (deletedIdsByChatId) и
    // пропадая после перезагрузки/переоткрытия чата.
    const arr = messagesByChatId[chatId] || (messagesByChatId[chatId] = []);
    arr.forEach((m) => {
        if (idSet.has(String(m.id))) m.deleted = true;
    });
    if (!isOfflineCacheMode) await cacheMessagesToDisk(chatId, arr);

    // Обновляем уже отрисованные пузыри, если чат открыт сейчас.
    if (chatId === currentChatId) {
        idSet.forEach((id) => {
            const bubble = document.querySelector(`#messagesList .msg-bubble[data-msg-id="${id}"]`);
            if (!bubble || bubble.classList.contains('deleted')) return;
            bubble.classList.add('deleted');
            const timeEl = bubble.querySelector('.msg-time');
            if (timeEl && !timeEl.querySelector('.msg-deleted-badge')) {
                const badge = document.createElement('span');
                badge.className = 'msg-deleted-badge';
                badge.innerHTML = icon('trash', 12) + ' Удалено';
                timeEl.insertBefore(badge, timeEl.firstChild);
            }
        });
    }
}

// Откатывает пометку "удалено", проставленную оптимистично в
// markMessagesDeleted, если сервер в итоге ответил ошибкой.
function unmarkMessagesDeleted(chatId, messageIds) {
    if (chatId == null || !messageIds || !messageIds.length) return;
    const idSet = new Set(messageIds.map(String));

    const deletedSet = deletedIdsByChatId[chatId];
    if (deletedSet) idSet.forEach((id) => deletedSet.delete(id));

    const arr = messagesByChatId[chatId];
    if (arr) {
        arr.forEach((m) => {
            if (idSet.has(String(m.id))) m.deleted = false;
        });
        if (!isOfflineCacheMode) cacheMessagesToDisk(chatId, arr);
    }

    if (chatId === currentChatId) {
        idSet.forEach((id) => {
            const bubble = document.querySelector(`#messagesList .msg-bubble[data-msg-id="${id}"]`);
            if (!bubble) return;
            bubble.classList.remove('deleted');
            const badge = bubble.querySelector('.msg-deleted-badge');
            if (badge) badge.remove();
        });
    }
}

function updateMessagesCache(chatId, newMessages) {
    if (chatId == null || !newMessages || !newMessages.length) return;
    const arr = messagesByChatId[chatId] || (messagesByChatId[chatId] = []);
    const ids = new Set(arr.map((m) => String(m.id)));
    newMessages.forEach((m) => {
        if (!ids.has(String(m.id))) {
            arr.push(m);
            ids.add(String(m.id));
        }
    });
    arr.sort((a, b) => (a.time || 0) - (b.time || 0));
    if (arr.length > MESSAGES_CACHE_LIMIT) {
        arr.splice(0, arr.length - MESSAGES_CACHE_LIMIT);
    }
    if (!isOfflineCacheMode) {
        cacheMessagesToDisk(chatId, arr);
    }
}

async function cacheMessagesToDisk(chatId, messages) {
    try {
        await fetch('/api/messages-cache', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId, messages }),
        });
    } catch (e) {
        /* сохранение кэша не критично — молча пропускаем */
    }
}

// Показывает сохранённые сообщения чата (из памяти, пришедшей с диска).
async function loadCachedMessagesForChat(chatId) {
    await preloadMessagesCache();
    if (chatId !== currentChatId) return;
    const cached = messagesByChatId[chatId];
    if (cached && cached.length) {
        await renderMessages({ messages: cached.slice() }, false);
    } else {
        log('ℹ️ Нет сохранённых сообщений для этого чата', 'info');
    }
}

preloadMessagesCache();

function removeOfflineBanner() {
    document.getElementById('offlineCacheBanner')?.remove();
}

function insertOfflineBanner(savedAt) {
    removeOfflineBanner();
    const list = document.getElementById('chatsList');
    if (!list || !list.parentNode) return;
    const banner = document.createElement('div');
    banner.id = 'offlineCacheBanner';
    banner.className = 'offline-cache-banner';
    const when = savedAt ? new Date(savedAt).toLocaleString() : '';
    banner.innerHTML = `<span class="offline-cache-banner-icon">📡</span><span>Нет соединения — показаны сохранённые чаты${when ? ' <span class="offline-cache-banner-time">(на ' + when + ')</span>' : ''}</span>`;
    list.parentNode.insertBefore(banner, list);
}

async function showOfflineCachedChats() {
    if (offlineBannerShown) return;
    // ВАЖНО: раньше оверлей загрузки скрывался только если в кэше
    // реально были сохранённые чаты — если пользователь уже был
    // авторизован (валидный токен), но локального кэша чатов ещё
    // не было (или он пуст), приложение так и оставалось на экране
    // загрузки навсегда при отсутствии интернета. Теперь оверлей
    // скрываем и показываем UI в любом случае.
    hideLoadingOverlay();
    try {
        const res = await fetch('/api/chats-cache');
        const json = await res.json();
        offlineBannerShown = true;
        isOfflineCacheMode = true;
        showAuthenticatedUI();
        if (!json.success || !json.data || !(json.data.chats || []).length) {
            log('ℹ️ Сохранённых чатов для офлайн-режима нет', 'info');
            insertOfflineBanner();
            return;
        }
        renderChats(json.data);
        insertOfflineBanner(json.data.savedAt);
        log('📦 Показаны сохранённые чаты (офлайн-режим)', 'info');
    } catch (e) {
        log('❌ Не удалось загрузить сохранённые чаты: ' + e.message, 'error');
        offlineBannerShown = true;
        isOfflineCacheMode = true;
        showAuthenticatedUI();
        insertOfflineBanner();
    }
}

// Экспортирует то, что сейчас загружено в #messagesList (видимое +
// подгруженное скроллом вверх), в обычный текстовый файл —
// дата/время, отправитель, текст; вложения помечаются по типу без
// содержимого (фото/файлы качать отдельно, это только текстовый лог).
function exportChatAction(chatId) {
    const back = mxModal(`
        <h4>Экспорт переписки</h4>
        <div style="font-size:13px;color:var(--tg-text-secondary,#888);margin-bottom:8px;">ZIP — вся доступная история. Текст, Markdown и HTML — загруженная часть.</div>
        <button type="button" class="mx-reason" id="expZip">ZIP с фотографиями и видео</button>
        <button type="button" class="mx-reason" id="expTxt">Текст (.txt)</button>
        <button type="button" class="mx-reason" id="expMd">Markdown (.md), с жирным/курсивом</button>
        <button type="button" class="mx-reason" id="expHtml">HTML — с уже загруженными фото</button>
        <div class="mx-row"><button type="button" class="mx-btn" id="expCancel">Отмена</button></div>`);
    back.querySelector('#expCancel').onclick = () => back.remove();
    back.querySelector('#expZip').onclick = async () => {
        back.remove();
        const { exportChat } = await import('./tg/mx-ui-export.js');
        await exportChat(chatId, mxToast);
    };
    back.querySelector('#expTxt').onclick = () => {
        back.remove();
        runChatExport(chatId, 'txt');
    };
    back.querySelector('#expMd').onclick = () => {
        back.remove();
        runChatExport(chatId, 'md');
    };
    back.querySelector('#expHtml').onclick = () => {
        back.remove();
        runChatExport(chatId, 'html');
    };
}

// Простой HTML -> Markdown/plain-текст: только то форматирование,
// что реально встречается в .msg-text (buildMessageTextHtml уже
// использует <b>/<strong>, <i>/<em>, <code>, <br>), остальные теги
// просто снимаем. Никакого внешнего парсера — для этого объёма
// достаточно.
function msgHtmlToText(html, format) {
    if (!html) return '';
    const box = document.createElement('div');
    box.innerHTML = html;
    const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent;
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        const inner = Array.from(node.childNodes).map(walk).join('');
        const tag = node.tagName;
        if (format !== 'md') {
            return tag === 'BR' ? '\n' : inner;
        }
        if (tag === 'BR') return '\n';
        if (tag === 'B' || tag === 'STRONG') return `**${inner}**`;
        if (tag === 'I' || tag === 'EM') return `_${inner}_`;
        if (tag === 'CODE' || tag === 'PRE') return '`' + inner + '`';
        if (tag === 'A') return `[${inner}](${node.getAttribute('href') || ''})`;
        return inner;
    };
    return Array.from(box.childNodes).map(walk).join('').trim();
}

function attachKindsOf(bubble) {
    const kinds = [];
    if (bubble.querySelector('.msg-img, .lazy-media-placeholder')) kinds.push('фото');
    if (bubble.querySelector('.msg-poll')) kinds.push('опрос');
    if (bubble.querySelector('audio')) kinds.push('голосовое/аудио');
    if (bubble.querySelector('video')) kinds.push('видео');
    if (bubble.querySelector('.msg-file')) kinds.push('файл');
    return kinds;
}

function downloadTextFile(text, filename, mime) {
    const blob = new Blob(['\uFEFF' + text], { type: mime + ';charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// blob: URL живёт только в этой вкладке — чтобы фото открылось и
// после переноса файла на другое устройство, перекодируем в
// data:-URI (base64) прямо в HTML. Берём из уже загруженного <img>,
// заново с сервера не ходим (сознательно — тут только то, что и так
// есть на экране).
async function blobImgToDataUri(src) {
    try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    } catch (e) {
        return null;
    }
}

async function runChatExport(chatId, format) {
    const chat = chatsById[chatId];
    const list = document.getElementById('messagesList');
    if (!list) return;
    const bubbles = Array.from(list.querySelectorAll('.msg-bubble[data-msg-id]'));
    if (!bubbles.length) {
        mxToast('В этом чате пока ничего не загружено — прокрутите историю выше');
        return;
    }
    const chatName = chatDisplayName(chat) || String(chatId);
    const safeName = chatName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const dateTag = new Date().toISOString().slice(0, 10);

    if (format === 'html') {
        mxToast('Готовлю HTML, фото могут грузиться дольше…');
        const rows = [];
        for (const bubble of bubbles) {
            const ts = Number(bubble.dataset.msgTime) || 0;
            const when = ts ? new Date(ts).toLocaleString() : '';
            if (bubble.classList.contains('system-message')) {
                rows.push(`<div class="sys">${escapeHtml(bubble.textContent.trim())}</div>`);
                continue;
            }
            const nameEl = bubble.querySelector('.msg-sender-name');
            const sender = nameEl
                ? nameEl.textContent.trim()
                : bubble.classList.contains('own')
                  ? 'Вы'
                  : chatName;
            const textEl = bubble.querySelector('.msg-text');
            let bodyHtml = textEl ? textEl.innerHTML : '';
            const img = bubble.querySelector('.msg-img');
            let imgHtml = '';
            if (img && img.src) {
                const dataUri = await blobImgToDataUri(img.src);
                if (dataUri)
                    imgHtml = `<img src="${dataUri}" style="max-width:260px;border-radius:8px;display:block;margin-top:4px;">`;
            }
            if (!bodyHtml && !imgHtml) {
                const kinds = attachKindsOf(bubble);
                bodyHtml = escapeHtml(kinds.length ? `[${kinds.join(', ')}]` : '[вложение]');
            }
            const own = bubble.classList.contains('own');
            rows.push(
                `<div class="msg${own ? ' own' : ''}"><div class="meta">${escapeHtml(sender)} · ${escapeHtml(when)}</div><div class="body">${bodyHtml}</div>${imgHtml}</div>`
            );
        }
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(chatName)}</title><style>
            body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:0 auto;padding:16px;background:#f2f2f2;}
            .msg{background:#fff;border-radius:10px;padding:8px 12px;margin:8px 0;max-width:80%;}
            .msg.own{margin-left:auto;background:#e1ffc7;}
            .meta{font-size:12px;color:#888;margin-bottom:3px;}
            .sys{text-align:center;font-size:12px;color:#888;margin:10px 0;}
            </style></head><body><h2>${escapeHtml(chatName)}</h2>${rows.join('\n')}</body></html>`;
        downloadTextFile(html, `chat_${safeName}_${dateTag}.html`, 'text/html');
        mxToast(`Экспортировано сообщений: ${bubbles.length}`);
        return;
    }

    const lines = [];
    lines.push((format === 'md' ? '# ' : '') + 'Экспорт переписки: ' + chatName);
    lines.push('Сформировано: ' + new Date().toLocaleString());
    lines.push('Диапазон: только то, что было загружено в приложении на момент экспорта.');
    lines.push('');
    bubbles.forEach((bubble) => {
        const ts = Number(bubble.dataset.msgTime) || 0;
        const when = ts ? new Date(ts).toLocaleString() : '';
        if (bubble.classList.contains('system-message')) {
            lines.push(`[${when}] * ${bubble.textContent.trim()}`);
            return;
        }
        const nameEl = bubble.querySelector('.msg-sender-name');
        const sender = nameEl
            ? nameEl.textContent.trim()
            : bubble.classList.contains('own')
              ? 'Вы'
              : chatName;
        const textEl = bubble.querySelector('.msg-text');
        let body = textEl ? msgHtmlToText(textEl.innerHTML, format) : '';
        if (!body) {
            const kinds = attachKindsOf(bubble);
            body = kinds.length ? `[${kinds.join(', ')}]` : '[вложение]';
        }
        if (bubble.classList.contains('deleted') || bubble.querySelector('.msg-deleted-badge'))
            body += ' (удалено)';
        lines.push(format === 'md' ? `**[${when}] ${sender}:** ${body}` : `[${when}] ${sender}: ${body}`);
    });
    downloadTextFile(
        lines.join('\n'),
        `chat_${safeName}_${dateTag}.${format}`,
        format === 'md' ? 'text/markdown' : 'text/plain'
    );
    mxToast(`Экспортировано сообщений: ${bubbles.length}`);
}

function chatPreview(chat) {
    const draft = getDrafts()[chat.id];
    if (draft) return `✏️ Черновик: ${escapeHtml(draft.slice(0, 80))}`;
    const m = chat.lastMessage;
    if (!m) return '';
    const isTranslationKey = m.text && /^[a-z0-9]+(\.[a-z0-9]+)+$/i.test(m.text);
    const attach = m.attaches?.[0];
    if (attach?._type === 'CONTROL') {
        return attach.message || attach.shortMessage || 'Системное событие';
    }
    if (attach?._type === 'VIDEO') {
        return '🎬 Видео';
    }
    if (attach?._type === 'AUDIO') {
        return '🎤 Голосовое сообщение';
    }
    if (attach?._type === 'VIDEO' && attach?.videoType === 1) {
        return '⏺️ Видео-кружок';
    }
    if (attach?._type === 'GIF') {
        return '🎞️ GIF';
    }
    if (attach?._type === 'STICKER') {
        const emoji = Array.isArray(attach.tags) && attach.tags.length ? attach.tags[0] : '🖼️';
        return `${emoji} Стикер`;
    }
    if (m.text && !isTranslationKey) return m.text.slice(0, 80);
    if (attach) {
        const labels = {
            PHOTO: '🖼️ Фото',
            VIDEO: '🎬 Видео',
            GIF: '🎞️ GIF',
            FILE: '📎 ' + (attach.name || 'Файл'),
            CALL: attach.callType === 'VIDEO' ? '📞 Видеозвонок' : '📞 Звонок',
        };
        return labels[attach._type] || `[${attach._type}]`;
    }
    return '';
}

function buildStatusTicksHtml(m, chat) {
    try {
        if (chat?.type !== 'DIALOG') {
            return '<span class="msg-status sent">✓</span>';
        }
        const otherId = otherParticipantId(chat);
        if (!otherId) return '<span class="msg-status sent">✓</span>';
        const info = chat?.participants?.[otherId];
        let otherLastRead = null;
        if (typeof info === 'number' || typeof info === 'string') {
            otherLastRead = info;
        } else if (info && typeof info === 'object') {
            otherLastRead = info.lastReadMessageId ?? info.mark ?? info.readMark ?? null;
        }
        if (otherLastRead == null && chat?.readMarks) {
            otherLastRead = chat.readMarks[otherId] || null;
        }
        if (otherLastRead != null) {
            try {
                if (BigInt(m.id) <= BigInt(otherLastRead)) {
                    return '<span class="msg-status read">✓✓</span>';
                }
            } catch (e) {}
        }
        return '<span class="msg-status sent">✓</span>';
    } catch (err) {
        return '<span class="msg-status sent">✓</span>';
    }
}

function buildReactionsHtml(m) {
    try {
        const counts = m.reactionInfo?.counters || [];
        let badges = '';
        if (Array.isArray(counts)) {
            counts.forEach((r) => {
                const emoji = r.reaction || '🚫';
                const count = r.count ?? 1;
                const mine = m.reactionInfo?.yourReaction === emoji ? ' mine' : '';
                const imgSrc = EMOJI_CDN_URLS[emoji];
                let inner;
                if (imgSrc) {
                    inner = `<img src="${imgSrc}" alt="${escapeHtml(emoji)}" style="width:16px;height:16px;vertical-align:middle;" onerror="this.style.display='none';this.parentElement.textContent='${escapeHtml(emoji)}';"> ${count}`;
                } else {
                    inner = `${escapeHtml(emoji)} ${count}`;
                }
                badges += `<span class="reaction-badge${mine}" data-emoji="${escapeHtml(emoji)}" data-msg-id="${m.id}" onclick="handleReactionBadgeClick(this)" style="cursor:pointer;">${inner}</span>`;
            });
        }
        return badges ? `<div class="msg-reactions">${badges}</div>` : '';
    } catch (err) {
        return '';
    }
}

function sendReaction(m, emoji) {
    if (currentChatId == null) return;
    const info = m.reactionInfo || { counters: [] };
    const counters = Array.isArray(info.counters) ? info.counters.slice() : [];
    const prevMine = info.yourReaction;
    const cancel = prevMine === emoji;

    function bump(e, delta) {
        const idx = counters.findIndex((c) => c.reaction === e);
        if (idx >= 0) {
            counters[idx] = { ...counters[idx], count: Math.max(0, (counters[idx].count || 0) + delta) };
            if (counters[idx].count <= 0) counters.splice(idx, 1);
        } else if (delta > 0) {
            counters.push({ reaction: e, count: 1 });
        }
    }

    if (prevMine) bump(prevMine, -1);
    if (!cancel) bump(emoji, 1);

    // Оптимистичное обновление — как в Telegram, без ожидания ответа сервера.
    m.reactionInfo = { counters, yourReaction: cancel ? null : emoji };
    const old = document.querySelector(`.msg-bubble[data-msg-id="${m.id}"]`);
    if (old) old.replaceWith(createMessageElement(m));

    if (cancel) {
        send(179, { chatId: currentChatId, messageId: m.id });
    } else {
        send(178, { chatId: currentChatId, messageId: m.id, reaction: { reactionType: 'EMOJI', id: emoji } });
    }
}
function handleReactionBadgeClick(el) {
    const msgId = el.dataset.msgId;
    const emoji = el.dataset.emoji;
    if (!msgId || !emoji) return;
    // Находим сообщение в кэше текущего чата
    const messages = messagesByChatId[currentChatId];
    if (!messages) return;
    const m = messages.find((msg) => String(msg.id) === String(msgId));
    if (!m) return;
    sendReaction(m, emoji);
}

// ---- Панель выбора реакции по двойному тапу на сообщение ----
// Полный список — все эмодзи из EMOJI_CDN_URLS (тот же источник,
// что и уже стоящие на сообщениях бейджи реакций), картинками,
// а не системным эмодзи-шрифтом — на части устройств/шрифтов
// системные эмодзи рисуются мелко/чёрно-белым контуром, картинки
// выглядят одинаково везде. Панель скроллится, если список не
// помещается на экран.

let _reactionPickerEls = null;
let _reactionPickerOpenedAt = 0;
function _ensureReactionPickerEls() {
    if (_reactionPickerEls) return _reactionPickerEls;
    const backdrop = document.createElement('div');
    backdrop.id = 'reactionPickerBackdrop';
    const popup = document.createElement('div');
    popup.id = 'reactionPickerPopup';
    document.body.appendChild(backdrop);
    document.body.appendChild(popup);
    const dismiss = () => {
        if (Date.now() - _reactionPickerOpenedAt < 400) return;
        hideReactionPicker();
    };
    backdrop.addEventListener('click', dismiss);
    backdrop.addEventListener('touchstart', dismiss, { passive: true });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hideReactionPicker();
    });
    _reactionPickerEls = { backdrop, popup };
    return _reactionPickerEls;
}

function hideReactionPicker() {
    if (!_reactionPickerEls) return;
    _reactionPickerEls.backdrop.classList.remove('active');
    _reactionPickerEls.popup.classList.remove('active');
}

function showReactionPicker(x, y, m) {
    const { backdrop, popup } = _ensureReactionPickerEls();
    _reactionPickerOpenedAt = Date.now();
    popup.innerHTML = '';
    Object.keys(EMOJI_CDN_URLS).forEach((emoji) => {
        const btn = document.createElement('div');
        btn.className = 'rp-emoji';
        const src = (typeof getEmojiSrc === 'function' ? getEmojiSrc(emoji) : null) || EMOJI_CDN_URLS[emoji];
        if (src) {
            const img = document.createElement('img');
            img.src = src;
            img.alt = emoji;
            img.onerror = function () {
                btn.innerHTML = '';
                btn.textContent = emoji;
            };
            btn.appendChild(img);
        } else {
            btn.textContent = emoji;
        }
        btn.onclick = () => {
            sendReaction(m, emoji);
            hideReactionPicker();
        };
        popup.appendChild(btn);
    });

    backdrop.classList.add('active');
    popup.classList.add('active');

    // Показываем сначала off-screen, чтобы измерить реальный размер
    // панели и потом аккуратно вписать её в экран у точки тапа —
    // иначе на узких мобильных экранах панель могла бы вылезать
    // за правый/нижний край.
    popup.style.left = '-9999px';
    popup.style.top = '-9999px';
    requestAnimationFrame(() => {
        const rect = popup.getBoundingClientRect();
        const margin = 8;
        let left = x - rect.width / 2;
        let top = y - rect.height - 12;
        left = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
        if (top < margin) top = y + 12; // не влезает сверху — показываем под пальцем
        top = Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin));
        popup.style.left = left + 'px';
        popup.style.top = top + 'px';
    });
}

// ---- Жесты на сообщении: свайп влево = ответить, долгое нажатие/тап
//      открывает панель действий (для стикера — свой набор кнопок) ----
const SWIPE_REPLY_THRESHOLD = 60;
const SWIPE_REPLY_MAX = 76;
const LONG_PRESS_MS = 450;
// На тач-экранах браузер после touchend ещё присылает "призрачные"
// mousedown/mouseup для совместимости со старым кодом — без этой
// отметки времени они срабатывали бы вторично и результат (например,
// повторная отправка стикера) дублировался.
let _lastTouchGestureAt = 0;

function attachMessageGestures(el, m, isOwn, stickerAttach) {
    el.style.position = 'relative';
    el.style.touchAction = 'pan-y';

    const replyIcon = document.createElement('span');
    replyIcon.textContent = '↩️';
    replyIcon.style.cssText =
        'position:absolute;top:50%;right:-30px;transform:translateY(-50%);font-size:16px;opacity:0;pointer-events:none;transition:opacity .1s;';
    el.appendChild(replyIcon);

    let startX = 0,
        startY = 0,
        dx = 0,
        swiping = false,
        longPressTimer = null,
        longPressFired = false;

    function clearLongPress() {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    }

    function resetSwipeVisuals() {
        el.style.transform = '';
        replyIcon.style.opacity = '0';
    }

    function onStart(x, y) {
        startX = x;
        startY = y;
        dx = 0;
        swiping = false;
        longPressFired = false;
        clearLongPress();
        longPressTimer = setTimeout(() => {
            longPressFired = true;
            showMessageActionPanel(startX, startY, m, isOwn);
        }, LONG_PRESS_MS);
    }

    function onMove(x, y) {
        const deltaX = x - startX;
        const deltaY = y - startY;
        if (!swiping && Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY)) {
            swiping = true;
            clearLongPress();
        }
        if (Math.abs(deltaX) > 6 || Math.abs(deltaY) > 6) clearLongPress();
        if (!swiping) return;
        dx = Math.max(-SWIPE_REPLY_MAX, Math.min(0, deltaX));
        el.style.transform = `translateX(${dx}px)`;
        replyIcon.style.opacity = String(Math.min(1, -dx / SWIPE_REPLY_THRESHOLD));
    }

    // Одиночный тап — что для обычного сообщения, что для стикера —
    // открывает одну и ту же панель действий; набор кнопок внутри
    // отличается (см. showMessageActionPanel: для стикера там нет
    // эмодзи-реакций, зато есть "Отправить ещё раз" и "Добавить
    // стикерпак"). Прямая переотправка стикера прямо по тапу убрана —
    // так удобнее случайно не запостить стикер второй раз.
    //
    // Порог полноценного свайпа (SWIPE_REPLY_THRESHOLD) — единственное,
    // что решает, был ли это "свайп-ответ". Раньше здесь дополнительно
    // проверялся флаг swiping, из-за чего обычный тап с небольшим
    // естественным дрожанием пальца (пара пикселей — на реальном
    // экране это норма, в отличие от эмулятора) переводил жест в
    // "режим свайпа", порог 60px не набирался, и тап целиком
    // "проглатывался" — не открывалась ни панель, ни ответ. Теперь
    // если полный порог не достигнут — это в любом случае тап.
    function onEnd() {
        clearLongPress();
        const triggered = dx <= -SWIPE_REPLY_THRESHOLD;
        resetSwipeVisuals();
        if (triggered) {
            replyToMessage(m);
        }
        // Короткий тап больше ничего не открывает (как в Telegram) —
        // панель действий/реакций доступна только по долгому
        // нажатию (см. onStart/longPressTimer). Раньше короткий тап
        // по любой части сообщения (кроме распознанных медиа-целей)
        // всё равно открывал панель — теперь она открывается только
        // через longPressFired, единообразно для всех сообщений,
        // включая обычный текст.
        swiping = false;
    }

    el.addEventListener(
        'touchstart',
        (e) => {
            _lastTouchGestureAt = Date.now();
            const t = e.touches[0];
            onStart(t.clientX, t.clientY);
        },
        { passive: true }
    );
    el.addEventListener(
        'touchmove',
        (e) => {
            _lastTouchGestureAt = Date.now();
            const t = e.touches[0];
            onMove(t.clientX, t.clientY);
        },
        { passive: true }
    );
    el.addEventListener('touchend', () => {
        _lastTouchGestureAt = Date.now();
        onEnd();
    });
    el.addEventListener('touchcancel', () => {
        _lastTouchGestureAt = Date.now();
        clearLongPress();
        resetSwipeVisuals();
        swiping = false;
    });

    // Мышь — только для десктопа. Если событие пришло сразу после
    // touch-жеста на этом же устройстве (браузер шлёт "призрачные"
    // mousedown/mouseup вслед за touchend) — игнорируем, чтобы не
    // выполнить то же самое действие дважды.
    let mouseDown = false;
    el.addEventListener('mousedown', (e) => {
        if (Date.now() - _lastTouchGestureAt < 700) return;
        mouseDown = true;
        onStart(e.clientX, e.clientY);
    });
    el.addEventListener('mousemove', (e) => {
        if (!mouseDown) return;
        onMove(e.clientX, e.clientY);
    });
    window.addEventListener('mouseup', () => {
        if (!mouseDown) return;
        mouseDown = false;
        onEnd();
    });
}

// Повторно отправляет тот же стикер в текущий чат по одиночному тапу
// на уже полученный/отправленный стикер (быстрый способ переиспользовать
// стикер, как двойной тап в Телеграме).
function resendStickerAttach(attach) {
    if (currentChatId == null || activeBotChatId) return;
    // В реальном вложении сообщения поле называется stickerId, а не id
    // (см. пример payload'а: {"setId":1102,"stickerId":2471246,...}) —
    // раньше был обратный приоритет (id ?? stickerId), и если у вложения
    // случайно оказывался ещё и левый "id" (общий для разных типов
    // вложений), пересылался не тот стикер.
    const stickerId = attach.stickerId ?? attach.id;
    if (stickerId == null) return;
    send(64, {
        chatId: currentChatId,
        message: { text: '', cid: Date.now(), attaches: [{ _type: 'STICKER', stickerId }] },
        notify: true,
    });
}

const QUICK_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

let _msgActionPanelEls = null;
let _msgActionPanelOpenedAt = 0;
function _ensureMsgActionPanelEls() {
    if (_msgActionPanelEls) return _msgActionPanelEls;
    const backdrop = document.createElement('div');
    backdrop.id = 'msgActionPanelBackdrop';
    const panel = document.createElement('div');
    panel.id = 'msgActionPanel';
    document.body.appendChild(backdrop);
    document.body.appendChild(panel);
    // На тач-устройствах после touchend, которым была открыта панель,
    // браузер ещё досылает синтетический click по тем же экранным
    // координатам — а там теперь оказывается свежепоявившаяся
    // подложка на весь экран. Без этой проверки по времени она сама
    // же немедленно закрывала только что открытую панель ("мигание").
    const dismiss = () => {
        if (Date.now() - _msgActionPanelOpenedAt < 400) return;
        hideMessageActionPanel();
    };
    backdrop.addEventListener('click', dismiss);
    backdrop.addEventListener('touchstart', dismiss, { passive: true });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hideMessageActionPanel();
    });
    _msgActionPanelEls = { backdrop, panel };
    return _msgActionPanelEls;
}

function hideMessageActionPanel() {
    if (!_msgActionPanelEls) return;
    _msgActionPanelEls.backdrop.classList.remove('active');
    _msgActionPanelEls.panel.classList.remove('active');
}

function showMessageActionPanel(x, y, m, isOwn) {
    const { backdrop, panel } = _ensureMsgActionPanelEls();
    _msgActionPanelOpenedAt = Date.now();
    panel.innerHTML = '';

    const stickerAttach =
        m.attaches && m.attaches.length === 1 && m.attaches[0]._type === 'STICKER' ? m.attaches[0] : null;

    // Для стикеров не показываем ряд эмодзи-реакций — по просьбе:
    // на стикер нельзя ставить эмодзи-реакцию.
    if (!stickerAttach) {
        const emojiRow = document.createElement('div');
        emojiRow.className = 'map-emoji-row';
        QUICK_REACTION_EMOJIS.forEach((emoji) => {
            const btn = document.createElement('div');
            btn.className = 'map-emoji';
            const src =
                (typeof getEmojiSrc === 'function' ? getEmojiSrc(emoji) : null) || EMOJI_CDN_URLS[emoji];
            if (src) {
                const img = document.createElement('img');
                img.src = src;
                img.alt = emoji;
                img.onerror = function () {
                    btn.innerHTML = '';
                    btn.textContent = emoji;
                };
                btn.appendChild(img);
            } else {
                btn.textContent = emoji;
            }
            btn.onclick = () => {
                sendReaction(m, emoji);
                hideMessageActionPanel();
            };
            emojiRow.appendChild(btn);
        });
        const moreBtn = document.createElement('div');
        moreBtn.className = 'map-emoji map-more';
        moreBtn.innerHTML = icon('plus', 16);
        moreBtn.title = 'Больше реакций';
        moreBtn.onclick = () => {
            hideMessageActionPanel();
            showReactionPicker(x, y, m);
        };
        emojiRow.appendChild(moreBtn);
        panel.appendChild(emojiRow);
    }

    const replyBtn = document.createElement('div');
    replyBtn.className = 'map-action';
    replyBtn.textContent = '↩️ Ответить';
    replyBtn.onclick = () => {
        hideMessageActionPanel();
        replyToMessage(m);
    };
    panel.appendChild(replyBtn);

    if (stickerAttach) {
        const sendBtn = document.createElement('div');
        sendBtn.className = 'map-action';
        sendBtn.innerHTML = icon('retry', 15) + ' Отправить ещё раз';
        sendBtn.onclick = () => {
            hideMessageActionPanel();
            resendStickerAttach(stickerAttach);
        };
        panel.appendChild(sendBtn);

        // Добавить стикерпак, из которого этот стикер — работает, только
        // если у вложения есть setId (см. StickerItem в Komet); сервер
        // не всегда присылает это поле в самом сообщении.
        const setId = stickerAttach.setId ?? stickerAttach.stickerSetId;
        if (setId != null) {
            const addPackBtn = document.createElement('div');
            addPackBtn.className = 'map-action';
            addPackBtn.innerHTML = icon('plus', 15) + ' Добавить стикерпак';
            addPackBtn.onclick = () => {
                hideMessageActionPanel();
                favoriteStickerSetIds = [setId, ...favoriteStickerSetIds.filter((id) => id !== setId)];
                savePersistedFavoriteStickerSetIds(favoriteStickerSetIds);
                // Просто пометить избранным недостаточно — панели
                // стикеров ещё нужны метаданные пака (имя/иконка/список
                // стикеров), иначе он не появится там вкладкой.
                if (!stickerSetOrder.includes(setId)) stickerSetOrder = [setId, ...stickerSetOrder];
                if (!stickerSetsById[setId]) {
                    queueStickerFetch({ type: 'STICKER_SET', ids: [setId] }, 'favSetMeta');
                }
                send(29, { type: 'FAVORITE_STICKER_SET', id: setId });
                log('✅ Стикерпак добавлен', 'success');
            };
            panel.appendChild(addPackBtn);
        }
    }

    if (!isOwn && !m.deleted && /^\d+$/.test(String(m.id))) {
        const reportBtn = document.createElement('div');
        reportBtn.className = 'map-action';
        reportBtn.innerHTML = icon('flag', 15) + ' Пожаловаться';
        reportBtn.onclick = () => {
            hideMessageActionPanel();
            reportMessageAction(m);
        };
        panel.appendChild(reportBtn);
    }

    if (!m.deleted) {
        const deleteBtn = document.createElement('div');
        deleteBtn.className = 'map-action danger';
        deleteBtn.innerHTML = icon('trash', 15) + ' Удалить';
        deleteBtn.onclick = () => {
            hideMessageActionPanel();
            deleteMessageAction(m, isOwn);
        };
        panel.appendChild(deleteBtn);
    }

    backdrop.classList.add('active');
    panel.classList.add('active');

    panel.style.left = '-9999px';
    panel.style.top = '-9999px';
    requestAnimationFrame(() => {
        const rect = panel.getBoundingClientRect();
        const margin = 8;
        let left = x - rect.width / 2;
        let top = y - rect.height - 12;
        left = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
        if (top < margin) top = y + 12;
        top = Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin));
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
    });
}

// ---- Ответ на сообщение ----
let replyingToMessage = null;

function replyToMessage(m) {
    replyingToMessage = m;
    const bar = document.getElementById('replyPreviewBar');
    const textEl = document.getElementById('replyPreviewText');
    if (!bar || !textEl) return;
    const sender =
        m.sender === selfId
            ? 'Вы'
            : contactsById[m.sender]?.name || contactsById[m.sender]?.firstName || 'Собеседник';
    textEl.textContent =
        (sender ? sender + ': ' : '') + (m.text ? m.text.replace(/<[^>]+>/g, '') : '📎 Вложение');
    bar.classList.remove('hidden');
    document.getElementById('messageText')?.focus();
}

function cancelReply() {
    replyingToMessage = null;
    document.getElementById('replyPreviewBar')?.classList.add('hidden');
}

// ---- Кастомный диалог подтверждения удаления сообщения ----
// Раньше тут использовался нативный confirm(), что и давало эффект
// "не работает" — на части WebView/мобильных обёрток нативный
// confirm() либо не показывается вовсе, либо блокирует WS-поток,
// из-за чего клик по "ОК" не долетал до отправки пакета. Теперь
// свой modal с двумя явными кнопками — не завязан на нативный
// диалог браузера и гарантированно шлёт правильный forMe/forEveryone.
let _deleteConfirmEls = null;
function _ensureDeleteConfirmEls() {
    if (_deleteConfirmEls) return _deleteConfirmEls;
    const backdrop = document.createElement('div');
    backdrop.id = 'deleteConfirmBackdrop';
    const dialog = document.createElement('div');
    dialog.id = 'deleteConfirmDialog';
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
    _deleteConfirmEls = { backdrop, dialog };
    return _deleteConfirmEls;
}

// isOwn === true -> можно выбрать "удалить для всех" через чекбокс
// (по умолчанию отмечен, как в оригинале — Komet/Telegram).
// isOwn === false -> чекбокса нет, сообщение удаляется только у себя.
// Возвращает Promise<boolean|null>: true = forEveryone, false = только
// у себя, null = отмена/закрытие диалога.
function showDeleteConfirmDialog(isOwn, count = 1) {
    const { backdrop, dialog } = _ensureDeleteConfirmEls();
    return new Promise((resolve) => {
        let settled = false;
        let alsoForEveryone = isOwn; // чекбокс отмечен по умолчанию, как в Komet

        const close = (result) => {
            if (settled) return;
            settled = true;
            backdrop.classList.remove('active');
            backdrop.removeEventListener('click', onBackdropClick);
            document.removeEventListener('keydown', onKeydown);
            resolve(result);
        };
        const onBackdropClick = (e) => {
            if (e.target === backdrop) close(null);
        };
        const onKeydown = (e) => {
            if (e.key === 'Escape') close(null);
        };

        dialog.innerHTML = '';

        const title = document.createElement('p');
        title.className = 'dcd-title';
        title.textContent = 'Удалить сообщение';

        const text = document.createElement('p');
        text.className = 'dcd-text';
        const noun = count === 1 ? 'сообщение' : 'сообщения';
        text.textContent = `Вы уверены, что хотите удалить ${count} ${noun}`;

        dialog.appendChild(title);
        dialog.appendChild(text);

        let checkboxEl = null;
        if (isOwn) {
            const checkRow = document.createElement('div');
            checkRow.className = 'dcd-check-row';
            checkboxEl = document.createElement('div');
            checkboxEl.className = 'dcd-checkbox checked';
            checkboxEl.innerHTML =
                '<svg viewBox="0 0 16 16" fill="none"><path d="M3 8.5L6.2 11.5L13 4.5" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
            const label = document.createElement('span');
            label.className = 'dcd-check-label';
            label.textContent = 'Удалить для всех?';
            checkRow.appendChild(checkboxEl);
            checkRow.appendChild(label);
            checkRow.onclick = () => {
                alsoForEveryone = !alsoForEveryone;
                checkboxEl.classList.toggle('checked', alsoForEveryone);
            };
            dialog.appendChild(checkRow);
        }

        const actions = document.createElement('div');
        actions.className = 'dcd-actions';

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'dcd-btn danger';
        deleteBtn.textContent = 'Удалить';
        deleteBtn.onclick = () => close(isOwn && alsoForEveryone);
        actions.appendChild(deleteBtn);

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'dcd-btn cancel';
        cancelBtn.textContent = 'Отменить';
        cancelBtn.onclick = () => close(null);
        actions.appendChild(cancelBtn);

        dialog.appendChild(actions);

        backdrop.classList.add('active');
        backdrop.addEventListener('click', onBackdropClick);
        document.addEventListener('keydown', onKeydown);
    });
}

// ---- Удаление сообщения ----
// Последняя отправленная попытка удаления — нужна, чтобы откатить
// оптимистичную пометку "удалено", если сервер ответит ошибкой
// (см. обработку opcode 66/cmd 768 в ws.onmessage).
let lastDeleteAttempt = null;
// Флаг/значение для сопоставления ответа сервера с запросом, т.к.
// relay не даёт привязать ответ к конкретному запросу по id
// (см. аналогичный комментарий у lastDeleteAttempt выше).
let pendingGroupCreate = false;
let pendingJoinLink = null;
let lastChatDeleteId = null;
let lastChatLeaveId = null;
let lastChatLeaveIsChannel = false;
let pendingJoinChatId = null;
let addMemberTargetChatId = null;

async function deleteMessageAction(m, isOwn) {
    if (currentChatId == null) return;
    const forEveryone = await showDeleteConfirmDialog(isOwn, 1);
    if (forEveryone === null) return; // отмена
    const chatId = currentChatId;
    const messageIds = [String(m.id)];
    lastDeleteAttempt = { chatId, messageIds };
    // ВАЖНО: id сообщений в MAX — большие 64-битные числа, зачастую
    // превышающие Number.MAX_SAFE_INTEGER. Раньше здесь было
    // `Number(m.id) || m.id` — Number() на такой строке не даёт 0,
    // а даёт округлённое (уже неверное) число, поэтому `||` никогда
    // не срабатывал и на сервер уходил испорченный id: сервер такое
    // сообщение просто не находил, и удаление молча ничего не делало.
    // Отправляем id как есть (строкой) — bridge.py сам разворачивает
    // его обратно в точный int через numify_big_int_strings, точно
    // так же, как уже сделано для read-mark (см. sendReadMark).
    send(66, {
        chatId,
        messageIds: [m.id],
        forMe: !forEveryone,
        itemType: 'REGULAR',
    });
    // Оптимистично помечаем как удалённое сразу, не дожидаясь пуша.
    // При ошибке от сервера это откатывается через lastDeleteAttempt.
    await markMessagesDeleted(chatId, messageIds);
}

// (Cache Storage, переживает перезагрузку) — чтобы не дёргать
// /lottie повторно для одного и того же стикера.
const lottieJsonCache = {};
async function loadLottieSticker(holderId, lottieUrl) {
    try {
        if (typeof lottie === 'undefined') return; // библиотека не подключилась — остаётся статичный fallback
        let animData = lottieJsonCache[lottieUrl];
        if (!animData) {
            const reqUrl = '/lottie?url=' + encodeURIComponent(lottieUrl);
            const cache = await getMediaCache();
            let res = cache ? await cache.match(reqUrl) : null;
            if (!res) {
                res = await fetch(reqUrl);
                if (!res.ok) return;
                if (cache) {
                    try {
                        await cache.put(reqUrl, res.clone());
                    } catch (e) {
                        /* переполнен — не критично */
                    }
                }
            }
            animData = await res.json();
            lottieJsonCache[lottieUrl] = animData;
        }
        const holder = document.getElementById(holderId);
        if (!holder) return; // сообщение уже могло уйти со экрана (смена чата и т.п.)
        holder.innerHTML = '';
        lottie.loadAnimation({
            container: holder,
            renderer: 'svg',
            loop: true,
            autoplay: true,
            animationData: animData,
        });
    } catch (e) {
        console.log('[maxclient] lottie load failed:', e);
    }
}

// Вставляет элемент сообщения в правильную хронологическую позицию по
// dataset.msgTime, а не всегда в конец списка. Раньше новые сообщения
// (и из истории, и входящие через WS) всегда добавлялись через
// appendChild — если пакет догрузки истории приходил не строго по
// возрастанию времени (например, после переподключения WS), более
// новые сообщения оказывались НИЖЕ более старых, которые их обогнали
// при appendChild — визуально это выглядело как "сообщения уезжают
// назад" после отправки нового.
function insertMessageInOrder(list, el) {
    const time = Number(el.dataset.msgTime) || 0;
    const children = list.querySelectorAll('.msg-bubble[data-msg-time]');
    let inserted = false;
    for (let i = children.length - 1; i >= 0; i--) {
        const childTime = Number(children[i].dataset.msgTime) || 0;
        if (childTime <= time) {
            children[i].after(el);
            inserted = true;
            break;
        }
    }
    if (!inserted) {
        // Либо список пуст, либо это сообщение старше всех текущих.
        if (children.length) {
            children[0].before(el);
        } else {
            list.appendChild(el);
        }
    }
}

// Текст системного события по типу — точно по Komet:
// ControlBubble._buildContent (control_bubble.dart). Раньше
// показывался только сырой title/shortMessage от сервера как общий
// fallback — теперь разбираются конкретные типы event, как у
// официального клиента.
function buildControlEventText(m, control) {
    const senderId = m.sender;
    const senderName =
        senderId === selfId
            ? 'Вы'
            : senderId != null
              ? contactNameFromPayload(contactsById[senderId] || { id: senderId })
              : 'Кто-то';
    switch (control.event) {
        case 'new':
            return `${senderName} создал(а) чат`;
        case 'add': {
            const ids = Array.isArray(control.userIds)
                ? control.userIds
                : control.userId != null
                  ? [control.userId]
                  : [];
            const names = ids
                .map((id) => (id === selfId ? 'Вы' : contactNameFromPayload(contactsById[id] || { id })))
                .join(', ');
            return `${senderName} добавил(а) ${names || 'участника'}`;
        }
        case 'leave':
            return `${senderName} покинул(а) чат`;
        case 'joinByLink':
            return `${senderName} присоединился(-ась) к чату`;
        case 'pin':
            return `${senderName} закрепил(а) сообщение`;
        case 'botStarted':
            return `Бот запущен${control.startPayload ? ': ' + control.startPayload : ''}`;
        default:
            return control.title || control.shortMessage || 'Системное событие';
    }
}

function createMessageElement(m, allMessages) {
    // Системные события (добавили/удалили участника, чат создан и
    // т.п., attach _type: 'CONTROL') — в Telegram это не обычный
    // пузырь с аватаркой и выравниванием own/incoming, а отдельная
    // плавающая центрированная плашка (как разделитель дат).
    const controlAttach = (m.attaches || []).find((a) => a._type === 'CONTROL');
    if (controlAttach && (m.attaches || []).length === 1 && !m.text) {
        const sysEl = document.createElement('div');
        sysEl.className = 'system-message';
        sysEl.dataset.msgId = m.id;
        sysEl.dataset.msgTime = m.time || Date.now();
        sysEl.textContent = buildControlEventText(m, controlAttach);
        return sysEl;
    }
    const el = document.createElement('div');
    const isOwn = m.sender === selfId;
    el.className = 'msg-bubble' + (isOwn ? ' own' : '') + (m.deleted ? ' deleted' : '');
    el.dataset.msgId = m.id;
    el.dataset.msgTime = m.time || Date.now();
    if (m.sender != null) el.dataset.senderId = m.sender;
    // Аватар отправителя — только для чужих сообщений в групповых чатах
    // (как в Телеграме). Клик по аватару открывает мини-профиль автора
    // сообщения. Для DIALOG/CHANNEL и своих сообщений не показываем.
    let avatarHtml = '';
    let senderNameHtml = '';
    const parentChat = chatsById[currentChatId];
    if (!isOwn && parentChat && parentChat.type === 'CHAT' && m.sender != null) {
        el.classList.add('has-avatar');
        const memberName = memberDisplayName(m.sender);
        const memberAvatar = memberAvatarUrl(m.sender);
        const inner = memberAvatar
            ? `<img src="${memberAvatar}" alt="" onerror="this.style.display='none';this.parentElement.textContent='${escapeHtml(getInitials(memberName))}'">`
            : escapeHtml(getInitials(memberName));
        const bg = memberAvatar ? '' : ` style="background:${avatarGradient(m.sender)}"`;
        avatarHtml = `<div class="msg-avatar" title="${escapeHtml(memberName)}"${bg} onclick="event.stopPropagation(); openMemberProfile(${JSON.stringify(m.sender)})">${inner}</div>`;
        senderNameHtml = `<div class="msg-sender-name" style="color:${senderNameColor(m.sender)}" onclick="event.stopPropagation(); openMemberProfile(${JSON.stringify(m.sender)})">${escapeHtml(memberName)}</div>`;
    }
    // Долгое нажатие на сообщении (как в Telegram) открывает панель
    // быстрых реакций + Ответить/Удалить/копировать и т.д. Короткий
    // тап ничего не открывает — только свои действия у вложений
    // (открыть фото, воспроизвести видео и т.п.). Свайп влево на
    // любом сообщении — быстрый способ ответить на него.
    const stickerAttach =
        m.attaches && m.attaches.length === 1 && m.attaches[0]._type === 'STICKER' ? m.attaches[0] : null;
    attachMessageGestures(el, m, isOwn, stickerAttach);
    let attachesHtml = '';
    let keyboardHtml = '';
    let encBadgeHtml = '';
    if (m.__e2e && m.__e2e.encrypted) {
        if (m.__e2e.ok) {
            m.text = m.__e2e.text;
            encBadgeHtml = '<div class="msg-enc-badge">' + icon('lock', 12) + ' Зашифровано (E2E)</div>';
        } else {
            m.text = '🔒 Не удалось расшифровать сообщение';
            encBadgeHtml =
                '<div class="msg-enc-badge msg-enc-badge-error">' +
                icon('lock', 12) +
                ' Ошибка расшифровки</div>';
        }
    }
    // Бейдж скам-проверки: пустой и скрытый, пока не пришёл вердикт
    // от локальной ИИ-модели (см. queueScamCheck/applyScamVerdictToDom).
    // Проверяем ВСЕ сообщения, включая свои — не только чужие, т.к.
    // пользователю важно видеть предупреждение и если он сам
    // случайно пересылает/копирует скам-текст себе или в другой чат.
    let scamBadgeHtml = '';
    if (m.text) {
        const cached = scamVerdictCache[m.id];
        if (cached) {
            const pct =
                typeof cached.confidence === 'number'
                    ? clampPct(cached.confidence)
                    : (cached.confidence ?? '?');
            const cat = scamCategory(cached);
            // Процент риска показываем для ЛЮБОГО проверенного
            // сообщения, не только для помеченных как скам.
            if (cat === 'scam') {
                scamBadgeHtml = `<div class="msg-scam-badge">⚠️ Похоже на скам (${pct}%): ${escapeHtml(cached.reason || '')}</div>`;
            } else if (cat === 'likely') {
                scamBadgeHtml = `<div class="msg-scam-badge msg-scam-badge-likely">⚠️ Вероятно скам (${pct}%): ${escapeHtml(cached.reason || '')}</div>`;
            } else {
                scamBadgeHtml = `<div class="msg-scam-badge msg-scam-badge-safe">✅ Скам-проверка: ${pct}% риска</div>`;
            }
        } else {
            scamBadgeHtml = '<div class="msg-scam-badge" style="display:none;"></div>';
            let scamContext = '';
            if (Array.isArray(allMessages)) {
                const idx = allMessages.findIndex((x) => x.id === m.id);
                if (idx > 0) {
                    scamContext = allMessages
                        .slice(Math.max(0, idx - 5), idx)
                        .map((x) => (x.text || '').trim())
                        .filter(Boolean)
                        .join('\n');
                }
            }
            queueScamCheck(m.id, m.text, scamContext);
        }
    }
    (m.attaches || []).forEach((a) => {
        if (a._type === 'PHOTO') {
            let src = a.baseUrl || a.url;
            if (src && !src.startsWith('data:')) src = '/img?url=' + encodeURIComponent(src);
            const previewUrl = a.previewData ? hexPreviewToDataUrl(a.previewData) : null;
            if (!src && previewUrl) {
                // Реального URL нет вообще — единственное, что есть,
                // это маленькое локальное превью, показываем его как
                // финальную картинку (грузить больше нечего).
                src = previewUrl;
            }
            if (src) {
                const previewStyle = previewUrl ? ` style="background-image:url('${previewUrl}')"` : '';
                attachesHtml += `<div class="msg-attach"><div class="lazy-media-placeholder${previewUrl ? ' has-preview' : ''}" data-src="${src}" data-msg-id="${m.id}" onclick="loadLazyPhoto(this)"${previewStyle}><span class="lazy-media-icon">🖼️</span><span class="lazy-media-label">Нажмите, чтобы загрузить</span></div></div>`;
            } else {
                attachesHtml += `<div class="msg-attach msg-file">${icon('image', 15)} Фото (недоступно)</div>`;
            }
            return;
        }
        if (a._type === 'VIDEO') {
            if (a.videoType === 1) {
                attachesHtml += `<div class="msg-attach">${createVideoNotePlayer(m.id, currentChatId, a)}</div>`;
            } else {
                attachesHtml += `<div class="msg-attach">${createVideoPreview(m.id, currentChatId, a)}</div>`;
            }
            return;
        }
        if (a._type === 'AUDIO') {
            attachesHtml += `<div class="msg-attach msg-audio">${createAudioPlayer(m.id, currentChatId, a)}</div>`;
            return;
        }
        if (a._type === 'GIF') {
            attachesHtml += `<div class="msg-attach">${createGifPreview(m.id, currentChatId, a)}</div>`;
            return;
        }
        if (a._type === 'FILE') {
            const fileName = a.name || 'файл';

            let sizeText = '';
            if (a.size) {
                if (a.size >= 1024 * 1024) {
                    sizeText = `${(a.size / (1024 * 1024)).toFixed(2)} МБ`;
                } else {
                    sizeText = `${(a.size / 1024).toFixed(1)} КБ`;
                }
            }

            // Расширение в круглой иконке — как в Telegram (PDF/ZIP/
            // DOCX и т.п. текстом, а не эмодзи). До 4 символов, чтобы
            // помещалось в кружок; длиннее — просто "FILE".
            const extMatch = fileName.match(/\.([a-zA-Z0-9]{1,4})$/);
            const ext = extMatch ? extMatch[1] : 'FILE';

            if (a.fileId) {
                attachesHtml += `
  <div class="msg-attach msg-file">
    <a href="javascript:void(0)" class="file-card"
       data-file-id="${a.fileId}" data-msg-id2="${m.id}" data-chat-id="${currentChatId}"
       onclick="downloadFileAttach(this)">
      <span class="file-card-icon">${escapeHtml(ext)}</span>
      <span class="file-card-info">
        <span class="file-card-name">${escapeHtml(fileName)}</span><br>
        <span class="file-card-meta">${sizeText}${sizeText ? ' · ' : ''}${ext.toUpperCase()}</span>
      </span>
    </a>
  </div>`;
            } else {
                attachesHtml += `
  <div class="msg-attach msg-file" style="color: #888;">
    ${icon('clip', 15)} ${escapeHtml(fileName)} ${sizeText} (ссылка недоступна)
  </div>`;
            }
            return;
        }
        if (a._type === 'STICKER') {
            const w = a.width || 170;
            const h = a.height || 170;
            const stickerSrc = a.url ? '/img?url=' + encodeURIComponent(a.url) : null;
            const fallbackImgHtml = stickerSrc
                ? `<img src="${stickerSrc}" alt="${escapeHtml((a.tags || []).join(' ') || 'Стикер')}" loading="lazy" style="width:100%;height:auto;display:block;" onerror="this.parentElement.innerHTML='😀 Стикер (недоступен)'">`
                : `😀 Стикер`;

            if (a.lottieUrl && a.stickerType === 'LOTTIE') {
                const holderId = 'lottie_' + m.id + '_' + Math.random().toString(36).slice(2, 8);
                attachesHtml += `<div class="msg-attach msg-sticker" data-lottie-url="${escapeHtml(a.lottieUrl)}" data-holder-id="${holderId}" style="max-width:${w}px;">
        <div id="${holderId}" style="width:100%;aspect-ratio:${w}/${h};">${fallbackImgHtml}</div>
    </div>`;
                // Не вызываем loadLottieSticker здесь – вызов будет после вставки в DOM
            } else if (stickerSrc) {
                attachesHtml += `<div class="msg-attach msg-sticker" style="max-width:${w}px;">${fallbackImgHtml}</div>`;
            } else {
                attachesHtml += `<div class="msg-attach msg-file">😀 Стикер</div>`;
            }
            // Раньше здесь не было return — выполнение проваливалось
            // дальше по остальным if (a._type === ...) и на каждый
            // стикер в лог падало ложное "неизвестный attach._type:
            // STICKER", хотя сам стикер уже был отрисован выше.
            return;
        }

        if (a._type === 'CALL') {
            let callText = a.callType === 'VIDEO' ? 'Видеозвонок' : 'Звонок';
            if (a.duration && a.duration > 0) {
                const totalSeconds = Math.floor(a.duration / 1000);
                const hours = Math.floor(totalSeconds / 3600);
                const minutes = Math.floor((totalSeconds % 3600) / 60);
                const seconds = totalSeconds % 60;

                let durationStr = '';
                if (hours > 0) {
                    durationStr = `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
                } else {
                    durationStr = `${minutes}:${String(seconds).padStart(2, '0')}`;
                }
                callText += ` (${durationStr})`;
            }
            attachesHtml += `<div class="msg-attach msg-file">${icon('phone', 15)} ${callText}</div>`;
            return;
        }
        if (a._type === 'CONTROL') {
            const text = a.message || a.shortMessage || 'Системное событие';
            attachesHtml += `<div class="msg-attach" style="text-align:center;color:#888;font-size:12px;">${escapeHtml(text)}</div>`;
            return;
        }
        if (a._type === 'INLINE_KEYBOARD' || a._type === 'KEYBOARD') {
            keyboardHtml += renderKeyboardAttach(a, m.id);
            return;
        }
        if (a._type === 'POLL') {
            attachesHtml += renderPollAttach(a, m);
            return;
        }
        // Неизвестный тип attach — не рендерим, но логируем, чтобы можно было
        // опознать реальное имя типа (например для клавиатуры бота) по живому трафику
        // и добавить обработчик выше.
        console.log('[maxclient] неизвестный attach._type:', a._type, a);
    });
    // Заголовок "Переслано от" (payload.link, type: FORWARD) — та же
    // механика поля link, что и у ответа (REPLY) выше, см. Komet:
    // ForwardedMessageAttachment.fromMap. Для форварда из канала имя/
    // аватар берутся из link.chatName/chatIconUrl (у поста нет
    // "личного" отправителя), для остального — из link.message.sender.
    let forwardHeaderHtml = '';
    if (m.link && String(m.link.type || '').toUpperCase() === 'FORWARD') {
        const fwdMsg = m.link.message;
        const isChannelForward = String(fwdMsg?.type || '').toUpperCase() === 'CHANNEL';
        let fwdName;
        if (isChannelForward && m.link.chatName) {
            fwdName = m.link.chatName;
        } else {
            const fwdSenderId = fwdMsg?.sender;
            if (fwdSenderId === selfId) {
                fwdName = 'Вы';
            } else if (fwdSenderId != null) {
                fwdName = contactNameFromPayload(contactsById[fwdSenderId] || { id: fwdSenderId });
            } else {
                fwdName = 'Неизвестно';
            }
        }
        forwardHeaderHtml = `<div class="msg-forward-header">${icon('forward', 13)} Переслано от <span>${escapeHtml(fwdName)}</span></div>`;
    }
    const isTranslationKey = m.text && /^[a-z0-9]+(\.[a-z0-9]+)+$/i.test(m.text);
    const hasControlAttach = (m.attaches || []).some((a) => a._type === 'CONTROL');
    let textHtml = '';
    if (m.text && !(isTranslationKey && hasControlAttach)) {
        textHtml = `<div class="msg-text">${buildMessageTextHtml(m)}</div>`;
    }
    // Цитата сообщения, на которое отвечают (payload.link, type: REPLY).
    // Сервер MAX присылает её прямо в теле сообщения — раньше это поле
    // нигде не читалось, из-за чего ответы отправлялись, но никогда не
    // отображались (см. Komet ReplyInfo.fromPayload для формата поля).
    let replyQuoteHtml = '';
    if (m.link && String(m.link.type || '').toUpperCase() === 'REPLY') {
        const linkMsg = m.link.message;
        const replyMsgId = m.link.messageId ?? linkMsg?.id;
        const quoteSenderId = linkMsg ? linkMsg.sender : null;
        let quoteName;
        if (quoteSenderId === selfId) {
            quoteName = 'Вы';
        } else if (quoteSenderId != null) {
            quoteName =
                contactsById[quoteSenderId]?.name || contactsById[quoteSenderId]?.firstName || 'Собеседник';
        } else {
            quoteName = 'Сообщение';
        }
        let quoteText;
        if (linkMsg) {
            if (linkMsg.text) {
                quoteText = stripHtml(buildMessageTextHtml(linkMsg));
            } else if (Array.isArray(linkMsg.attaches) && linkMsg.attaches.length) {
                quoteText = '📎 Вложение';
            } else {
                quoteText = '';
            }
        } else {
            quoteText = 'Сообщение недоступно';
        }
        replyQuoteHtml = `<div class="msg-reply-quote" data-reply-msg-id="${escapeHtml(String(replyMsgId ?? ''))}" onclick="event.stopPropagation();scrollToRepliedMessage('${escapeHtml(String(replyMsgId ?? ''))}')">
            <div style="display:flex;flex-direction:column;min-width:0;overflow:hidden;">
                <div class="msg-reply-quote-title">${escapeHtml(quoteName)}</div>
                <div class="msg-reply-quote-text">${escapeHtml(quoteText)}</div>
            </div>
        </div>`;
    }
    const time = m.time
        ? new Date(m.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
    const chat = chatsById[currentChatId];
    const statusHtml = isOwn ? buildStatusTicksHtml(m, chat) : '';
    const deletedBadgeHtml = m.deleted
        ? '<span class="msg-deleted-badge">' + icon('trash', 12) + ' Удалено</span>'
        : '';
    const timeHtml = `<div class="msg-time">${deletedBadgeHtml}${time}${statusHtml}</div>`;
    const reactionsHtml = buildReactionsHtml(m);
    let commentsHtml = '';
    if (chat && chat.type === 'CHANNEL' && /^\d+$/.test(String(m.id)) && !m.deleted) {
        commentsHtml = `<div class="msg-comments" data-chat-id="${escapeHtml(String(currentChatId))}" data-post-id="${escapeHtml(String(m.id))}"></div>`;
    }
    el.innerHTML =
        avatarHtml +
        senderNameHtml +
        forwardHeaderHtml +
        replyQuoteHtml +
        attachesHtml +
        textHtml +
        encBadgeHtml +
        scamBadgeHtml +
        reactionsHtml +
        keyboardHtml +
        commentsHtml +
        timeHtml;
    return el;
}

// Клик по цитате ответа — скроллит к оригинальному сообщению, если оно
// ещё загружено в текущем списке (как в обычных мессенджерах).
function scrollToRepliedMessage(msgId) {
    if (!msgId) return;
    const target = document.querySelector(
        `#messagesList .msg-bubble[data-msg-id="${CSS.escape(String(msgId))}"]`
    );
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.add('msg-highlight-flash');
    setTimeout(() => target.classList.remove('msg-highlight-flash'), 1200);
}
