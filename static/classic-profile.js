// ========================================
// CHAT PROFILE MODAL
// ========================================

let chatProfileChatId = null;
let openMemberProfileId = null;

// Проверка одного открытого чата (кнопка в профиле чата). Сначала
// досылаем на бэкенд то, что реально сейчас загружено в память для
// этого чата (messagesByChatId) — чтобы сканер видел свежие
// сообщения, а не только то, что попало в кэш раньше. Затем просим
// бридж просканировать именно этот chatId (см. scan_all_cached_chats
// с chat_id_filter) и опрашиваем статус.
async function checkCurrentChatForScam() {
    const chatId = chatProfileChatId;
    const label = document.getElementById('scamCheckChatBtnLabel');
    const out = document.getElementById('scamCheckChatResult');
    // Логируем ПЕРВЫМ делом, до всех проверок — иначе при раннем
    // return (например, chatId не задан) в консоли не будет вообще
    // ничего, и непонятно, сработал ли клик по кнопке.
    scamLog('[scam-check][chat-check] нажата кнопка "Проверить чат на скам"', {
        chatId,
        settingsEnabled: !!(scamCheckSettingsCache && scamCheckSettingsCache.enabled),
    });
    if (chatId == null) {
        scamWarn(
            '[scam-check][chat-check] chatProfileChatId не задан — профиль чата открыт некорректно, проверять нечего'
        );
        if (out) out.textContent = '❌ Не удалось определить чат — откройте профиль чата заново и повторите.';
        return;
    }
    if (!scamCheckSettingsCache || !scamCheckSettingsCache.enabled) {
        if (out) out.textContent = '⚠️ Сначала включите скам-проверку в настройках (🛡️ Скам-проверка (ИИ)).';
        scamLog('[scam-check][chat-check] skipped: не включено', scamCheckSettingsCache);
        return;
    }
    if (label) label.textContent = 'Проверяю...';
    if (out) out.textContent = '';
    scamScanLoggedCount = 0;
    scamLog(
        '[scam-check][chat-check] syncing current messages to cache for chat',
        chatId,
        messagesByChatId[chatId]
    );
    if (messagesByChatId[chatId] && messagesByChatId[chatId].length) {
        cacheMessagesToDisk(chatId, messagesByChatId[chatId]);
    }
    try {
        const res = await fetch('/api/scam-check/scan-all', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ selfId, chatId }),
        });
        const json = await res.json();
        if (!json.ok) {
            if (out) out.textContent = '❌ ' + (json.error || 'не удалось запустить');
            if (label) label.textContent = 'Проверить чат на скам';
            scamWarn('[scam-check][chat-check] start failed', json);
            return;
        }
        pollScamCheckChatStatus();
    } catch (e) {
        if (out) out.textContent = '❌ ' + (e.message || e);
        if (label) label.textContent = 'Проверить чат на скам';
        scamWarn('[scam-check][chat-check] start exception', e);
    }
}

// Результаты последнего массового скана — держим отдельно от текста
// панели, чтобы модалка "Все проверенные" могла их отрисовать по
// клику на кнопку, не гоняя данные повторно с бэкенда.
let lastScamAllCheckedResults = [];

const SCAM_CAT_STYLE = {
    scam: { border: 'rgba(229,57,53,0.3)', bg: 'rgba(229,57,53,0.06)', icon: '⚠️' },
    likely: { border: 'rgba(224,123,0,0.35)', bg: 'rgba(224,123,0,0.07)', icon: '⚠️' },
    safe: { border: 'rgba(0,0,0,0.08)', bg: 'rgba(0,0,0,0.03)', icon: '✅' },
};

function renderScamRow(f) {
    const cat = scamCategory(f);
    const s = SCAM_CAT_STYLE[cat] || SCAM_CAT_STYLE.safe;
    const pct = typeof f.confidence === 'number' ? clampPct(f.confidence) : (f.confidence ?? '?');
    return `
        <div style="border:1px solid ${s.border};background:${s.bg};border-radius:8px;padding:8px 10px;margin-bottom:8px;">
            <div style="font-weight:600;display:flex;justify-content:space-between;"><span>${s.icon} ${pct}%</span></div>
            ${f.reason ? `<div style="color:#666;margin-top:2px;">${escapeHtml(f.reason)}</div>` : ''}
            <div style="margin-top:4px;font-style:italic;">«${escapeHtml((f.text || '').slice(0, 200))}»</div>
        </div>
    `;
}

function openScamAllCheckedModal() {
    const modal = document.getElementById('scamAllCheckedModal');
    const body = document.getElementById('scamAllCheckedBody');
    const title = document.getElementById('scamAllCheckedTitle');
    if (!modal || !body) return;
    title.textContent = `🛡️ Все проверенные (${lastScamAllCheckedResults.length})`;
    body.innerHTML = lastScamAllCheckedResults.length
        ? lastScamAllCheckedResults.map(renderScamRow).join('')
        : '<div style="color:#888;padding:12px 0;">Пока пусто.</div>';
    modal.classList.add('active');
}

function closeScamAllCheckedModal() {
    const modal = document.getElementById('scamAllCheckedModal');
    if (modal) modal.classList.remove('active');
}

async function pollScamCheckChatStatus() {
    const label = document.getElementById('scamCheckChatBtnLabel');
    const out = document.getElementById('scamCheckChatResult');
    try {
        const res = await fetch('/api/scam-check/scan-all/status');
        const st = await res.json();
        scamLog('[scam-check][chat-check] status', st);
        // Выводим в консоль пары "сообщение - процент на скам" по
        // мере проверки — только те записи из st.results, которых
        // ещё не было в предыдущем опросе (results уже отсортирован
        // по убыванию процента бэкендом, поэтому логируем не по
        // порядку — берём именно новые по количеству).
        if (!('results' in st)) {
            // Бридж ещё не перезапущен с обновлённым bridge.py (поле
            // "results" появилось там же, где и подробный лог по
            // каждому сообщению) — use_reloader=False, апдейт файла
            // сам по себе процесс не подхватывает. Без перезапуска
            // покажем то, что есть (только флагнутые), но явно
            // предупредим, чтобы не искать проблему в другом месте.
            scamWarn(
                '[scam-check][chat-check] в ответе бэкенда нет поля "results" — похоже, запущена старая версия bridge.py. Перезапустите бридж (сам процесс, не просто перезагрузите страницу), чтобы подтянуть обновлённый код с логированием процента по каждому сообщению.'
            );
        }
        const results = (st.results || st.flagged || []).map((f) =>
            typeof f.confidence === 'number' ? { ...f, confidence: clampPct(f.confidence) } : f
        );
        if (results.length > scamScanLoggedCount) {
            console.log(
                `[scam-check][chat-check] новые результаты (${results.length - scamScanLoggedCount}):`
            );
            results.slice(scamScanLoggedCount).forEach((f) => {
                const pct = f.confidence ?? '?';
                console.log(
                    `[scam-check][chat-check] "${(f.text || '').slice(0, 120)}" — ${pct}%${f.is_scam ? ' ⚠️ СКАМ' : ''}`
                );
            });
            scamScanLoggedCount = results.length;
        }
        if (st.running) {
            if (label) label.textContent = `Проверяю... (${st.checked}/${st.total})`;
            setTimeout(pollScamCheckChatStatus, 1000);
            return;
        }
        if (label) label.textContent = 'Проверить чат на скам';
        if (!out) return;
        if (st.error) {
            out.innerHTML = '❌ ' + escapeHtml(st.error);
        } else if (!st.checked) {
            out.innerHTML =
                'ℹ️ Не найдено сообщений этого чата в кэше (откройте чат, полистайте сообщения и попробуйте снова).';
        } else {
            const results = (st.results || st.flagged || []).map((f) =>
                typeof f.confidence === 'number' ? { ...f, confidence: clampPct(f.confidence) } : f
            );
            // "Флагнутые" в сводке — вероятно скам ИЛИ скам (confidence >= 50),
            // а не только жёсткая категория "scam" (>=90).
            const flaggedCount = results.filter((f) => scamCategory(f) !== 'safe').length;
            const summary = flaggedCount
                ? `⚠️ Проверено ${st.checked}, найдено подозрительных: ${flaggedCount}`
                : `✅ Проверено ${st.checked} сообщений — подозрительных не найдено.`;
            // Список ВСЕХ проверенных сообщений (не только флагнутых) —
            // отдельная модалка с кнопкой закрытия, а не разворачивающийся
            // <details> внутри панели (тот было неудобно закрыть).
            lastScamAllCheckedResults = results;
            out.innerHTML =
                summary +
                (results.length
                    ? `
                    <button type="button" class="settings-menu-item" style="margin-top:8px;width:auto;padding:6px 10px;"
                        onclick="openScamAllCheckedModal()">Показать все проверенные (${results.length})</button>
                `
                    : '');
        }
    } catch (e) {
        scamWarn('[scam-check][chat-check] poll failed', e);
        if (label) label.textContent = 'Проверить чат на скам';
    }
}

// Профиль участника группы — открывается по клику на аватар рядом с
// его сообщением (как тап по аватарке отправителя в Телеграме).
// Использует ту же модалку, что и «Информация о чате», но без
// привязки к текущему открытому чату (chatProfileChatId = null),
// поэтому автоответ/ghost-read для неё не показываются — это не чат,
// а именно карточка человека.
function openMemberProfile(userId) {
    if (userId == null) return;
    chatProfileChatId = null;

    const name = memberDisplayName(userId);
    document.getElementById('chatProfileTitle').textContent = 'Профиль';
    document.getElementById('chatProfileName').innerHTML = escapeHtml(name);

    const avatarUrl = memberAvatarUrl(userId);
    const avatarContainer = document.getElementById('chatProfileAvatar');
    if (avatarUrl) {
        avatarContainer.style.background = '';
        avatarContainer.innerHTML = `<img src="${avatarUrl}" alt="" onerror="this.style.display='none';this.parentElement.textContent='?'">`;
    } else {
        avatarContainer.style.background = avatarGradient(userId);
        avatarContainer.textContent = getInitials(name);
    }

    const statusText = presenceStatusText(userId);
    document.getElementById('chatProfileSub').textContent = statusText || '⚪ не в сети';
    openMemberProfileId = userId;

    const optionsContainer = document.getElementById('chatProfileOptions');
    optionsContainer.innerHTML = `
    <button class="chat-profile-option" onclick="closeChatProfile(); openOrCreateDialogWithContact(contactsById[${JSON.stringify(userId)}] || { id: ${JSON.stringify(userId)} });">
        <span class="opt-icon">${icon('chat', 20)}</span>
        <span class="opt-label">Написать сообщение</span>
    </button>
`;

    document.getElementById('chatProfileModal').classList.add('active');
    document.body.style.overflow = 'hidden';
}

function openChatProfile() {
    const chat = chatsById[currentChatId];
    if (!chat) return;
    chatProfileChatId = currentChatId;
    openMemberProfileId = null;

    const name = chatDisplayName(chat);
    document.getElementById('chatProfileTitle').textContent = 'Информация';
    document.getElementById('chatProfileName').innerHTML = name;

    const avatarUrl = chatAvatarUrl(chat);
    const avatarContainer = document.getElementById('chatProfileAvatar');
    if (avatarUrl) {
        avatarContainer.style.background = '';
        avatarContainer.innerHTML = `<img src="${avatarUrl}" alt="" onerror="this.style.display='none';this.parentElement.textContent='?'">`;
    } else {
        avatarContainer.style.background = avatarGradient(chat.id);
        avatarContainer.textContent = getInitials(name);
    }

    const otherId = otherParticipantId(chat);
    if (isBotChat(chat)) {
        document.getElementById('chatProfileSub').textContent = '🤖 Бот';
    } else if (chat.type === 'CHAT' || chat.type === 'CHANNEL') {
        // У групп/каналов нет «в сети»/«не в сети» — это свойство
        // конкретного человека, не чата. Раньше тут всегда писало
        // «не в сети», как будто у группы есть один онлайн-статус.
        const count =
            chatParticipantsCountCache[chat.id] ??
            (chat.participants ? Object.keys(chat.participants).length : null);
        document.getElementById('chatProfileSub').textContent = participantsCountLabel(chat, count);
    } else {
        const isOnline = otherId != null && presenceById[otherId]?.online;
        document.getElementById('chatProfileSub').textContent = isOnline ? '🟢 в сети' : '⚪ не в сети';
    }

    const optionsContainer = document.getElementById('chatProfileOptions');
    optionsContainer.innerHTML = '';

    // Ряд быстрых действий (как в Telegram) — только реально
    // работающие: написать (просто закрыть профиль и вернуться к
    // полю ввода), уведомления (тот же toggleChatMuteAction, что и
    // строка ниже), медиафайлы. Кнопок звонка/видео нет — в клиенте
    // нет функции звонков, фейковую кнопку показывать не стал.
    // Для групп/каналов набор другой — как на референсе: Чат/Звук/
    // Покинуть, без "Медиа" (медиа группы доступно ниже, в списке).
    const mutedForQuickRow = (chat.dontDisturbUntil || 0) !== 0;
    const isGroupLike = chat.type === 'CHAT' || chat.type === 'CHANNEL';
    optionsContainer.innerHTML += isGroupLike
        ? `
    <div class="profile-quick-actions">
        <button class="profile-quick-action" onclick="closeChatProfile()">
            <span class="pqa-icon">${icon('chat', 20)}</span><span>Чат</span>
        </button>
        <button class="profile-quick-action" id="profileQuickMuteBtn" onclick="toggleChatMuteAction(${chat.id})">
            <span class="pqa-icon">${icon(mutedForQuickRow ? 'bellOff' : 'bell', 20)}</span><span>Звук</span>
        </button>
        <button class="profile-quick-action" style="color:#E53935;" onclick="leaveChatAction(${chat.id})">
            <span class="pqa-icon">🚪</span><span>Покинуть</span>
        </button>
    </div>
`
        : `
    <div class="profile-quick-actions">
        <button class="profile-quick-action" onclick="closeChatProfile()">
            <span class="pqa-icon">✉️</span><span>Написать</span>
        </button>
        <button class="profile-quick-action" id="profileQuickMuteBtn" onclick="toggleChatMuteAction(${chat.id})">
            <span class="pqa-icon">${icon(mutedForQuickRow ? 'bellOff' : 'bell', 20)}</span><span>${mutedForQuickRow ? 'Включить' : 'Уведомления'}</span>
        </button>
        <button class="profile-quick-action" onclick="openChatMediaModal(${chat.id})">
            <span class="pqa-icon">🗂️</span><span>Медиа</span>
        </button>
    </div>
`;

    // Описание группы/канала (chat.description) — как на референсе,
    // отдельным блоком под быстрыми действиями.
    if (isGroupLike && chat.description) {
        optionsContainer.innerHTML += `
        <div class="profile-info-section">
            <div class="profile-info-row">
                <span class="pir-value">${escapeHtml(chat.description)}</span>
                <span class="pir-label">Описание</span>
            </div>
        </div>
    `;
    }

    // Инфо-строки (телефон) — только для личного диалога с человеком,
    // не ботом и не собой; номер берём из уже загруженного контакта.
    if (chat.type === 'DIALOG' && otherId != null && otherId !== selfId && !isBotChat(chat)) {
        const otherContact = contactsById[otherId];
        if (otherContact?.phone) {
            optionsContainer.innerHTML += `
        <div class="profile-info-section">
            <div class="profile-info-row">
                <span class="pir-value">+${escapeHtml(String(otherContact.phone).replace(/[^\d]/g, ''))}</span>
                <span class="pir-label">телефон</span>
            </div>
        </div>
    `;
        }
    }

    // Участники группы (как список участников в Телеграме).
    // Только для обычных групповых чатов (chat.type === 'CHAT') —
    // у каналов сервер не присылает полный список подписчиков
    // в chat.participants, поэтому для них блок не показываем.
    if (chat.type === 'CHAT') {
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="openAddMemberForm(${chat.id})">
        <span class="opt-icon">${icon('plus', 20)}</span>
        <span class="opt-label">Добавить участника</span>
    </button>
`;
        optionsContainer.innerHTML += renderGroupMembersHtml(chat);
        ensureGroupMembersLoaded(chat);
    }

    // Автоответ и «не отправлять прочитано» имеют смысл только для
    // личной переписки (DIALOG) — в группе/канале это ничего не
    // значит и только раздувает окно. Показываем эти пункты только
    // для DIALOG, как в обычном чате с человеком.
    if (chat.type === 'DIALOG') {
        const ars = getAutoreplySettings(chat.id);
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="toggleChatOption('autoreply')">
        <span class="opt-icon">${icon('bot', 20)}</span>
        <span class="opt-label">Автоответ</span>
        <span class="opt-toggle">
            <div class="toggle-switch ${ars.enabled ? 'active' : ''}" id="toggleAutoreply">
                <div class="toggle-knob"></div>
            </div>
        </span>
    </button>
`;

        // Текст автоответа (поле ввода внутри профиля)
        optionsContainer.innerHTML += `
    <div class="chat-profile-option" style="flex-direction:column;align-items:stretch;gap:8px;padding:8px 12px;">
        <div style="font-size:13px;color:#888;margin-bottom:2px;">Текст автоответа:</div>
        <input type="text" id="profileAutoreplyText" value="${escapeHtml(ars.text || '')}"
               placeholder="Введите текст автоответа"
               style="width:100%;padding:10px;border:1px solid #ddd;border-radius:8px;font-size:14px;"
               onchange="saveProfileAutoreplyText(this.value)">
    </div>
`;

        // Ghost read
        const gr = JSON.parse(localStorage.getItem('maxclient_ghost_read') || '{}');
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="toggleChatOption('ghost')">
        <span class="opt-icon">👻</span>
        <span class="opt-label">Не отправлять «прочитано»</span>
        <span class="opt-toggle">
            <div class="toggle-switch ${gr[chat.id] ? 'active' : ''}" id="toggleGhost">
                <div class="toggle-knob"></div>
            </div>
        </span>
    </button>
`;
    }

    const webAppInfo = getBotWebAppInfo(chat);
    if (webAppInfo) {
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="closeChatProfile(); openBotWebApp();">
        <span class="opt-icon">⊞</span>
        <span class="opt-label">${escapeHtml(webAppInfo.title)}</span>
    </button>
`;
    }

    // Добавить в контакты (contactUpdate action=ADD — opcode 34) —
    // только для личных диалогов с не-ботами.
    if (chat.type === 'DIALOG' && otherId != null && otherId !== selfId && !isBotChat(chat)) {
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="addContactAction(${JSON.stringify(otherId)})">
        <span class="opt-icon">${icon('plus', 20)}</span>
        <span class="opt-label">Добавить в контакты</span>
    </button>
    <button class="chat-profile-option" onclick="openContactPhotosModal(${JSON.stringify(otherId)})">
        <span class="opt-icon">${icon('image', 20)}</span>
        <span class="opt-label">Фотографии</span>
    </button>
`;
    }

    // Переименовать / сменить фото группы (chatUpdate — opcode 55) —
    // только владельцу/админу группового чата.
    if (chat.type === 'CHAT' && isChatAdmin(chat)) {
        optionsContainer.innerHTML += `
    <div class="chat-profile-option" style="flex-direction:column;align-items:stretch;gap:8px;padding:8px 12px;">
        <div style="font-size:13px;color:#888;margin-bottom:2px;">Название группы:</div>
        <input type="text" id="profileGroupTitle" value="${escapeHtml(chat.title || chat.theme || '')}"
               style="width:100%;padding:10px;border:1px solid #ddd;border-radius:8px;font-size:14px;"
               onchange="renameGroupAction(${chat.id}, this.value)">
    </div>
    <input type="file" id="groupPhotoInput" accept="image/*" style="display:none;"
           onchange="uploadGroupPhotoAction(${chat.id}, this.files[0])">
    <button class="chat-profile-option" onclick="document.getElementById('groupPhotoInput').click()">
        <span class="opt-icon">${icon('image', 20)}</span>
        <span class="opt-label">Сменить фото группы</span>
    </button>
`;
    }

    // Уведомления / mute (settings.chats[id].dontDisturbUntil — opcode 22)
    const muted = (chat.dontDisturbUntil || 0) !== 0;
    optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="toggleChatMuteAction(${chat.id})">
        <span class="opt-icon">${icon('bell', 20)}</span>
        <span class="opt-label">Уведомления</span>
        <span class="opt-toggle">
            <div class="toggle-switch ${!muted ? 'active' : ''}" id="toggleMute">
                <div class="toggle-knob"></div>
            </div>
        </span>
    </button>
`;

    if (window.MaxCalls && callablePeerId(chat) != null) {
        optionsContainer.innerHTML += `
            <button type="button" class="chat-profile-option" onclick="startChatCall(true)">
                <span class="opt-icon">📹</span><span class="opt-label">Видеозвонок</span>
            </button>`;
    }
    optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="import('./tg/mx-ui-chat-theme.js').then(m=>m.chooseChatTheme(${chat.id}))">
        <span class="opt-icon">${icon('palette', 20)}</span>
        <span class="opt-label">Оформление чата</span>
    </button>
    <button class="chat-profile-option" onclick="showScheduled(${chat.id})">
        <span class="opt-icon">${icon('bell', 20)}</span>
        <span class="opt-label">Отложенные сообщения</span>
    </button>
    <button class="chat-profile-option" onclick="exportChatAction(${chat.id})">
        <span class="opt-icon">${icon('download', 20)}</span>
        <span class="opt-label">Экспорт переписки</span>
    </button>
`;

    if ((chat.type === 'CHAT' || chat.type === 'CHANNEL') && isChatAdmin(chat)) {
        optionsContainer.innerHTML += `
        <button class="chat-profile-option" onclick="openChatLinksManager(${chat.id})">
            <span class="opt-icon">${icon('link', 20)}</span>
            <span class="opt-label">Ссылки-приглашения</span>
        </button>
    `;
    }

    // Скам-проверка этого чата
    optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="checkCurrentChatForScam()">
        <span class="opt-icon">${icon('shield', 20)}</span>
        <span class="opt-label" id="scamCheckChatBtnLabel">Проверить чат на скам</span>
    </button>
    <div id="scamCheckChatResult" style="padding:0 12px 8px;font-size:12px;color:#888;"></div>
`;

    // Очистить чат / удалить чат / покинуть группу или канал
    // (chatClear=54, chatDelete=52, chatLeave=58)
    optionsContainer.innerHTML += `<hr class="chat-profile-divider">`;
    if (chat.type === 'CHAT' || chat.type === 'CHANNEL') {
        // Для групп и каналов вместо «Удалить чат» — две отдельные
        // кнопки: локальная очистка кэша и выход из группы/канала.
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="clearChatHistoryAction(${chat.id})">
        <span class="opt-icon">🧹</span>
        <span class="opt-label">Очистить чат (кэш)</span>
    </button>
    <button class="chat-profile-option chat-profile-danger" onclick="leaveChatAction(${chat.id})">
        <span class="opt-icon">🚪</span>
        <span class="opt-label">${chat.type === 'CHANNEL' ? 'Покинуть канал' : 'Покинуть группу'}</span>
    </button>
`;
    } else {
        // Личный чат с контактом: очистка с выбором «у себя»/«у всех»
        // и отдельная кнопка полного удаления чата из списка.
        optionsContainer.innerHTML += `
    <button class="chat-profile-option" onclick="clearChatHistoryAction(${chat.id})">
        <span class="opt-icon">🧹</span>
        <span class="opt-label">Очистить чат</span>
    </button>
    <button class="chat-profile-option chat-profile-danger" onclick="deleteChatAction(${chat.id})">
        <span class="opt-icon">${icon('trash', 20)}</span>
        <span class="opt-label">Удалить чат</span>
    </button>
`;
    }

    document.getElementById('chatProfileModal').classList.add('active');
    document.body.style.overflow = 'hidden';
}

// Владелец или админ группового чата — только им сервер разрешит
// переименование/смену фото/другие настройки чата.
function isChatAdmin(chat) {
    if (!chat || !selfId) return false;
    if (chat.owner === selfId) return true;
    return !!(chat.adminParticipants && chat.adminParticipants[selfId]);
}

// ========================================
// Ссылки-приглашения на чат (формат подтверждён дампом схемы от
// пользователя, не Komet — там этих опкодов ещё нет, видимо, это
// появилось в более свежей версии MAX, 26.34.0):
//   CHAT_LINKS_LIST   221 {chatId} -> {links: [{id,title?,link,joinCount,createdAt}]}
//   CHAT_LINK_CREATE  222 {chatId, title?} -> {link: {...}}
//   CHAT_LINK_DELETE  223 {chatId, linkIds:[...]} -> {linkIds:[...]}
// ========================================
async function openChatLinksManager(chatId) {
    const back = mxModal(`
        <h4>Ссылки-приглашения</h4>
        <div id="chatLinksList"><div class="cm-empty">Загрузка…</div></div>
        <button type="button" class="mx-btn" id="chatLinkAdd" style="width:100%;margin-top:8px;">${icon('plus', 15)} Новая ссылка</button>
        <div class="mx-row"><button type="button" class="mx-btn" id="chatLinksClose">Закрыть</button></div>`);
    back.querySelector('#chatLinksClose').onclick = () => back.remove();
    const box = back.querySelector('#chatLinksList');

    const paint = (links) => {
        if (!links.length) {
            box.innerHTML = '<div class="cm-empty">Ссылок пока нет</div>';
            return;
        }
        box.innerHTML = '';
        links
            .slice()
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .forEach((l) => {
                const row = document.createElement('div');
                row.className = 'cm-item';
                row.style.marginBottom = '6px';
                const created = l.createdAt ? new Date(l.createdAt).toLocaleDateString() : '';
                row.innerHTML = `
                <div style="font-weight:600;">${escapeHtml(l.title || 'Без названия')}</div>
                <div style="font-size:13px;word-break:break-all;color:var(--tg-blue,#2481cc);">${escapeHtml(l.link || '')}</div>
                <div style="font-size:12px;color:var(--tg-text-secondary,#888);margin-top:2px;">Переходов: ${l.joinCount || 0}${created ? ' · создана ' + created : ''}</div>
                <div style="display:flex;gap:8px;margin-top:6px;">
                    <button type="button" class="mx-btn" data-copy>Копировать</button>
                    <button type="button" class="mx-btn danger" data-del>Удалить</button>
                </div>`;
                row.querySelector('[data-copy]').onclick = () => {
                    navigator.clipboard?.writeText(l.link || '').then(() => mxToast('Скопировано'));
                };
                row.querySelector('[data-del]').onclick = async () => {
                    const res = await apiCall(223, { chatId, linkIds: [l.id] });
                    if (res.ok) {
                        loadLinks();
                        mxToast('Ссылка удалена');
                    } else mxToast('Не удалось удалить ссылку');
                };
                box.appendChild(row);
            });
    };

    const loadLinks = async () => {
        const res = await apiCall(221, { chatId });
        if (!back.isConnected) return;
        if (!res.ok) {
            box.innerHTML = '<div class="cm-empty">Не удалось загрузить ссылки</div>';
            return;
        }
        paint(Array.isArray(res.payload?.links) ? res.payload.links : []);
    };

    back.querySelector('#chatLinkAdd').onclick = async () => {
        const title = prompt('Название ссылки (необязательно):') || undefined;
        const res = await apiCall(222, title ? { chatId, title } : { chatId });
        if (res.ok) {
            loadLinks();
            mxToast('Ссылка создана');
        } else mxToast('Не удалось создать ссылку — возможно, не хватает прав администратора');
    };

    loadLinks();
}

function closeChatProfile() {
    document.getElementById('chatProfileModal').classList.remove('active');
    document.body.style.overflow = '';
}

// ===================================================================
// Общий модальный confirm() (без нативного confirm() — он ненадёжен
// в некоторых мобильных WebView, см. комментарий у
// showDeleteConfirmDialog выше). Переиспользует CSS-классы dcd-*.
// ===================================================================
let _simpleConfirmEls = null;
function _ensureSimpleConfirmEls() {
    if (_simpleConfirmEls) return _simpleConfirmEls;
    const backdrop = document.createElement('div');
    backdrop.id = 'simpleConfirmBackdrop';
    backdrop.className = 'dcd-backdrop';
    const dialog = document.createElement('div');
    dialog.id = 'simpleConfirmDialog';
    dialog.className = 'dcd-dialog';
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
    _simpleConfirmEls = { backdrop, dialog };
    return _simpleConfirmEls;
}
function showSimpleConfirmDialog(title, text, confirmLabel, danger) {
    const { backdrop, dialog } = _ensureSimpleConfirmEls();
    return new Promise((resolve) => {
        let settled = false;
        const close = (result) => {
            if (settled) return;
            settled = true;
            backdrop.classList.remove('active');
            backdrop.removeEventListener('click', onBackdropClick);
            document.removeEventListener('keydown', onKeydown);
            resolve(result);
        };
        const onBackdropClick = (e) => {
            if (e.target === backdrop) close(false);
        };
        const onKeydown = (e) => {
            if (e.key === 'Escape') close(false);
        };

        dialog.innerHTML = '';
        const titleEl = document.createElement('p');
        titleEl.className = 'dcd-title';
        titleEl.textContent = title;
        const textEl = document.createElement('p');
        textEl.className = 'dcd-text';
        textEl.textContent = text;
        dialog.appendChild(titleEl);
        dialog.appendChild(textEl);

        const actions = document.createElement('div');
        actions.className = 'dcd-actions';
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'dcd-btn ' + (danger ? 'danger' : '');
        okBtn.textContent = confirmLabel;
        okBtn.onclick = () => close(true);
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'dcd-btn cancel';
        cancelBtn.textContent = 'Отменить';
        cancelBtn.onclick = () => close(false);
        actions.appendChild(okBtn);
        actions.appendChild(cancelBtn);
        dialog.appendChild(actions);

        backdrop.classList.add('active');
        backdrop.addEventListener('click', onBackdropClick);
        document.addEventListener('keydown', onKeydown);
    });
}

// Диалог с тремя вариантами (переиспользует тот же DOM-узел/CSS, что
// showSimpleConfirmDialog, — просто рисует 3 кнопки вместо 2).
// Возвращает 'primary' | 'secondary' | null (отмена).
function showThreeWayConfirmDialog(title, text, primaryLabel, secondaryLabel) {
    const { backdrop, dialog } = _ensureSimpleConfirmEls();
    return new Promise((resolve) => {
        let settled = false;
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
        const titleEl = document.createElement('p');
        titleEl.className = 'dcd-title';
        titleEl.textContent = title;
        const textEl = document.createElement('p');
        textEl.className = 'dcd-text';
        textEl.textContent = text;
        dialog.appendChild(titleEl);
        dialog.appendChild(textEl);

        const actions = document.createElement('div');
        actions.className = 'dcd-actions';
        actions.style.flexDirection = 'column';
        const primaryBtn = document.createElement('button');
        primaryBtn.type = 'button';
        primaryBtn.className = 'dcd-btn danger';
        primaryBtn.textContent = primaryLabel;
        primaryBtn.onclick = () => close('primary');
        const secondaryBtn = document.createElement('button');
        secondaryBtn.type = 'button';
        secondaryBtn.className = 'dcd-btn cancel';
        secondaryBtn.textContent = secondaryLabel;
        secondaryBtn.onclick = () => close('secondary');
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'dcd-btn cancel';
        cancelBtn.textContent = 'Отменить';
        cancelBtn.onclick = () => close(null);
        actions.appendChild(primaryBtn);
        actions.appendChild(secondaryBtn);
        actions.appendChild(cancelBtn);
        dialog.appendChild(actions);

        backdrop.classList.add('active');
        backdrop.addEventListener('click', onBackdropClick);
        document.addEventListener('keydown', onKeydown);
    });
}

// ===================================================================
// Новый чат: меню «Создать группу» / «Вступить по ссылке»
// ===================================================================
function openNewChatModal() {
    document.getElementById('newChatModalMenu').classList.remove('hidden');
    document.getElementById('createGroupForm').classList.add('hidden');
    document.getElementById('joinByLinkForm').classList.add('hidden');
    document.getElementById('addMemberForm').classList.add('hidden');
    document.getElementById('newChatModalTitle').textContent = 'Новый чат';
    document.getElementById('newChatModal').classList.add('active');
    document.body.style.overflow = 'hidden';
}
function closeNewChatModal() {
    document.getElementById('newChatModal').classList.remove('active');
    document.body.style.overflow = '';
}

// Строка выбора контакта с галочкой на аватаре вместо голого
// чекбокса — переиспользуется в создании группы, добавлении
// участника и выборе чатов для папки.
function selectableContactRowHtml(id, name, avatarUrl, checked, cbClass, extraAttrs) {
    const initial = getInitials(name);
    const avatarHtml = avatarUrl
        ? `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`
        : initial;
    const avatarBg = avatarUrl ? '' : `background:${avatarGradient(id)};`;
    return `
        <label class="selectable-row${checked ? ' checked' : ''}">
            <input type="checkbox" class="${cbClass}" value="${id}" ${extraAttrs || ''} ${checked ? 'checked' : ''}
                onchange="this.closest('.selectable-row').classList.toggle('checked', this.checked)">
            <span class="selectable-row-avatar" style="${avatarBg}">${avatarHtml}<span class="selectable-row-check">✓</span></span>
            <span class="selectable-row-name">${escapeHtml(name)}</span>
        </label>
    `;
}

function openCreateGroupForm() {
    document.getElementById('newChatModalMenu').classList.add('hidden');
    document.getElementById('createGroupForm').classList.remove('hidden');
    document.getElementById('newChatModalTitle').textContent = 'Создать группу';
    const list = document.getElementById('newGroupMembersList');
    const contacts = Object.values(contactsById).filter((c) => c && c.id !== selfId);
    list.innerHTML =
        contacts
            .map((c) => {
                const name = c.names?.[0]?.firstName || c.name || '#' + c.id;
                return selectableContactRowHtml(
                    c.id,
                    name,
                    memberAvatarUrl(c.id),
                    false,
                    'new-group-member-cb'
                );
            })
            .join('') || '<div style="color:#888;font-size:13px;">Нет доступных контактов</div>';
}

let _joinPreviewTimer = null;
let _joinPreviewAwaiting = false;
let _joinPreviewChat = null;

function openJoinByLinkForm() {
    document.getElementById('newChatModalMenu').classList.add('hidden');
    document.getElementById('joinByLinkForm').classList.remove('hidden');
    document.getElementById('newChatModalTitle').textContent = 'Вступить по ссылке';
    document.getElementById('joinLinkInput').value = '';
    document.getElementById('joinLinkPreview').innerHTML = '';
    _joinPreviewChat = null;
}

// Превью канала/группы перед вступлением (как в Telegram) — резолвим
// ссылку через linkInfo (opcode 89, тот же, что и для стикерпаков/
// поиска), с debounce по вводу, показываем карточку и требуем
// явного нажатия "Вступить", а не отправляем запрос сразу по вводу.
function scheduleJoinLinkPreview() {
    clearTimeout(_joinPreviewTimer);
    _joinPreviewChat = null;
    const link = document.getElementById('joinLinkInput').value.trim();
    const preview = document.getElementById('joinLinkPreview');
    if (!link) {
        preview.innerHTML = '';
        return;
    }
    preview.innerHTML = '<div style="color:#888;font-size:13px;">Проверяю ссылку…</div>';
    _joinPreviewTimer = setTimeout(() => {
        _joinPreviewAwaiting = true;
        send(89, { link });
    }, 500);
}

function renderJoinLinkPreview(chat) {
    _joinPreviewChat = chat;
    const preview = document.getElementById('joinLinkPreview');
    if (!chat) {
        preview.innerHTML = '<div style="color:#E53935;font-size:13px;">Ссылка не найдена</div>';
        return;
    }
    const avatarUrl = chat.baseIconUrl ? '/img?url=' + encodeURIComponent(chat.baseIconUrl) : null;
    const name = chat.title || 'Чат';
    const initial = getInitials(name);
    const avatarHtml = avatarUrl
        ? `<img src="${avatarUrl}" alt="" loading="lazy" onerror="handleAvatarError(this)">`
        : initial;
    const avatarBg = avatarUrl ? '' : `background:${avatarGradient(chat.id || 0)};`;
    const memberLabel = chat.type === 'CHANNEL' ? 'подписчиков' : 'участников';
    preview.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;padding:6px 2px;">
            <div class="chat-avatar" style="${avatarBg}">${avatarHtml}</div>
            <div>
                <div style="font-weight:600;font-size:15px;">${escapeHtml(name)}</div>
                <div style="font-size:13px;color:#888;">${chat.type === 'CHANNEL' ? icon('megaphone', 14) + ' Канал' : icon('users', 14) + ' Группа'}${chat.participantsCount ? ` · ${chat.participantsCount} ${memberLabel}` : ''}</div>
            </div>
        </div>
    `;
}

// «Добавить участника» в уже существующую группу — вызывается кнопкой
// из профиля группы (см. openChatProfile, chat.type === 'CHAT').
// Открывает то же модальное окно «Новый чат», но со списком контактов,
// которых ещё нет среди участников этой группы.
function openAddMemberForm(chatId) {
    const chat = chatsById[chatId];
    if (!chat) return;
    addMemberTargetChatId = chatId;
    const existingIds = new Set(Object.keys(chat.participants || {}).map(Number));
    const list = document.getElementById('addMemberMembersList');
    const contacts = Object.values(contactsById).filter(
        (c) => c && c.id !== selfId && !existingIds.has(c.id)
    );
    list.innerHTML =
        contacts
            .map((c) => {
                const name = c.names?.[0]?.firstName || c.name || '#' + c.id;
                return selectableContactRowHtml(c.id, name, memberAvatarUrl(c.id), false, 'add-member-cb');
            })
            .join('') || '<div style="color:#888;font-size:13px;">Все контакты уже в группе</div>';

    document.getElementById('newChatModalMenu').classList.add('hidden');
    document.getElementById('addMemberForm').classList.remove('hidden');
    document.getElementById('newChatModalTitle').textContent = 'Добавить участника';
    document.getElementById('newChatModal').classList.add('active');
    document.body.style.overflow = 'hidden';
}

// Добавление участников шлётся как обычное сообщение с CONTROL-вложением
// event:"add" в уже существующий чат (тем же путём, что и остальные
// системные события чата — см. submitCreateGroup для event:"new" и
// разбор event:"add" в Komet: chat_preview.dart / ChatsModule).
function submitAddMembers() {
    const chatId = addMemberTargetChatId;
    if (chatId == null) return;
    const userIds = Array.from(document.querySelectorAll('.add-member-cb:checked')).map((cb) =>
        Number(cb.value)
    );
    if (!userIds.length) {
        log('❌ Выберите хотя бы одного участника', 'error');
        return;
    }

    // Оптимистично добавляем локально, чтобы список участников и
    // счётчик в шапке обновились сразу, не дожидаясь ресинка.
    const chat = chatsById[chatId];
    if (chat) {
        chat.participants = chat.participants || {};
        userIds.forEach((id) => {
            chat.participants[id] = chat.participants[id] ?? 0;
        });
        refreshChatProfileMembersIfOpen();
        if (currentChatId === chatId) renderChatDetailStatus(chat);
    }

    send(64, {
        chatId,
        message: {
            cid: Date.now(),
            attaches: [{ _type: 'CONTROL', event: 'add', chatId, userIds }],
        },
        notify: true,
    });
    closeNewChatModal();
    log('⏳ Добавление участников...', 'info');

    // Подтягиваем актуальный состав с сервера (участники/счётчик),
    // на случай если оптимистичное обновление разошлось с реальным
    // результатом (например, часть выбранных не удалось добавить).
    setTimeout(() => {
        send(48, { chatIds: [chatId] });
        send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
    }, 600);
}

function submitCreateGroup() {
    const title = document.getElementById('newGroupTitle').value.trim();
    if (!title) {
        log('❌ Введите название группы', 'error');
        return;
    }
    const userIds = Array.from(document.querySelectorAll('.new-group-member-cb:checked')).map((cb) =>
        Number(cb.value)
    );
    // Группа в MAX создаётся отправкой обычного сообщения с
    // CONTROL-вложением event:"new" (см. ChatsModule.createGroupChat
    // в Komet — chatCreate(63) там не используется).
    pendingGroupCreate = true;
    send(64, {
        cid: Date.now(),
        message: {
            cid: Date.now(),
            attaches: [{ _type: 'CONTROL', event: 'new', chatType: 'CHAT', title, userIds }],
        },
        notify: true,
    });
    closeNewChatModal();
    log('⏳ Создание группы...', 'info');
}

function submitJoinByLink() {
    const link = document.getElementById('joinLinkInput').value.trim();
    if (!link) return;
    pendingJoinLink = link;
    send(57, { link });
    closeNewChatModal();
    log('⏳ Вступление в чат...', 'info');
}

// Вступление в уже открытый (просматриваемый) публичный канал/группу —
// кнопка «Вступить» под лентой сообщений (см. updateComposerVisibility).
// Если у чата есть публичная ссылка/юзернейм — используем её (chatJoin
// умеет резолвить по link), иначе пробуем по chatId напрямую.
function joinChatAction(chatId) {
    const chat = chatsById[chatId];
    if (!chat) return;
    pendingJoinChatId = chatId;
    if (chat.link) {
        send(57, { link: chat.link });
    } else {
        send(57, { chatId });
    }
    log('⏳ Вступление...', 'info');
}

// ===================================================================
// Действия из профиля чата/контакта
// ===================================================================
function addContactAction(contactId) {
    const c = contactsById[contactId] || {};
    const firstName = c.names?.[0]?.firstName || c.name || 'Контакт';
    send(34, { action: 'ADD', contactId, firstName });
    log('⏳ Добавление контакта...', 'info');
}

function renameGroupAction(chatId, title) {
    title = (title || '').trim();
    if (!title) return;
    send(55, { chatId, theme: title });
}

async function uploadGroupPhotoAction(chatId, file) {
    if (!file) return;
    try {
        const fd = new FormData();
        fd.append('file', file);
        const resp = await fetch('/api/upload-photo', { method: 'POST', body: fd });
        const data = await resp.json();
        if (!data.success || !data.photoToken) {
            log('❌ ' + (data.error || 'Не удалось загрузить фото'), 'error');
            return;
        }
        send(55, { chatId, photoToken: data.photoToken });
        log('⏳ Обновление фото группы...', 'info');
    } catch (e) {
        log('❌ Ошибка загрузки фото: ' + e.message, 'error');
    }
}

function toggleChatMuteAction(chatId) {
    const chat = chatsById[chatId];
    if (!chat) return;
    const currentlyMuted = (chat.dontDisturbUntil || 0) !== 0;
    const dontDisturbUntil = currentlyMuted ? 0 : -1; // 0=muteOff, -1=muteForever (см. ChatsModule в Komet)
    send(22, { settings: { chats: { [chatId]: { dontDisturbUntil } } } });
    chat.dontDisturbUntil = dontDisturbUntil;
    const toggle = document.getElementById('toggleMute');
    if (toggle) toggle.classList.toggle('active', dontDisturbUntil === 0);
    // Обновляем иконку/подпись в ряду быстрых действий тоже — иначе
    // она осталась бы показывать старое состояние до полной
    // перерисовки профиля.
    const quickBtn = document.getElementById('profileQuickMuteBtn');
    if (quickBtn) {
        const nowMuted = dontDisturbUntil !== 0;
        quickBtn.querySelector('.pqa-icon').innerHTML = icon(nowMuted ? 'bellOff' : 'bell', 20);
        quickBtn.querySelector('span:last-child').textContent = nowMuted ? 'Включить' : 'Уведомления';
    }
}

async function clearChatHistoryAction(chatId) {
    const chat = chatsById[chatId];
    if (!chat) return;

    // В личных чатах с контактом даём выбор: очистить только у себя
    // (forAll:false) или у обеих сторон (forAll:true, chatClear=54).
    if (chat.type === 'DIALOG') {
        const choice = await showThreeWayConfirmDialog(
            'Очистить чат',
            'Удалить все сообщения в этом чате у всех или только у себя?',
            'Удалить у всех',
            'Удалить только у себя'
        );
        if (!choice) return;
        send(54, { chatId, lastEventTime: Date.now(), forAll: choice === 'primary' });
        return;
    }

    // Для групп/каналов это просто локальная очистка кэша (кнопка
    // «Очистить чат (кэш)») — историю на сервере не трогаем.
    const ok = await showSimpleConfirmDialog(
        'Очистить чат',
        'Локальная копия сообщений (кэш) этого чата будет очищена. Продолжить?',
        'Очистить',
        true
    );
    if (!ok) return;
    send(54, { chatId, lastEventTime: Date.now(), forAll: false });
}

async function leaveChatAction(chatId) {
    const chat = chatsById[chatId];
    const isChannel = chat && chat.type === 'CHANNEL';
    const ok = await showSimpleConfirmDialog(
        isChannel ? 'Покинуть канал' : 'Покинуть группу',
        isChannel
            ? 'Вы уверены, что хотите покинуть этот канал?'
            : 'Вы уверены, что хотите покинуть эту группу?',
        'Покинуть',
        true
    );
    if (!ok) return;
    lastChatLeaveId = chatId;
    lastChatLeaveIsChannel = isChannel;
    send(58, { chatId });
}

async function deleteChatAction(chatId) {
    const ok = await showSimpleConfirmDialog(
        'Удалить чат',
        'Чат будет удалён из списка. Продолжить?',
        'Удалить',
        true
    );
    if (!ok) return;
    lastChatDeleteId = chatId;
    send(52, { chatId, lastEventTime: Date.now(), forAll: false });
}

// ===================================================================
// Заблокированные контакты (contactList, status=BLOCKED — opcode 36)
// ===================================================================
function openBlockedContactsModal() {
    document.getElementById('blockedContactsList').innerHTML =
        '<div style="padding:12px;color:#888;font-size:13px;">Загрузка...</div>';
    document.getElementById('blockedContactsModal').classList.add('active');
    document.body.style.overflow = 'hidden';
    send(36, { status: 'BLOCKED', count: 100, from: 0 });
}
function closeBlockedContactsModal() {
    document.getElementById('blockedContactsModal').classList.remove('active');
    document.body.style.overflow = '';
}

// ===================================================================
// Фото контакта (contactPhotos — opcode 39)
// ===================================================================
let contactPhotosTargetId = null;
function openContactPhotosModal(contactId) {
    contactPhotosTargetId = contactId;
    document.getElementById('contactPhotosGrid').innerHTML =
        '<div style="grid-column:1/-1;padding:12px;color:#888;font-size:13px;">Загрузка...</div>';
    document.getElementById('contactPhotosModal').classList.add('active');
    document.body.style.overflow = 'hidden';
    send(39, { contactId, from: 0, count: 25 });
}
function closeContactPhotosModal() {
    document.getElementById('contactPhotosModal').classList.remove('active');
    document.body.style.overflow = '';
}

// ===================================================================
// Медиафайлы чата (chatMedia — opcode 51)
// ===================================================================
let chatMediaTargetId = null;
let chatMediaKind = 'media';

const CHAT_MEDIA_ATTACH_TYPES = {
    media: ['PHOTO', 'VIDEO'],
    files: ['FILE'],
    voice: ['AUDIO'],
};

function openChatMediaModal(chatId, kind) {
    chatMediaTargetId = chatId;
    chatMediaKind = kind || 'media';
    document.querySelectorAll('.chat-media-tab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.kind === chatMediaKind);
    });
    document.getElementById('chatMediaGrid').style.gridTemplateColumns =
        chatMediaKind === 'media' ? 'repeat(3,1fr)' : '1fr';
    document.getElementById('chatMediaGrid').innerHTML =
        '<div style="grid-column:1/-1;padding:12px;color:#888;font-size:13px;">Загрузка...</div>';
    document.getElementById('chatMediaModal').classList.add('active');
    document.body.style.overflow = 'hidden';
    send(51, {
        chatId,
        messageId: 0,
        attachTypes: CHAT_MEDIA_ATTACH_TYPES[chatMediaKind],
        forward: 0,
        backward: 60,
    });
}

function switchChatMediaKind(kind) {
    if (chatMediaTargetId == null) return;
    openChatMediaModal(chatMediaTargetId, kind);
}

function closeChatMediaModal() {
    document.getElementById('chatMediaModal').classList.remove('active');
    document.body.style.overflow = '';
}

function saveProfileAutoreplyText(value) {
    if (currentChatId == null) return;
    const s = getAutoreplySettings(currentChatId);
    s.text = value;
    saveAutoreplySettings(currentChatId, s);
    log('✅ Текст автоответа сохранён', 'success');
}

function toggleChatOption(type) {
    if (currentChatId == null) return;

    if (type === 'autoreply') {
        const s = getAutoreplySettings(currentChatId);
        s.enabled = !s.enabled;
        saveAutoreplySettings(currentChatId, s);
        const toggle = document.getElementById('toggleAutoreply');
        if (toggle) toggle.classList.toggle('active');
        log(`🤖 Автоответ ${s.enabled ? 'включён' : 'выключен'}`, 'info');
    }

    if (type === 'ghost') {
        const all = JSON.parse(localStorage.getItem('maxclient_ghost_read') || '{}');
        all[currentChatId] = !all[currentChatId];
        localStorage.setItem('maxclient_ghost_read', JSON.stringify(all));
        const toggle = document.getElementById('toggleGhost');
        if (toggle) toggle.classList.toggle('active');
        log(`👻 Ghost read ${all[currentChatId] ? 'включён' : 'выключен'}`, 'info');
    }

    // Обновляем опции
    openChatProfile();
}

// Закрытие профиля чата по клику на оверлей
document.getElementById('chatProfileModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeChatProfile();
});

// Закрытие по ESC
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.getElementById('chatProfileModal').classList.contains('active')) {
        closeChatProfile();
    }
});

// Лог скам-проверки шёл только в console.log браузера — обычному
// пользователю его было не увидеть без devtools. Пишем той же
// функцией log(), что и остальной клиент — панель теперь живёт в
// Настройки → Дебаг-дамп, значит и это туда же попадёт. Доп.
// аргументы (объекты) сериализуем компактно, чтобы влезали в строку.
// Длина "хвоста" (данных-объектов) в логе scam-check — не больше этого
// числа символов, остальное обрезается многоточием. Только для панели
// лога: сама проверка и её данные не меняются. Текст сообщения
// (msg) не режется, режутся именно аргументы — это они раздували строки
// (целые объекты настроек в JSON).
const SCAM_LOG_EXTRA_MAX = 20;
function scamLogFormat(msg, args) {
    let extra = '';
    try {
        extra = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    } catch (e) {
        extra = args.map(String).join(' ');
    }
    if (extra.length > SCAM_LOG_EXTRA_MAX) extra = extra.slice(0, SCAM_LOG_EXTRA_MAX) + '…';
    return escapeHtml(msg) + (extra ? ' ' + escapeHtml(extra) : '');
}
function scamLog(msg, ...args) {
    log(scamLogFormat(msg, args), 'info');
}
function scamWarn(msg, ...args) {
    log(scamLogFormat(msg, args), 'error');
}

function log(msg, type = 'info') {
    const el = document.getElementById('log');
    const entry = document.createElement('div');
    entry.className = `log-entry ${type}`;
    entry.innerHTML = `<span class="time">[${new Date().toLocaleTimeString()}]</span>${msg}`;
    el.appendChild(entry);
    el.scrollTop = el.scrollHeight;
    while (el.children.length > 200) el.removeChild(el.firstChild);
}

function setStatus(msg, type = 'info') {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.className = `status ${type}`;
}

// Плашка сверху экрана в стиле Telegram: появляется при
// подключении/переподключении/отсутствии сети, автоматически
// прячется, когда соединение установлено.
function showConnBanner(text, isError) {
    const el = document.getElementById('tgConnBanner');
    if (!el) return;
    document.getElementById('tgConnBannerText').textContent = text;
    el.classList.toggle('error', !!isError);
    el.classList.add('visible');
}

function hideConnBanner() {
    document.getElementById('tgConnBanner')?.classList.remove('visible');
}

function hideLoadingOverlay() {
    document.getElementById('loadingOverlay')?.classList.add('hidden');
}

function showBottomNav() {
    document.getElementById('bottomNav')?.classList.remove('hidden');
    document.body.classList.add('has-bottom-nav');
}

function hideBottomNav() {
    document.getElementById('bottomNav')?.classList.add('hidden');
    document.body.classList.remove('has-bottom-nav');
}

function setActiveNavTab(id) {
    document.querySelectorAll('.bottom-nav-item').forEach((b) => b.classList.remove('active'));
    document.getElementById(id)?.classList.add('active');
}

// Как в Komet (ContactInfo.isSavedContact): контакт считается
// РЕАЛЬНО сохранённым, только если у него есть имя типа CUSTOM (вы
// явно сохранили его под этим именем) — а не просто ONEME
// (отображаемое имя, которое подтягивается для ЛЮБОГО собеседника,
// даже если вы никогда не добавляли его в контакты). Раньше здесь
// показывались вообще все, с кем есть диалог — то есть фактически
// список чатов, а не настоящих контактов.
function isSavedContact(contact) {
    return Array.isArray(contact?.names) && contact.names.some((n) => n?.type === 'CUSTOM');
}

function renderContactsPanel() {
    const list = document.getElementById('contactsList');
    if (!list) return;
    list.innerHTML = '';
    const contacts = Object.values(contactsById)
        .filter((c) => c && c.id != null && c.id !== selfId && isSavedContact(c))
        .sort((a, b) => contactNameFromPayload(a).localeCompare(contactNameFromPayload(b), 'ru'));
    if (contacts.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'search-empty';
        empty.textContent = 'Контакты не найдены';
        list.appendChild(empty);
        return;
    }
    contacts.forEach((contact) => {
        list.appendChild(buildContactItemEl(contact));
    });
}

function bottomNavGoChats() {
    document.getElementById('chatDetailSection')?.classList.add('hidden');
    document.getElementById('chatsSection')?.classList.remove('hidden');
    document.getElementById('contactsList')?.classList.add('hidden');
    document.getElementById('callsList')?.classList.add('hidden');
    document.getElementById('chatsList')?.classList.remove('hidden');
    document.getElementById('localChatSearchWrap')?.classList.remove('hidden');
    setActiveNavTab('navChatsBtn');
}

function bottomNavContacts() {
    document.getElementById('chatDetailSection')?.classList.add('hidden');
    document.getElementById('chatsSection')?.classList.remove('hidden');
    document.getElementById('globalSearchResultsList')?.classList.add('hidden');
    document.getElementById('chatsList')?.classList.add('hidden');
    document.getElementById('callsList')?.classList.add('hidden');
    document.getElementById('localChatSearchWrap')?.classList.add('hidden');
    document.getElementById('contactsList')?.classList.remove('hidden');
    renderContactsPanel();
    setActiveNavTab('navContactsBtn');
}
