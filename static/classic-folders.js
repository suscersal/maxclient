// ============ ПАПКИ ЧАТОВ (opcode 272/274/275/276, push 277) ============
// Логика фильтрации портирована из Komet: FoldersModule.chatMatchesFolder
// + FolderFilter enum (lib/backend/models/chat_folder.dart).
// (состояние _folders/_foldersOrder/_activeFolderId объявлено выше, см. комментарий там)

const FolderFilter = {
    UNREAD: 0,
    READ: 1,
    CHANNEL: 2,
    CHAT: 3,
    DIALOG: 4,
    OWNER: 5,
    ADMIN: 6,
    MUTED: 7,
    CONTACT: 8,
    NOT_CONTACT: 9,
    BOT: 10,
    NOT_MUTED: 11,
    MARKED_UNREAD: 12,
    ORG: 13,
};
const FOLDER_CHAT_TYPE_FILTERS = new Set([
    FolderFilter.CONTACT,
    FolderFilter.NOT_CONTACT,
    FolderFilter.CHAT,
    FolderFilter.CHANNEL,
    FolderFilter.BOT,
    FolderFilter.DIALOG,
    FolderFilter.ORG,
]);
const FOLDER_ROLE_FILTERS = new Set([FolderFilter.OWNER, FolderFilter.ADMIN]);
const FOLDER_SHOW_ONLY_FILTERS = new Set([
    FolderFilter.UNREAD,
    FolderFilter.READ,
    FolderFilter.MUTED,
    FolderFilter.NOT_MUTED,
]);

function loadFolders() {
    send(272, { folderSync: 0 });
}

function _sortFolders() {
    if (!_foldersOrder.length) return;
    const idx = {};
    _foldersOrder.forEach((id, i) => {
        idx[id] = i;
    });
    _folders.sort((a, b) => (idx[a.id] ?? 999) - (idx[b.id] ?? 999));
}

function handleFoldersListResponse(payload, opts) {
    if (!payload) return;
    const replace = !!(opts && opts.replace);
    log(`ℹ️ [folders] ответ: ${JSON.stringify(payload).slice(0, 300)}`, 'info');
    // Как в Komet FoldersModule.applyPayload: 'folders' — полный список
    // (только при первом foldersGet), 'folder' — одна созданная/обновлённая
    // папка (ответ на foldersUpdate и push notifFolders), их нужно
    // сливать по id, а не считать заменой всего списка.
    if (Array.isArray(payload.folders)) {
        if (replace) _folders = payload.folders.slice();
        else payload.folders.forEach(_mergeFolder);
    }
    if (payload.folder && typeof payload.folder === 'object') {
        _mergeFolder(payload.folder);
    }
    if (Array.isArray(payload.foldersOrder)) {
        _foldersOrder = payload.foldersOrder;
    }
    _sortFolders();
    // Если активная папка вдруг пропала (удалена с другого устройства) —
    // откатываемся на "Все чаты", чтобы список не остался пустым молча.
    if (_activeFolderId && !_folders.some((f) => f.id === _activeFolderId)) {
        _activeFolderId = null;
    }
    renderFolderTabs();
    // Пересортировываем весь кэш чатов — данные о закреплении (пины)
    // приходят именно отсюда (favorites спец-папки "Все чаты"), а
    // грузятся отдельным запросом ПОСЛЕ первичного renderChats.
    chatsSortedCache = sortChatsForDisplay(chatsSortedCache);
    renderChatsList();
    if (settingsMenu.pages.folders) settingsMenu.refreshPage('folders');
}

function _mergeFolder(folder) {
    if (!folder || !folder.id) return;
    const idx = _folders.findIndex((f) => f.id === folder.id);
    if (idx >= 0) _folders[idx] = folder;
    else _folders.push(folder);
}

function renderFolderTabs() {
    const bar = document.getElementById('folderTabsBar');
    if (!bar) return;
    if (!_folders.length) {
        bar.classList.add('hidden');
        return;
    }
    bar.classList.remove('hidden');
    const tabs = [{ id: null, title: 'Все чаты' }].concat(
        _folders
            .filter((f) => !isAllChatsFolder(f))
            .map((f) => ({ id: f.id, title: (f.emoji ? f.emoji + ' ' : '') + f.title }))
    );
    bar.innerHTML = tabs
        .map(
            (t) => `
        <div class="folder-tab${_activeFolderId === t.id ? ' active' : ''}" onclick="setActiveFolder(${t.id === null ? 'null' : `'${t.id}'`})">${escapeHtml(t.title)}</div>
    `
        )
        .join('');
}

function setActiveFolder(id) {
    _activeFolderId = id;
    renderFolderTabs();
    renderChatsList();
}

function isAllChatsFolder(f) {
    const t = (f.title || '').trim().toLowerCase();
    return f.id === 'all.chat.folder' || t === 'все' || t === 'все чаты' || t === 'all' || t === 'all chats';
}

// Портировано из Komet FoldersModule.chatMatchesFolder — сначала явный
// include (список chatId), иначе набор фильтров: тип чата (хотя бы один
// должен совпасть), роль (владелец/админ — хотя бы одна), и "показывать
// только" (все перечисленные обязаны выполняться).
function chatMatchesFolder(chat, folder) {
    const include = folder.include || [];
    const filters = folder.filters || [];
    if (!include.includes(chat.id)) {
        const typeFilters = filters.filter((f) => FOLDER_CHAT_TYPE_FILTERS.has(f));
        if (!typeFilters.length) return false;
        const otherId = chat.type === 'DIALOG' ? otherParticipantId(chat) : null;
        const isBot = chat.type === 'DIALOG' && (chat.options || []).includes('BOT');
        const isSelf = otherId != null && otherId === selfId;
        const isContact = chat.type === 'DIALOG' && !isSelf && otherId != null && !!contactsById[otherId];
        const matchesType = typeFilters.some((f) => {
            switch (f) {
                case FolderFilter.CHANNEL:
                    return chat.type === 'CHANNEL';
                case FolderFilter.CHAT:
                    return chat.type === 'CHAT' || chat.type === 'GROUP';
                case FolderFilter.DIALOG:
                    return chat.type === 'DIALOG';
                case FolderFilter.CONTACT:
                    return chat.type === 'DIALOG' && !isBot && isContact;
                case FolderFilter.NOT_CONTACT:
                    return chat.type === 'DIALOG' && !isBot && !isSelf && !isContact;
                case FolderFilter.BOT:
                    return isBot;
                default:
                    return false;
            }
        });
        if (!matchesType) return false;
    }
    const roleFilters = filters.filter((f) => FOLDER_ROLE_FILTERS.has(f));
    if (roleFilters.length) {
        const isOwner = chat.owner === selfId;
        const isAdmin = isOwner || (chat.admins || []).includes(selfId);
        const matchesRole = roleFilters.some((f) => (f === FolderFilter.OWNER ? isOwner : isAdmin));
        if (!matchesRole) return false;
    }
    for (const f of filters.filter((f) => FOLDER_SHOW_ONLY_FILTERS.has(f))) {
        const muted = (chat.dontDisturbUntil || 0) !== 0;
        const unread = (chat.newMessages || 0) > 0;
        let ok = true;
        if (f === FolderFilter.UNREAD) ok = unread;
        else if (f === FolderFilter.READ) ok = !unread;
        else if (f === FolderFilter.MUTED) ok = muted;
        else if (f === FolderFilter.NOT_MUTED) ok = !muted;
        if (!ok) return false;
    }
    return true;
}

function getActiveFolderChats(chats) {
    if (!_activeFolderId) return chats;
    const folder = _folders.find((f) => f.id === _activeFolderId);
    if (!folder) return chats;
    return chats.filter((c) => chatMatchesFolder(c, folder));
}

// ---- Управление папками (страница в Настройках) ----
// Сортировка списка чатов: закреплённые — сверху, в порядке из
// favorites спец-папки "Все чаты" (как в Telegram/Komet), остальные —
// по времени последнего события. Вынесено в отдельную функцию, а не
// зашито в renderChats(), потому что папки грузятся ОТДЕЛЬНЫМ,
// более поздним запросом (loadFolders) — когда он приходит, список
// нужно пересортировать заново, не дожидаясь следующего renderChats.
function sortChatsForDisplay(chats) {
    const allFolder = _folders.find(isAllChatsFolder);
    const pinOrder = allFolder?.favorites || [];
    const pinIndex = {};
    pinOrder.forEach((id, i) => {
        pinIndex[id] = i;
    });
    return chats.slice().sort((a, b) => {
        const aPinned = pinIndex[a.id] !== undefined;
        const bPinned = pinIndex[b.id] !== undefined;
        if (aPinned && bPinned) return pinIndex[a.id] - pinIndex[b.id];
        if (aPinned) return -1;
        if (bPinned) return 1;
        const byTime = (b.lastEventTime || 0) - (a.lastEventTime || 0);
        if (byTime !== 0) return byTime;
        return String(b.id).localeCompare(String(a.id));
    });
}

function saveFolder(id, title, includeIds, filters) {
    // ВАЖНО: favorites — это список закреплённых чатов этой папки
    // (для спец-папки "Все чаты" — общий список пинов, см.
    // togglePinChat/isAllChatsFolder). Раньше здесь всегда слался
    // favorites:[] — любое редактирование папки через этот путь
    // стирало бы её закрепления. Сохраняем то, что уже было.
    const existing = id ? _folders.find((f) => f.id === id) : null;
    send(274, {
        id: id || _newFolderId(),
        title: (title || '').trim().slice(0, 20),
        include: includeIds || [],
        filters: filters || [],
        options: existing?.options || [],
        favorites: existing?.favorites || [],
    });
}

// ---- Закрепление чатов (как в Komet: ChatsModule.togglePin) ----
// Реализовано через ту же спец-папку "Все чаты" — chatId просто
// добавляется/убирается из её favorites, тем же foldersUpdate
// (opcode 274), что и обычное редактирование папок.
async function togglePinChat(chatId) {
    // Папки могли ещё не загрузиться — без них некуда писать favorites.
    if (!_folders.length) {
        const r = await apiCall(272, { folderSync: 0 });
        if (r.ok && r.payload) handleFoldersListResponse(r.payload, { replace: true });
    }
    let allFolder = _folders.find(isAllChatsFolder);
    const sameId = (x) => String(x) === String(chatId);
    const before = allFolder ? (allFolder.favorites || []).slice() : [];
    const favorites = before.filter((x) => !sameId(x));
    if (before.length === favorites.length) favorites.push(chatId); // не был закреплён -> закрепляем
    const payload = allFolder
        ? {
              id: allFolder.id,
              title: allFolder.title,
              include: allFolder.include || [],
              filters: allFolder.filters || [],
              options: allFolder.options || [],
              favorites,
          }
        : { id: 'all.chat.folder', title: 'Все чаты', include: [], filters: [], options: [], favorites };
    // Оптимистично: сразу показываем результат, при ошибке откатываем.
    if (allFolder) allFolder.favorites = favorites;
    else {
        allFolder = {
            id: payload.id,
            title: payload.title,
            include: [],
            filters: [],
            options: [],
            favorites,
        };
        _folders.push(allFolder);
    }
    chatsSortedCache = sortChatsForDisplay(chatsSortedCache);
    renderChatsList();
    const res = await apiCall(274, payload);
    if (!res.ok) {
        allFolder.favorites = before;
        chatsSortedCache = sortChatsForDisplay(chatsSortedCache);
        renderChatsList();
        const pl = res.payload || {};
        mxToast(
            'Не удалось изменить закрепление: ' +
                (pl.localizedMessage ||
                    pl.message ||
                    (res.error === 'timeout' ? 'нет ответа' : 'ошибка сервера'))
        );
        return;
    }
    if (res.payload) handleFoldersListResponse(res.payload);
}

function isChatPinned(chatId) {
    const allFolder = _folders.find(isAllChatsFolder);
    return !!(allFolder && (allFolder.favorites || []).some((x) => String(x) === String(chatId)));
}

function deleteFolder(id) {
    if (!confirm('Удалить папку? Чаты внутри неё не удаляются.')) return;
    // Оптимистично убираем сразу — ответ на foldersDelete не обязан
    // содержать полный список папок обратно (см. Komet:
    // FoldersModule.deleteFolders удаляет из локального снапшота по ID
    // запроса, а не по содержимому ответа).
    _folders = _folders.filter((f) => f.id !== id);
    if (_activeFolderId === id) _activeFolderId = null;
    renderFolderTabs();
    renderChatsList();
    if (settingsMenu.pages.folders) settingsMenu.refreshPage('folders');
    send(276, { folderIds: [id] });
}

function _newFolderId() {
    // UUID v4 — как newFolderId() в Komet FoldersModule.
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

let _folderEditorIncludeIds = new Set();
function openFolderEditor(folderId) {
    const folder = folderId ? _folders.find((f) => f.id === folderId) : null;
    _folderEditorIncludeIds = new Set(folder ? folder.include || [] : []);
    const chatsHtml = chatsSortedCache
        .map((c) =>
            selectableContactRowHtml(
                c.id,
                chatDisplayName(c),
                chatAvatarUrl(c),
                _folderEditorIncludeIds.has(c.id),
                '',
                `data-chat-id="${c.id}"`
            )
        )
        .join('');
    const html = `
        <div style="padding:4px 0;">
            <input type="text" id="folderEditorTitle" placeholder="Название папки" maxlength="20"
                value="${escapeHtml(folder ? folder.title : '')}"
                class="pill-input" style="margin-bottom:10px;">
            <div style="font-size:12px;color:#888;margin-bottom:6px;">Чаты в папке:</div>
            <div id="folderEditorChats" style="max-height:260px;overflow-y:auto;">${chatsHtml}</div>
            <div style="display:flex;gap:8px;margin-top:12px;">
                <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="submitFolderEditor('${folder ? folder.id : ''}')">💾 Сохранить</button>
                ${folder ? `<button class="settings-menu-item danger" style="width:auto;padding:8px 14px;" onclick="deleteFolder('${folder.id}');closeFolderEditor();">${icon('trash', 15)} Удалить</button>` : ''}
                <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="closeFolderEditor()">Отмена</button>
            </div>
        </div>
    `;
    let modal = document.getElementById('folderEditorModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'folderEditorModal';
        modal.style.cssText =
            'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:9999;display:flex;align-items:center;justify-content:center;';
        document.body.appendChild(modal);
    }
    modal.innerHTML = `<div style="background:var(--tg-bg,#fff);border-radius:14px;padding:16px;max-width:360px;width:90%;max-height:80vh;overflow-y:auto;">${html}</div>`;
    modal.style.display = 'flex';
}

function closeFolderEditor() {
    const modal = document.getElementById('folderEditorModal');
    if (modal) modal.style.display = 'none';
}

function submitFolderEditor(folderId) {
    const title = document.getElementById('folderEditorTitle').value.trim();
    if (!title) {
        log('❌ Введите название папки', 'error');
        return;
    }
    const ids = Array.from(document.querySelectorAll('#folderEditorChats input[type=checkbox]:checked')).map(
        (el) => Number(el.dataset.chatId)
    );
    saveFolder(folderId || null, title, ids, []);
    closeFolderEditor();
}

function renderFoldersPage() {
    if (!_folders.length) {
        return `
            <div style="padding:12px 0;color:#888;font-size:13px;">Папок пока нет.</div>
            <button class="settings-menu-item" style="width:auto;padding:8px 14px;" onclick="openFolderEditor(null)">${icon('plus', 15)} Создать папку</button>
        `;
    }
    const rows = _folders
        .filter((f) => !isAllChatsFolder(f))
        .map(
            (f) => `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--tg-border,#eee);">
            <span>${f.emoji ? f.emoji + ' ' : ''}${escapeHtml(f.title)}</span>
            <button class="settings-menu-item" style="width:auto;padding:4px 10px;" onclick="openFolderEditor('${f.id}')">${icon('edit', 15)}</button>
        </div>
    `
        )
        .join('');
    return `
        <div style="padding:4px 0;">${rows}</div>
        <button class="settings-menu-item" style="width:auto;padding:8px 14px;margin-top:8px;" onclick="openFolderEditor(null)">${icon('plus', 15)} Создать папку</button>
    `;
}
