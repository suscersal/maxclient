// ========================================
// БОТЫ: клавиатура (inline_keyboard) и мини-приложения (WebApp)
// ========================================
//
// Схема кнопок ориентируется на официальный Bot API MAX (dev.max.ru),
// т.к. приватный протокол мессенджера почти наверняка использует ту же
// модель данных. Точные имена полей у приватного протокола не подтверждены
// статическим анализом APK — код написан защитно (проверяет несколько
// возможных путей к массиву кнопок) и логирует непонятные структуры,
// чтобы их можно было быстро доопределить по реальному трафику.
function normalizeButtonType(type) {
    return String(type || 'callback').toUpperCase();
}

function parseWebAppDeeplink(webApp) {
    if (!webApp) return {};
    try {
        const u = new URL(webApp);
        return {
            startParam: u.searchParams.get('startapp') || u.searchParams.get('startApp') || '',
            chatId: u.searchParams.get('chat_id') ? parseInt(u.searchParams.get('chat_id'), 10) : null,
        };
    } catch (e) {
        return {};
    }
}

function extractWebAppDataFromUrl(url) {
    if (!url) return null;
    try {
        const u = new URL(url);
        const fromQuery = u.searchParams.get('WebAppData') || u.searchParams.get('webAppData');
        if (fromQuery) return decodeURIComponent(fromQuery);
        if (u.hash.length > 1) {
            const hashParams = new URLSearchParams(u.hash.slice(1));
            const fromHash = hashParams.get('WebAppData') || hashParams.get('webAppData');
            if (fromHash) return decodeURIComponent(fromHash);
        }
    } catch (e) {
        // fall through to regex
    }
    const match = url.match(/[#&?]WebAppData=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
}

function renderKeyboardAttach(attach, msgId) {
    const rows = attach.keyboard?.buttons || attach.buttons || attach.payload?.buttons || [];
    if (!Array.isArray(rows) || !rows.length) {
        console.log('[maxclient] клавиатура без кнопок, структура:', attach);
        return '';
    }
    let html = `<div class="msg-keyboard" data-msg-id="${msgId}">`;
    rows.forEach((row, rowIdx) => {
        const buttons = Array.isArray(row) ? row : [row];
        html += `<div class="msg-keyboard-row">`;
        buttons.forEach((btn, btnIdx) => {
            const type = normalizeButtonType(btn.type);
            const label = escapeHtml(btn.text || btn.label || '...');
            const cls = type === 'LINK' || type === 'OPEN_APP' ? 'link-btn' : '';
            html += `<div class="msg-keyboard-btn ${cls}" data-row="${rowIdx}" data-btn="${btnIdx}" data-msg-id="${msgId}" onclick="handleKeyboardButtonClick(this)">${label}</div>`;
        });
        html += `</div>`;
    });
    html += `</div>`;
    keyboardAttachCache[msgId] = {
        rows,
        callbackId: attach.callbackId || attach.callback_id || null,
    };
    return html;
}

const keyboardAttachCache = {};

async function handleKeyboardButtonClick(el) {
    const msgId = el.dataset.msgId;
    const rowIdx = +el.dataset.row;
    const btnIdx = +el.dataset.btn;
    const cache = keyboardAttachCache[msgId];
    if (!cache) return;
    const row = Array.isArray(cache.rows[rowIdx]) ? cache.rows[rowIdx] : [cache.rows[rowIdx]];
    const btn = row[btnIdx];
    if (!btn) return;
    const type = normalizeButtonType(btn.type);

    if (type === 'LINK') {
        const url = btn.url;
        if (url) window.open(url, '_blank');
        return;
    }

    if (type === 'OPEN_APP') {
        const botId = btn.contactId ?? btn.contact_id ?? btn.botId ?? btn.bot_id;
        if (!botId) {
            log('❌ Не удалось определить botId для мини-приложения', 'error');
            return;
        }
        const deeplink = parseWebAppDeeplink(btn.webApp || btn.web_app || btn.url);
        await openMiniAppViaServer(botId, {
            title: btn.text || 'Мини-приложение',
            startParam: btn.payload || btn.startParam || btn.start_param || deeplink.startParam || '',
            chatId: deeplink.chatId ?? currentChatId,
        });
        return;
    }

    if (type === 'REQUEST_CONTACT' || type === 'REQUEST_GEO_LOCATION') {
        log(`ℹ️ Кнопка "${type}" пока не реализована`, 'info');
        return;
    }

    const callbackId = cache.callbackId;
    if (!callbackId) {
        log('❌ У клавиатуры нет callbackId', 'error');
        return;
    }
    try {
        const res = await fetch('/api/button-callback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chatId: currentChatId,
                messageId: msgId,
                callbackId,
                payload: btn.payload ?? btn.callback_data ?? btn.text ?? '',
            }),
        });
        const answer = await res.json();
        if (!res.ok) throw new Error(answer.error || 'Ошибка callback');
        if (answer.url) {
            window.open(answer.url, '_blank');
            return;
        }
        if (answer.text) {
            log('ℹ️ ' + answer.text, 'info');
        }
    } catch (e) {
        log('❌ ' + e.message, 'error');
    }
}

let miniAppBackHandler = null;
let miniAppClosingConfirmation = false;

async function openMiniAppViaServer(botId, meta) {
    try {
        const res = await fetch('/api/web-app-init', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                botId,
                startParam: meta?.startParam || undefined,
                chatId: meta?.chatId ?? currentChatId,
            }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Не удалось открыть мини-приложение');
        openMiniApp(data.url, meta);
    } catch (e) {
        log('❌ ' + e.message, 'error');
    }
}

function openMiniApp(url, meta) {
    if (url.includes('digital-id.max.ru')) {
        window.open(url, '_blank');
        return;
    }
    const overlay = document.getElementById('miniappOverlay');
    const iframe = document.getElementById('miniappIframe');
    const titleEl = document.getElementById('miniappTitle');
    titleEl.textContent = meta?.title || 'Мини-приложение';
    miniAppBackHandler = null;
    miniAppClosingConfirmation = false;
    document.getElementById('miniappBackBtn').classList.remove('visible');
    iframe.src = url;
    overlay.classList.remove('hidden');
    installMiniAppHostBridge(iframe, url, meta);
}

function closeMiniApp() {
    if (miniAppClosingConfirmation) {
        if (!confirm('Закрыть мини-приложение? Несохранённые данные будут потеряны.')) return;
    }
    const overlay = document.getElementById('miniappOverlay');
    const iframe = document.getElementById('miniappIframe');
    overlay.classList.add('hidden');
    iframe.src = 'about:blank';
    window.removeEventListener('message', miniAppMessageListener);
}

document.getElementById('miniappCloseBtn').onclick = closeMiniApp;
document.getElementById('miniappBackBtn').onclick = () => {
    if (miniAppBackHandler) miniAppBackHandler();
};

let miniAppMessageListener = null;

function installMiniAppHostBridge(iframe, launchUrl, meta) {
    if (miniAppMessageListener) {
        window.removeEventListener('message', miniAppMessageListener);
    }

    const serverInitData = extractWebAppDataFromUrl(launchUrl);
    const initDataUnsafe = {
        query_id: 'AA' + Date.now(),
        user: {
            id: selfId,
            first_name: contactsById[selfId]?.firstName || contactsById[selfId]?.name || '',
            last_name: contactsById[selfId]?.lastName || '',
        },
        chat_instance: String(currentChatId || ''),
        start_param: meta?.startParam || '',
        auth_date: Math.floor(Date.now() / 1000),
    };
    const fallbackInitData = Object.entries(initDataUnsafe)
        .map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v)}`)
        .join('&');
    const initDataStr = serverInitData || fallbackInitData;

    function postToApp(eventType, eventData) {
        iframe.contentWindow?.postMessage(JSON.stringify({ eventType, eventData: eventData ?? {} }), '*');
    }

    miniAppMessageListener = (event) => {
        if (event.source !== iframe.contentWindow) return;
        let msg;
        try {
            msg = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        } catch (e) {
            return;
        }
        const { eventType, eventData } = msg || {};
        switch (eventType) {
            case 'web_app_ready':
                postToApp('viewport_changed', {
                    height: iframe.clientHeight,
                    is_expanded: true,
                    is_state_stable: true,
                });
                break;
            case 'web_app_request_theme':
                postToApp('theme_changed', { theme_params: {} });
                break;
            case 'web_app_request_viewport':
                postToApp('viewport_changed', {
                    height: iframe.clientHeight,
                    is_expanded: true,
                    is_state_stable: true,
                });
                break;
            case 'web_app_setup_back_button':
                if (eventData?.is_visible) {
                    document.getElementById('miniappBackBtn').classList.add('visible');
                    miniAppBackHandler = () => postToApp('back_button_pressed');
                } else {
                    document.getElementById('miniappBackBtn').classList.remove('visible');
                    miniAppBackHandler = null;
                }
                break;
            case 'web_app_setup_closing_behavior':
                miniAppClosingConfirmation = !!eventData?.need_confirmation;
                break;
            case 'web_app_open_link':
                window.open(eventData?.url, '_blank');
                break;
            case 'web_app_open_max_link':
            case 'web_app_open_tg_link':
                window.open(eventData?.path_full || eventData?.url, '_blank');
                break;
            case 'web_app_close':
                closeMiniApp();
                break;
            case 'web_app_data_send':
                console.log('[maxclient] web_app_data_send:', eventData);
                break;
            case 'web_app_expand':
            case 'web_app_set_header_color':
            case 'web_app_set_background_color':
                break;
            case 'web_app_request_phone':
            case 'web_app_request_write_access':
            case 'web_app_invoke_custom_method':
                postToApp(eventType + '_failed', { error: 'client.method_unavailable' });
                break;
            default:
                console.log('[maxclient] неизвестное событие от мини-приложения:', eventType, eventData);
        }
    };
    window.addEventListener('message', miniAppMessageListener);

    iframe.onload = () => {
        if (!serverInitData) {
            postToApp('set_init_data', {
                initData: initDataStr,
                initDataUnsafe,
                platform: 'web',
                version: '1.0',
            });
        }
    };
}
// Состоите ли вы уже в этом групповом чате/канале. Чаты, открытые из
// глобального поиска (handlePublicSearchResult) или по резолву
// ссылки (handleLinkResolved) БЕЗ явного chatJoin, приходят без
// selfId в chat.participants — это и есть режим предпросмотра,
// после которого должна показываться кнопка «Вступить» (как у
// Telegram/MAX при открытии публичного канала не-подписчиком).
function isChatMember(chat) {
    if (!chat || !selfId) return false;
    if (chat.type === 'DIALOG') return true;
    if (chat.participants && Object.prototype.hasOwnProperty.call(chat.participants, selfId)) {
        return true;
    }
    return false;
}

function updateComposerVisibility(chat) {
    const composer = document.getElementById('composerRow');
    const messageInput = document.getElementById('messageText');
    const joinBtn = document.getElementById('joinChatBtn');

    if (!composer || !chat) {
        if (composer) composer.classList.add('hidden');
        if (joinBtn) joinBtn.classList.add('hidden');
        return;
    }

    // Скрываем, если юзер не авторизован
    if (!isAuthenticated()) {
        composer.classList.add('hidden');
        if (joinBtn) joinBtn.classList.add('hidden');
        return;
    }

    // Превью группы/канала, в который вы ещё не вступили — вместо
    // поля ввода показываем кнопку «Вступить».
    if ((chat.type === 'CHAT' || chat.type === 'CHANNEL') && !isChatMember(chat)) {
        composer.classList.add('hidden');
        if (joinBtn) {
            joinBtn.textContent = chat.type === 'CHANNEL' ? 'Вступить в канал' : 'Вступить в группу';
            joinBtn.classList.remove('hidden');
        }
        return;
    }
    if (joinBtn) joinBtn.classList.add('hidden');

    // Основная проверка прав
    if (canWriteToChat(chat)) {
        composer.classList.remove('hidden');
        messageInput.disabled = false;
        messageInput.placeholder = 'Сообщение';
    } else {
        composer.classList.add('hidden');
        // Дополнительно можно заблокировать инпут, если он остался видим
        messageInput.disabled = true;
        messageInput.placeholder = 'Только чтение';
    }
}

// ========================================
// ПОИСК ЛЮДЕЙ И ССЫЛКИ @username / max.ru/...
// ========================================

function normalizePhoneForSearch(raw) {
    const digits = (raw || '').replace(/[^\d]/g, '');
    if (digits.length < 5) return null;
    return '+' + digits;
}

// Открывает существующий или создаёт "виртуальный" личный чат с найденным
// контактом. chatId для ещё не существующего диалога вычисляется как
// XOR своего id и id собеседника — так же, как это делает Komet
// (см. contact_profile_screen.dart: accountId ^ contactId).
function openOrCreateDialogWithContact(contact) {
    if (!contact || typeof contact.id !== 'number' || !selfId) return;
    contactsById[contact.id] = contact;
    let chatId = null;
    for (const id in chatsById) {
        const c = chatsById[id];
        if (c.type === 'DIALOG' && otherParticipantId(c) === contact.id) {
            chatId = c.id;
            break;
        }
    }
    if (chatId == null) {
        chatId = selfId ^ contact.id;
        if (!chatsById[chatId]) {
            chatsById[chatId] = {
                id: chatId,
                type: 'DIALOG',
                participants: { [selfId]: 0, [contact.id]: 0 },
            };
        }
    }
    openChat(chatId);
}

// Резолвит имя контакта строго по тому же алгоритму, что и заголовок
// чата (bestNameFromNames): сначала ищем запись с type === 'ONEME'
// (это и есть "имя из контактов", заданное самим пользователем), и
// только если такой записи нет — берём первую запись с непустым
// именем (обычно это как раз "display"-имя, заданное при
// регистрации). Раньше эта функция ВСЕГДА брала первую попавшуюся
// запись, из-за чего в списке контактов и поиске людей показывалось
// display-имя даже при наличии сохранённого контактного.
function contactNameFromPayload(contact) {
    const names = contact?.names;
    const best = bestNameFromNames(names);
    if (best) return best;
    return 'Контакт #' + contact?.id;
}

function resolveMaxLink(url) {
    log(`🔗 Открываю ссылку ${url}...`, 'info');
    send(89, { link: url });
}

function handlePhoneSearchResult(payload) {
    globalSearchLoading = false;
    const contact = payload?.contact;
    if (!contact || typeof contact.id !== 'number') {
        globalSearchResults = [];
        renderGlobalSearchResults();
        log('❌ Пользователь с таким номером не найден', 'error');
        return;
    }
    const name = contactNameFromPayload(contact);
    globalSearchResults = [
        {
            id: contact.id,
            name,
            subtitle: 'Написать сообщение',
            avatarUrl: contact.baseUrl || null,
            onOpen: () => openOrCreateDialogWithContact(contact),
        },
    ];
    renderGlobalSearchResults();
}

function handlePublicSearchResult(payload) {
    globalSearchLoading = false;
    const results = Array.isArray(payload?.result) ? payload.result : [];
    globalSearchResults = results
        .map((item) => item?.chat)
        .filter((chat) => chat && typeof chat.id === 'number')
        .map((chat) => ({
            id: chat.id,
            name: chat.title || 'Чат #' + chat.id,
            subtitle: chat.link ? '@' + chat.link : chat.type || '',
            avatarUrl: chat.baseIconUrl || null,
            typeIcon: chat.type === 'CHANNEL' ? '📢' : chat.type === 'CHAT' ? '👥' : '👤',
            onOpen: () => {
                chatsById[chat.id] = chatsById[chat.id] || chat;
                openChat(chat.id);
            },
        }));
    renderGlobalSearchResults();
}

function handleLinkResolved(payload) {
    if (!payload) return;
    if (_joinPreviewAwaiting) {
        // Форма "Вступить по ссылке" ждёт превью — не открываем чат
        // сразу (в отличие от обычного резолва ссылки из текста
        // сообщения), просто показываем карточку и ждём явного
        // нажатия "Вступить".
        _joinPreviewAwaiting = false;
        renderJoinLinkPreview(payload.chat && typeof payload.chat.id === 'number' ? payload.chat : null);
        return;
    }
    if (payload.stickerSet && typeof payload.stickerSet.id === 'number') {
        handleStickerSetLinkResolved(payload);
        return;
    }
    if (payload.chat && typeof payload.chat.id === 'number') {
        const chat = payload.chat;
        chatsById[chat.id] = chatsById[chat.id] || chat;
        openChat(chat.id);
        return;
    }
    const contact = payload.user?.contact;
    if (contact && typeof contact.id === 'number') {
        openOrCreateDialogWithContact(contact);
        return;
    }
    log('❌ Не удалось открыть ссылку', 'error');
}

function handleSearchOrLinkError(opcode, payload) {
    const msg = payload?.localizedMessage || payload?.error || 'Ничего не найдено';
    if (opcode === 46 || opcode === 60) {
        globalSearchLoading = false;
        globalSearchResults = [];
        renderGlobalSearchResults();
    }
    if (opcode === 89 && _joinPreviewAwaiting) {
        _joinPreviewAwaiting = false;
        renderJoinLinkPreview(null);
        return;
    }
    log(`❌ ${msg}`, 'error');
}

// Резолвит @username / max.ru-ссылку, встреченную в тексте сообщения,
// и открывает найденный чат или профиль.
function handleMentionClick(username) {
    resolveMaxLink('https://max.ru/' + username);
}

function openChat(chatId) {
    const chat = chatsById[chatId];
    if (!chat) return;
    exitBotChatInlineMode();
    currentChatId = chatId;
    import('./tg/mx-ui-chat-theme.js').then(({ paintChat }) => {
        if (currentChatId === chatId) paintChat(chatId);
    });
    cancelReply();
    document.getElementById('chatsSection').classList.add('hidden');
    document.getElementById('chatDetailSection').classList.remove('hidden');
    hideBottomNav();

    document.getElementById('chatDetailName').innerHTML = chatDisplayName(chat);
    renderChatDetailStatus(chat);
    if (chat.type === 'CHAT' || chat.type === 'CHANNEL') {
        fetchChatParticipantsCount(chatId);
    }
    document.getElementById('chatIdLabel').textContent = 'ID: ' + chatId;
    updateChatCallButton(chat);

    const avatarUrl = chatAvatarUrl(chat);
    const initial = getInitials(chatDisplayName(chat));
    let avatarHtml;
    const avatarContainer = document.getElementById('chatDetailAvatar');
    if (avatarUrl) {
        avatarHtml = `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`;
        avatarContainer.style.background = '';
    } else {
        avatarHtml = initial;
        avatarContainer.style.background = avatarGradient(chatId);
    }
    avatarContainer.innerHTML = avatarHtml;
    avatarContainer.dataset.initials = initial;
    avatarContainer.dataset.avatarSeed = chatId;

    const list = document.getElementById('messagesList');
    list.innerHTML = '';
    earliestMessageTime = null;
    isLoadingMore = false;
    document.getElementById('stickyDateBadge')?.classList.remove('visible');
    positionStickyDateBadge();
    clearTypingOnChatLeave();
    // Инвалидируем ожидание ответов chatHistory от ПРЕДЫДУЩЕГО чата —
    // если его опоздавший ответ всё же придёт, обработчик opcode 49
    // теперь его отбросит вместо того, чтобы отрендерить не туда.
    _validHistorySeqs.clear();

    // Восстанавливаем черновик
    document.getElementById('messageText').value = getDrafts()[chatId] || '';
    updateComposerSendState();

    // --- НОВЫЙ КОД УПРАВЛЕНИЯ ПАНЕЛЬЮ ---
    updateComposerVisibility(chat);
    updateBotWebAppButton(chat);

    e2eSetUiStatus(chatId, 'none');
    const e2eReady = e2eRestoreForChat(chatId).then((status) => e2eSetUiStatus(chatId, status));

    // Имена над сообщениями в группах должны быть настоящими MAX-именами
    // отправителей (не «Контакт #id»), даже если они не сохранены в
    // контактах — дозапрашиваем недостающие профили участников сразу,
    // не дожидаясь открытия «Информации о чате».
    if (chat.type === 'CHAT') {
        ensureGroupMembersLoaded(chat);
    }

    // Кэш и запрос к серверу идут параллельно. Кэш рисуется и с
    // пометками "удалено", которых в истории сервера уже нет.
    e2eReady.catch(() => {}).then(() => loadCachedMessagesForChat(chatId));
    if (!isOfflineCacheMode && isConnected) {
        send(49, { chatId, from: Date.now() + 86400000, forward: 0, backward: 10, getMessages: true });
    }
}

// ========================================
// Разделители дат в списке сообщений
// ========================================
// Единый набор SVG-иконок (stroke = currentColor, наследуют цвет текста
// и темы) вместо эмодзи в интерфейсе чата. Объявлено функцией, а не
// const-объектом на верхнем уровне — чтобы не зависеть от порядка
// инициализации (функции поднимаются, const — нет).
function icon(name, size) {
    const P = {
        back: '<path d="M15 5l-7 7 7 7"/>',
        close: '<path d="M6 6l12 12M18 6L6 18"/>',
        chevron: '<path d="M9 5l7 7-7 7"/>',
        forward: '<path d="M15 4l6 5-6 5"/><path d="M21 9H9a6 6 0 0 0-6 6v3"/>',
        trash: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
        clip: '<path d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7L14 4.5a3.5 3.5 0 0 1 5 5L10.5 18a2 2 0 0 1-3-3L15 7.5"/>',
        lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
        unlock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>',
        clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
        chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
        users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2A6.5 6.5 0 0 1 21.5 20"/>',
        user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
        phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
        link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
        pin: '<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 14v7"/>',
        bell: '<path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
        bellOff:
            '<path d="M6 9a6 6 0 0 1 9.3-5M18 9c0 3 .6 4.8 1.2 5.8M4 16s2-1 2-7"/><path d="M10 20a2 2 0 0 0 4 0"/><path d="M3 3l18 18"/>',
        volume: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
        volumeLow: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
        volumeOff: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l5 6M22 9l-5 6"/>',
        download: '<path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/>',
        external: '<path d="M7 17L17 7"/><path d="M8 7h9v9"/>',
        edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
        copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        camera: '<path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
        image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 4 4 3-3 4 4"/>',
        film: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M10 9l5 3-5 3z"/>',
        megaphone: '<path d="M4 10v4h3l8 4V6L7 10z"/><path d="M18 9a4 4 0 0 1 0 6"/>',
        retry: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
        smile: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14a4 4 0 0 0 7 0"/><path d="M9 9.5v.01M15 9.5v.01"/>',
        record: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5" fill="currentColor"/>',
        flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
        search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
        poll: '<path d="M5 20V10M12 20V4M19 20v-7"/>',
        folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
        laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M2.5 19h19"/>',
        palette:
            '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.5-2-.6-1.2.2-2.5 1.6-2.5H17a4 4 0 0 0 4-4c0-5-4-9.5-9-9.5z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>',
        globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
        gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1"/>',
        bug: '<rect x="8" y="8" width="8" height="11" rx="4"/><path d="M9 8a3 3 0 0 1 6 0M3 12h5M16 12h5M4 19l4-2M20 19l-4-2M4 6l4 3M20 6l-4 3"/>',
        wrench: '<path d="M14.5 6.5a4 4 0 0 0 5 5L10 21a2.1 2.1 0 0 1-3-3z"/><path d="M14.5 6.5l3-3 3 3-3 3"/>',
        bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4"/><circle cx="9" cy="13" r="1.2"/><circle cx="15" cy="13" r="1.2"/>',
        shield: '<path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>',
        save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>',
    };
    const s = size || 14;
    return (
        '<svg class="ic" width="' +
        s +
        '" height="' +
        s +
        '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        (P[name] || '') +
        '</svg>'
    );
}

// Статичная разметка не может вызывать icon() — помечаем места
// атрибутом data-ic="имя" (опц. data-ic-size) и заполняем при старте.
function fillStaticIcons(root) {
    (root || document).querySelectorAll('[data-ic]').forEach((el) => {
        if (el.dataset.icDone) return;
        el.innerHTML = icon(el.dataset.ic, Number(el.dataset.icSize) || 18);
        el.dataset.icDone = '1';
    });
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => fillStaticIcons());
} else {
    fillStaticIcons();
}

function dateKeyOf(ts) {
    const d = new Date(ts || Date.now());
    return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
}

function formatDateSeparatorLabel(ts) {
    const d = new Date(ts || Date.now());
    const now = new Date();
    const startOfDay = (dt) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
    const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
    if (diffDays === 0) return 'Сегодня';
    if (diffDays === 1) return 'Вчера';
    const sameYear = d.getFullYear() === now.getFullYear();
    return d.toLocaleDateString(
        'ru-RU',
        sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' }
    );
}

function createDateSeparatorElement(ts) {
    const el = document.createElement('div');
    el.className = 'date-separator';
    el.dataset.dateKey = dateKeyOf(ts);
    el.textContent = formatDateSeparatorLabel(ts);
    return el;
}

// Полный пересчёт разделителей по всему списку — надёжнее точечной
// вставки при prepend/append (не плодит дубликаты и пропуски при
// подгрузке истории вверх/вниз).
function reconcileDateSeparators(list) {
    list.querySelectorAll('.date-separator').forEach((el) => el.remove());
    const bubbles = Array.from(list.querySelectorAll('.msg-bubble[data-msg-id]'));
    let lastKey = null;
    bubbles.forEach((bubble) => {
        const ts = Number(bubble.dataset.msgTime) || 0;
        const key = dateKeyOf(ts);
        if (key !== lastKey) {
            list.insertBefore(createDateSeparatorElement(ts), bubble);
            lastKey = key;
        }
    });
    updateStickyDateBadge();
}

// Ставим плавающий заголовок сразу под шапкой чата — высота шапки не
// фиксирована (зависит от контента chat-info-block), поэтому меряем
// её реально, а не хардкодим пиксели.
function positionStickyDateBadge() {
    const header = document.querySelector('#chatDetailSection .chat-header');
    const badge = document.getElementById('stickyDateBadge');
    if (header && badge) {
        badge.style.top = header.offsetHeight + 6 + 'px';
    }
}

// Определяет, какой день сейчас "наверху" видимой области списка, и
// подставляет его текст в плавающий бейдж. Простая и надёжная схема:
// сравниваем реальные экранные координаты (getBoundingClientRect), а
// не offsetTop — тогда не важно, что является offsetParent-ом.
function updateStickyDateBadge() {
    const list = document.getElementById('messagesList');
    const badge = document.getElementById('stickyDateBadge');
    if (!list || !badge) return;
    const seps = list.querySelectorAll('.date-separator:not(.sticky-date-badge)');
    if (!seps.length) {
        badge.classList.remove('visible');
        return;
    }
    const listTop = list.getBoundingClientRect().top;
    let current = null;
    seps.forEach((sep) => {
        const sepTop = sep.getBoundingClientRect().top;
        // Разделитель уже "прошёл" верхнюю границу списка (или
        // вот-вот пройдёт, небольшой буфер в 4px) — значит именно
        // его день сейчас отображается наверху.
        if (sepTop - listTop <= 4) {
            current = sep;
        }
    });
    if (current) {
        badge.textContent = current.textContent;
        badge.classList.add('visible');
    } else {
        // Ещё не доскроллили до первого разделителя (он сам виден
        // целиком внизу верхней границы) — плавающий дубликат не нужен.
        badge.classList.remove('visible');
    }
}

window.addEventListener('resize', positionStickyDateBadge);

// Вкладка/окно скрыты -> сессия неинтерактивная (сервер MAX, судя по
// всему, шлёт push только тем, кого не считает онлайн). Для APK то же
// делает MainActivity (onStart/onStop) — надёжнее, т.к. на паузе
// WebView этот обработчик может не успеть выполниться.
document.addEventListener('visibilitychange', () => {
    fetch('/api/session/interactive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interactive: document.visibilityState === 'visible' }),
    }).catch(() => {
        /* bridge недоступен — не критично */
    });
});

// ========================================
// Отметка сообщений прочитанными (CHAT_MARK, opcode 50)
// ========================================
function isGhostReadEnabled(chatId) {
    try {
        const all = JSON.parse(localStorage.getItem('maxclient_ghost_read') || '{}');
        return !!all[chatId];
    } catch (_) {
        return false;
    }
}

// Берём самое новое сообщение с подтверждённым сервером числовым id —
// так же, как это исправлено в Dart-клиенте: если бы среди сообщений
// попадались временные (ещё не подтверждённые) id, отметка о прочтении
// на них не должна тихо теряться.
function findLastReadableMessage(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        const idNum = Number(m.id);
        if (Number.isFinite(idNum)) return m;
    }
    return null;
}

function sendReadMark(chatId, message) {
    if (!message || chatId == null) {
        console.log('[readmark] abort: no message/chatId', { chatId, message });
        return;
    }
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
        console.log('[readmark] abort: ws not open', { isConnected, wsState: ws && ws.readyState });
        return;
    }
    if (isGhostReadEnabled(chatId)) {
        console.log('[readmark] abort: ghost mode on for chat', chatId);
        return;
    }

    // ВАЖНО: id сообщений в MAX — большие 64-битные числа, зачастую
    // превышающие Number.MAX_SAFE_INTEGER (2^53-1). На бэкенде
    // (bridge.py, stringify_big_ints) такие id уходят в браузер как
    // СТРОКИ, чтобы не терять точность. Если прогнать message.id через
    // Number(...) и отправить именно это число обратно — оно округлится,
    // и на сервер уйдёт messageId, который не совпадает с реальным.
    // Сервер такую отметку молча игнорирует, поэтому чужой клиент
    // продолжает видеть сообщение непрочитанным. Используем Number()
    // только для проверки, что id вообще валиден, а отправляем исходное
    // значение как есть (bridge.py сам развернёт строку обратно в
    // точный int через numify_big_int_strings).
    const msgId = message.id;
    if (msgId == null || !Number.isFinite(Number(msgId))) {
        console.log('[readmark] abort: bad msgId', msgId);
        return;
    }

    const chat = chatsById[chatId];
    if (chat && !chat.newMessages && (chat.lastReadMark ?? 0) >= (message.time || 0)) {
        console.log('[readmark] abort: already marked', {
            newMessages: chat.newMessages,
            lastReadMark: chat.lastReadMark,
            msgTime: message.time,
        });
        return;
    }

    console.log('[readmark] SENDING opcode 50', { chatId, msgId, mark: message.time });
    send(50, {
        type: 'READ_MESSAGE',
        chatId,
        messageId: msgId,
        mark: message.time || Date.now(),
    });

    if (chat) {
        chat.newMessages = 0;
        chat.lastReadMark = message.time || Date.now();
        const badge = document.querySelector(`.chat-item[data-chat-id="${chatId}"] .unread`);
        if (badge) badge.remove();
    }
}

// Отмечаем прочитанным то, что видно в открытом чате прямо сейчас.
function markCurrentChatRead(messages) {
    if (currentChatId == null) {
        console.log('[readmark] markCurrentChatRead abort: no currentChatId');
        return;
    }
    const chatDetailOpen = !document.getElementById('chatDetailSection').classList.contains('hidden');
    if (!chatDetailOpen) {
        console.log('[readmark] markCurrentChatRead abort: chat detail hidden');
        return;
    }
    const last = findLastReadableMessage(messages);
    console.log('[readmark] markCurrentChatRead', { currentChatId, messagesCount: messages.length, last });
    if (last) sendReadMark(currentChatId, last);
}

async function renderMessages(payload, prepend) {
    const chatId = currentChatId;
    // Пометки "удалено" из кэша должны быть готовы до первой отрисовки.
    await preloadMessagesCache();
    if (chatId !== currentChatId) return;
    const list = document.getElementById('messagesList');
    const existingIds = new Set();
    list.querySelectorAll('.msg-bubble[data-msg-id]').forEach((el) => {
        existingIds.add(el.dataset.msgId);
    });
    const messages = (payload.messages || []).slice().sort((a, b) => (a.time || 0) - (b.time || 0));
    // Переприменяем локальную пометку "удалено" к сообщениям, только что
    // пришедшим от сервера — сервер про неё ничего не знает (см.
    // deletedIdsByChatId), поэтому без этого шага удалённые сообщения
    // "воскресали" бы каждый раз при повторном открытии чата.
    const deletedSet = deletedIdsByChatId[currentChatId];
    if (deletedSet && deletedSet.size) {
        messages.forEach((m) => {
            if (deletedSet.has(String(m.id))) m.deleted = true;
        });
    }
    const newMessages = messages.filter((m) => !existingIds.has(String(m.id)));

    if (newMessages.length === 0) {
        isLoadingMore = false;
        return;
    }

    await e2ePreprocessMessages(newMessages, currentChatId);
    if (chatId !== currentChatId) return;
    // Пока ждали, эти же сообщения мог нарисовать параллельный вызов.
    list.querySelectorAll('.msg-bubble[data-msg-id]').forEach((el) => existingIds.add(el.dataset.msgId));
    for (let i = newMessages.length - 1; i >= 0; i--) {
        if (existingIds.has(String(newMessages[i].id))) newMessages.splice(i, 1);
    }
    if (!newMessages.length) {
        isLoadingMore = false;
        return;
    }

    updateMessagesCache(currentChatId, newMessages);

    const batchMinTime = Math.min(...newMessages.map((m) => m.time || Infinity));
    if (earliestMessageTime == null || batchMinTime < earliestMessageTime) {
        earliestMessageTime = batchMinTime;
    }

    console.log('[readmark] renderMessages branch', {
        prepend,
        currentChatId,
        newMessagesCount: newMessages.length,
    });
    if (prepend) {
        const prevScrollHeight = list.scrollHeight;
        const prevScrollTop = list.scrollTop;
        const frag = document.createDocumentFragment();
        newMessages.forEach((m) => frag.appendChild(createMessageElement(m, messages)));
        list.insertBefore(frag, list.firstChild);
        reconcileDateSeparators(list);
        list.scrollTop = prevScrollTop + (list.scrollHeight - prevScrollHeight);
        isLoadingMore = false;
    } else {
        newMessages.forEach((m) => insertMessageInOrder(list, createMessageElement(m, messages)));
        reconcileDateSeparators(list);
        list.scrollTop = list.scrollHeight;
        // Открытый чат догнал историю до конца — отмечаем прочитанным.
        markCurrentChatRead(messages);
    }

    // --------------------------------------------
    // ЗАГРУЖАЕМ Lottie-стикеры для всех сообщений
    // (повторный вызов не перезагружает, если уже загружено)
    // --------------------------------------------
    const stickerContainers = list.querySelectorAll('.msg-attach.msg-sticker[data-lottie-url]');
    stickerContainers.forEach((container) => {
        const url = container.dataset.lottieUrl;
        const holderId = container.dataset.holderId;
        if (url && holderId) {
            loadLottieSticker(holderId, url);
        }
    });

    // Фото, которые уже лежат в персистентном кеше (см.
    // cachedObjectUrl) с прошлого раза, показываем сразу — без
    // плейсхолдера "Нажмите, чтобы загрузить" и без лишнего клика.
    // Сетевой запрос при этом НЕ уходит (только чтение из кеша),
    // так что принцип "не тянуть трафик без явного действия"
    // соблюдается — просто не переспрашиваем то, что уже скачано.
    autoLoadCachedPhotos(list);
    hydratePolls(list);
    hydrateComments(list);

    // --------------------------------------------
    // Догружаем видео-источник для GIF-вложений, у которых нет
    // прямой ссылки на анимированный файл (см. createGifPreview) —
    // только для тех, что ещё не подменены на <video> (без него
    // internal <img> — постер-заглушка, поэтому проверяем именно
    // его отсутствие, а не факт "новизны" контейнера).
    const gifContainers = list.querySelectorAll('.msg-gif-container');
    gifContainers.forEach((container) => {
        if (!container.querySelector('video')) {
            initGifVideo(container);
        }
    });
}

document.getElementById('messagesList').addEventListener('scroll', function () {
    updateStickyDateBadge();
    // Раньше подгрузка срабатывала только когда упирались в самый
    // верх (50px) — было заметно: доскроллил, упёрся, подождал,
    // список дёрнулся. Подгружаем заранее, с запасом в экран,
    // так новые сообщения успевают прийти ДО того, как до них
    // доскроллили.
    if (this.scrollTop < 600 && !isLoadingMore && earliestMessageTime != null && currentChatId != null) {
        isLoadingMore = true;
        send(49, {
            chatId: currentChatId,
            from: earliestMessageTime - 1,
            forward: 0,
            backward: 10,
            getMessages: true,
        });
    }
});
