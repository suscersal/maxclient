// ========================================
// SETTINGS FUNCTIONS
// ========================================

function loadSettingsVars() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_settings_vars') || '{}');
    } catch (e) {
        return {};
    }
}

function applySettingsVars(vars) {
    Object.entries(vars).forEach(([k, v]) => {
        document.documentElement.style.setProperty('--' + k, v);
    });
}

function addSettingRow(key = '', value = '') {
    const container = document.getElementById('settingsRowsContainer');
    if (!container) return;
    const empty = container.querySelector('.settings-empty');
    if (empty) empty.remove();
    const row = document.createElement('div');
    row.className = 'settings-row';
    row.innerHTML = `
    <input class="setting-key" placeholder="Название" value="${escapeHtml(key)}">
    <input class="setting-value" placeholder="Значение" value="${escapeHtml(value)}">
`;
    container.appendChild(row);
    settingsMenu.refreshPage('vars');
}

function saveSettings() {
    const vars = {};
    document.querySelectorAll('#page-vars .settings-row').forEach((row) => {
        const k = row.querySelector('.setting-key').value.trim();
        const v = row.querySelector('.setting-value').value.trim();
        if (k) vars[k] = v;
    });
    localStorage.setItem('maxclient_settings_vars', JSON.stringify(vars));
    applySettingsVars(vars);
    log('✅ Настройки сохранены', 'success');
    settingsMenu.refreshPage('vars');
}

// ========================================
// SETTINGS MODAL CONTROL
// ========================================

function openSettingsModal() {
    const modal = document.getElementById('settingsModal');
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
    settingsMenu.refreshAll();
    settingsMenu.showList();
}

function closeSettingsModal() {
    const modal = document.getElementById('settingsModal');
    modal.classList.remove('active');
    document.body.style.overflow = '';
    stopPyLogPoll();
}

document.getElementById('settingsModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSettingsModal();
});

document.getElementById('scamAllCheckedModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeScamAllCheckedModal();
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.getElementById('settingsModal').classList.contains('active')) {
        closeSettingsModal();
    }
    if (e.key === 'Escape' && document.getElementById('scamAllCheckedModal').classList.contains('active')) {
        closeScamAllCheckedModal();
    }
});

// ========================================
// АУТЕНТИФИКАЦИЯ
// ========================================

// Вход звонком для иностранных номеров (Komet 0.5.22+: callOutParams -> authCheckCall -> authByTrack)
let callOutTimer = null,
    callOutTick = null;
function stopCallOut() {
    clearTimeout(callOutTimer);
    clearInterval(callOutTick);
    callOutTimer = callOutTick = null;
}

async function applyVerifyResult(data) {
    if (data.needPassword) {
        document.getElementById('passwordSection').classList.remove('hidden');
        document.getElementById('passwordHint').textContent = '💡 Подсказка: ' + (data.hint || '');
        document.getElementById('passwordEmail').textContent = '📧 ' + (data.email || '');
        document.getElementById('authStatus').textContent = '🔒 Требуется ввод пароля';
        log('🔒 Требуется ввод пароля', 'info');
        return;
    }
    if (data.needRegistration) {
        document.getElementById('registrationSection').classList.remove('hidden');
        document.getElementById('authStatus').textContent = '🆕 Этого номера ещё нет в MAX — введите имя';
        log('🆕 Аккаунт не найден, нужна регистрация', 'info');
        return;
    }
    if (data.success) {
        log('✅ Авторизация успешна!', 'success');
        setStatus('Авторизован', 'success');
        showAuthenticatedUI();
        if (isConnected) {
            send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
        }
        return;
    }
    log('❌ Ошибка: ' + (data.error || 'Не удалось войти'), 'error');
    document.getElementById('authStatus').textContent = '❌ ' + (data.error || 'Не удалось войти');
}

function startCallOut(co) {
    stopCallOut();
    const status = document.getElementById('authStatus');
    const t0 = Date.now();
    let number = null;
    const expired = () => {
        stopCallOut();
        status.textContent = '⌛ Время вышло. Запросите вход заново.';
    };
    const render = () => {
        const left = Math.max(0, Math.round((co.ttl - (Date.now() - t0)) / 1000));
        status.textContent = number
            ? '📞 Позвоните со своего телефона на номер ' +
              number +
              ' и дождитесь подтверждения. Осталось ' +
              left +
              ' с'
            : '⏳ Получаю номер для звонка… Осталось ' + left + ' с';
    };
    render();
    callOutTick = setInterval(() => {
        if (Date.now() - t0 >= co.ttl) {
            expired();
            return;
        }
        render();
    }, 1000);
    const poll = async () => {
        if (Date.now() - t0 >= co.ttl) return;
        try {
            const res = await fetch('/api/call-out/check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ trackId: co.trackId }),
            });
            const d = await res.json();
            if (d.error) {
                stopCallOut();
                status.textContent = '❌ ' + d.error;
                return;
            }
            if (d.status === 1 && d.callNumber && d.callNumber !== number) {
                number = d.callNumber;
                render();
            }
            if (d.status === 2) {
                stopCallOut();
                status.textContent = '⏳ Звонок получен, выполняю вход…';
                const lr = await fetch('/api/call-out/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ trackId: co.trackId }),
                });
                await applyVerifyResult(await lr.json());
                return;
            }
            if (d.status === 3) {
                expired();
                return;
            }
        } catch (e) {
            /* сеть моргнула — повторим */
        }
        callOutTimer = setTimeout(poll, co.pollingInterval);
    };
    poll();
}

document.getElementById('requestOtp').onclick = async () => {
    const phone = document
        .getElementById('phone')
        .value.trim()
        .replace(/[\s\-\(\)]/g, '');
    if (!phone || phone === '+7') {
        log('❌ Введите номер телефона', 'error');
        return;
    }
    phoneNumber = phone;
    document.getElementById('authStatus').textContent = '⏳ Отправляю код...';
    try {
        const res = await fetch('/api/start-auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone }),
        });
        const data = await res.json();
        if (data.success && data.callOut) {
            log('📞 Для этого номера вход по звонку', 'info');
            startCallOut(data.callOut);
            return;
        }
        if (data.success) {
            log('✅ Код отправлен', 'success');
            document.getElementById('authStatus').textContent = '✅ Код отправлен. Введите код из SMS.';
            startResendTimer(60);
            return;
        } else {
            log('⚠️ ' + (data.error || 'Неизвестная ошибка'), 'info');
        }
    } catch (e) {
        log('⚠️ API недоступен, использую WebSocket', 'info');
    }
    if (isConnected) {
        send(17, { phone, type: 'START_AUTH' });
        document.getElementById('authStatus').textContent = '⏳ Отправляю код через WebSocket...';
    } else {
        log('❌ Нет соединения', 'error');
        document.getElementById('authStatus').textContent = '❌ Нет соединения с сервером';
    }
};

document.getElementById('verifyCode').onclick = async () => {
    const code = document.getElementById('code').value.trim();
    if (!code) {
        log('❌ Введите код', 'error');
        return;
    }
    document.getElementById('authStatus').textContent = '⏳ Проверяю код...';
    try {
        const res = await fetch('/api/verify-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
        });
        const data = await res.json();
        if (data.needPassword) {
            document.getElementById('passwordSection').classList.remove('hidden');
            document.getElementById('passwordHint').textContent = '💡 Подсказка: ' + (data.hint || '');
            document.getElementById('passwordEmail').textContent = '📧 ' + (data.email || '');
            document.getElementById('authStatus').textContent = '🔒 Требуется ввод пароля';
            log('🔒 Требуется ввод пароля', 'info');
            return;
        }
        if (data.needRegistration) {
            document.getElementById('registrationSection').classList.remove('hidden');
            document.getElementById('authStatus').textContent = '🆕 Этого номера ещё нет в MAX — введите имя';
            log('🆕 Аккаунт не найден, нужна регистрация', 'info');
            return;
        }
        if (data.success) {
            log('✅ Авторизация успешна!', 'success');
            setStatus('Авторизован', 'success');
            showAuthenticatedUI();
            if (isConnected) {
                send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
            }
            return;
        } else {
            log('❌ Ошибка: ' + (data.error || 'Неверный код'), 'error');
            document.getElementById('authStatus').textContent = '❌ ' + (data.error || 'Неверный код');
            return;
        }
    } catch (e) {
        log('⚠️ API недоступен, использую WebSocket', 'info');
    }
    if (!otpToken) {
        log('❌ Сначала запросите код', 'error');
        document.getElementById('authStatus').textContent = '❌ Сначала запросите код';
        return;
    }
    if (isConnected) {
        send(18, {
            token: otpToken,
            verifyCode: code,
            authTokenType: 'CHECK_CODE',
            phone: phoneNumber,
        });
        document.getElementById('authStatus').textContent = '⏳ Проверяю код через WebSocket...';
    } else {
        log('❌ Нет соединения', 'error');
        document.getElementById('authStatus').textContent = '❌ Нет соединения с сервером';
    }
};

document.getElementById('verifyPassword').onclick = async () => {
    const password = document.getElementById('password').value.trim();
    if (!password) {
        log('❌ Введите пароль', 'error');
        return;
    }
    document.getElementById('authStatus').textContent = '⏳ Проверяю пароль...';
    try {
        const res = await fetch('/api/verify-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password }),
        });
        const data = await res.json();
        if (data.success) {
            log('✅ Пароль принят!', 'success');
            document.getElementById('passwordSection').classList.add('hidden');
            document.getElementById('password').value = '';
            document.getElementById('authStatus').textContent = '✅ Вход выполнен!';
            setTimeout(() => {
                setStatus('Переподключение...', 'info');
                showAuthenticatedUI();
                if (ws) ws.close();
            }, 1000);
        } else if (data.needPassword) {
            document.getElementById('passwordHint').textContent = '💡 Подсказка: ' + (data.hint || '');
            document.getElementById('authStatus').textContent = '❌ ' + (data.error || 'Неверный пароль');
            document.getElementById('password').value = '';
            log('❌ Неверный пароль', 'error');
        } else {
            log('❌ Ошибка: ' + (data.error || 'Неверный пароль'), 'error');
            document.getElementById('authStatus').textContent = '❌ ' + (data.error || 'Неверный пароль');
        }
    } catch (e) {
        log('❌ Ошибка соединения', 'error');
    }
};

document.getElementById('completeRegistration').onclick = async () => {
    const firstName = document.getElementById('regFirstName').value.trim();
    const lastName = document.getElementById('regLastName').value.trim();
    if (!firstName) {
        log('❌ Введите имя', 'error');
        return;
    }
    document.getElementById('authStatus').textContent = '⏳ Завершаю регистрацию...';
    try {
        const res = await fetch('/api/complete-registration', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName, lastName }),
        });
        const data = await res.json();
        if (data.success) {
            log('✅ Регистрация завершена!', 'success');
            document.getElementById('registrationSection').classList.add('hidden');
            document.getElementById('authStatus').textContent = '✅ Аккаунт создан!';
            setStatus('Авторизован', 'success');
            showAuthenticatedUI();
            if (isConnected) {
                send(19, { chatsSync: 0, contactsSync: 0, interactive: true });
            }
        } else {
            log('❌ Ошибка: ' + (data.error || 'Не удалось завершить регистрацию'), 'error');
            document.getElementById('authStatus').textContent =
                '❌ ' + (data.error || 'Не удалось завершить регистрацию');
        }
    } catch (e) {
        log('❌ Ошибка соединения', 'error');
        document.getElementById('authStatus').textContent = '❌ Ошибка соединения';
    }
};

async function handleResendCode() {
    const phone = document
        .getElementById('phone')
        .value.trim()
        .replace(/[\s\-\(\)]/g, '');
    if (!phone || phone === '+7') {
        log('❌ Введите номер телефона', 'error');
        return;
    }
    document.getElementById('authStatus').textContent = '⏳ Отправляю код повторно...';
    startResendTimer(60);
    try {
        const res = await fetch('/api/resend-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone }),
        });
        const data = await res.json();
        if (data.success) {
            log('✅ Код отправлен повторно', 'success');
            document.getElementById('authStatus').textContent = '✅ Код отправлен повторно. Проверьте SMS.';
            return;
        }
    } catch (e) {
        log('⚠️ API resend failed, using WebSocket', 'info');
    }
    if (isConnected) {
        send(17, { phone, type: 'START_AUTH' });
    }
}

document.getElementById('resendCode').onclick = handleResendCode;

let resendTimer = null;
let resendSeconds = 0;

function startResendTimer(seconds = 60) {
    const btn = document.getElementById('resendCode');
    resendSeconds = seconds;
    btn.disabled = true;
    if (resendTimer) clearInterval(resendTimer);
    resendTimer = setInterval(() => {
        resendSeconds--;
        if (resendSeconds <= 0) {
            clearInterval(resendTimer);
            btn.disabled = false;
            btn.textContent = 'Получить код повторно';
            btn.style.background = '#6c757d';
        } else {
            btn.textContent = `Получить код повторно (${resendSeconds}с)`;
            btn.style.background = '#adb5bd';
        }
    }, 1000);
}

function handleLogout() {
    if (confirm('Вы уверены, что хотите выйти из аккаунта?')) {
        logout();
        closeSettingsModal();
    }
}

async function logout() {
    try {
        await fetch('/api/logout', { method: 'POST' });
    } catch (e) {}
    selfId = null;
    contactsById = {};
    chatsById = {};
    currentChatId = null;
    otpToken = null;
    phoneNumber = '';
    showLoginUI();
    log('👋 Вы вышли из аккаунта', 'info');
    setStatus('Отключено', 'info');
    document.getElementById('connectionBadge').className = 'badge offline';
    document.getElementById('connectionBadge').textContent = 'Нет сети';
    settingsMenu.refreshAll();
}

document.getElementById('backBtn').onclick = () => {
    currentChatId = null;
    exitBotChatInlineMode();
    updateBotWebAppButton(null);
    document.getElementById('chatDetailSection').classList.add('hidden');
    showBottomNav();
    bottomNavGoChats();
};

// ── Системная «Назад» (Android-жест/кнопка, кнопка браузера): закрывает верхний слой, а не выходит из приложения ──
// Пока открыт хоть один слой (модалка, просмотрщик, настройки, экран чата), в истории лежит одна запись-страховка;
// popstate снимает её и закрывает верхний слой. Слои перечислены сверху вниз.
const MxBack = (() => {
    const el = (id) => document.getElementById(id);
    const act = (id) => {
        const e = el(id);
        return !!e && e.classList.contains('active');
    };
    const shown = (id) => {
        const e = el(id);
        return !!e && !!e.style.display && e.style.display !== 'none';
    };
    const layers = [
        {
            open: () => document.querySelector('.mx-regions[open]'),
            close: () => document.querySelector('.mx-regions[open]').close(),
        },
        { open: () => el('videoEditor').open, close: () => el('videoEditor').close('cancel') },
        { open: () => el('photoEditor').open, close: () => el('photoEditor').close('cancel') },
        {
            open: () => {
                const e = el('miniappOverlay');
                return !!e && !e.classList.contains('hidden');
            },
            close: () => closeMiniApp(),
        },
        { open: () => shown('storyCreator'), close: () => closeStoryCreator() },
        { open: () => shown('storyViewer'), close: () => closeStoryViewer() },
        { open: () => act('photoViewer'), close: () => closePhotoViewer() },
        { open: () => act('videoModal'), close: () => closeVideoModal() },
        { open: () => shown('folderEditorModal'), close: () => closeFolderEditor() },
        { open: () => act('scamAllCheckedModal'), close: () => closeScamAllCheckedModal() },
        { open: () => act('contactPhotosModal'), close: () => closeContactPhotosModal() },
        { open: () => act('chatMediaModal'), close: () => closeChatMediaModal() },
        { open: () => act('blockedContactsModal'), close: () => closeBlockedContactsModal() },
        { open: () => act('newChatModal'), close: () => closeNewChatModal() },
        { open: () => act('chatProfileModal'), close: () => closeChatProfile() },
        {
            open: () => act('settingsModal'),
            close: () => {
                if (settingsMenu.currentPage) settingsMenu.showList();
                else closeSettingsModal();
            },
        },
        {
            open: () => {
                const e = el('chatDetailSection');
                return !!e && !e.classList.contains('hidden');
            },
            close: () => {
                const b = el('backBtn');
                if (b && b.onclick) b.onclick();
            },
        },
    ];
    let sent = false,
        skip = false,
        raf = 0;
    const top = () => {
        for (const L of layers) {
            try {
                if (L.open()) return L;
            } catch (e) {
                /* слой ещё не инициализирован */
            }
        }
        return null;
    };
    const sync = () => {
        raf = 0;
        const t = top();
        if (t && !sent) {
            try {
                history.pushState({ mxBack: 1 }, '');
                sent = true;
            } catch (e) {}
        } else if (!t && sent) {
            sent = false;
            skip = true;
            try {
                history.back();
            } catch (e) {
                skip = false;
            }
        }
    };
    const schedule = () => {
        if (!raf) raf = requestAnimationFrame(sync);
    };
    window.addEventListener('popstate', () => {
        if (skip) {
            skip = false;
            return;
        }
        if (!sent) return;
        sent = false; // запись-страховку браузер уже снял
        const t = top();
        if (t) {
            try {
                t.close();
            } catch (e) {
                console.warn('[back]', e);
            }
        }
        schedule(); // слои остались (или закрытие отменено) — вернём запись
    });
    new MutationObserver(schedule).observe(document.body, {
        attributes: true,
        subtree: true,
        attributeFilter: ['class', 'style'],
    });
    schedule();
    return { top, schedule };
})();

document.getElementById('sendMessageBtn').onclick = async () => {
    if (activeBotChatId) {
        sendBotChatMessage();
        return;
    }
    const text = document.getElementById('messageText').value.trim();
    if (!text || currentChatId == null) return;
    let outText = text;
    const session = e2eSessions[currentChatId];
    if (session && session.status === 'active') {
        try {
            outText = await e2eEncryptText(session.aesKey, text);
        } catch (err) {
            log('❌ Ошибка шифрования сообщения: ' + err, 'error');
            return;
        }
    }
    const messagePayload = {
        text: outText,
        cid: Date.now(),
        elements: [],
        attaches: [],
    };
    if (replyingToMessage) {
        // См. deleteMessageAction/sendReadMark: id нельзя гнать через
        // Number() — большие id (>2^53) при этом округляются, и на
        // сервер уходит ссылка на несуществующее/чужое сообщение.
        messagePayload.link = {
            type: 'REPLY',
            chatId: currentChatId,
            messageId: replyingToMessage.id,
        };
    }
    send(64, {
        chatId: currentChatId,
        message: messagePayload,
        notify: true,
    });
    document.getElementById('messageText').value = '';
    updateComposerSendState();
    saveDraft(currentChatId, '');
    cancelReply();
};

document.getElementById('attachBtn').addEventListener('click', (e) => {
    if (currentChatId == null) {
        e.preventDefault();
        log('❌ Сначала откройте чат', 'error');
    }
});

document.getElementById('attachFileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ''; // чтобы можно было выбрать тот же файл повторно
    if (!files.length || currentChatId == null) return;
    const chatId = currentChatId;
    const editors = files.map((file) => {
        if (/^image\/(jpeg|png|webp)$/.test(file.type)) return editAttachmentPhoto;
        if (/^video\/(mp4|quicktime)$/.test(file.type) || (!file.type && /\.(mp4|mov)$/i.test(file.name))) {
            return editAttachmentVideo;
        }
    });
    let remaining = editors.filter(Boolean).length;
    try {
        for (const [index, edit] of editors.entries()) {
            if (!edit) continue;
            remaining--;
            const result = await edit(files[index], remaining > 0);
            if (!result || currentChatId !== chatId) return;
            files[index] = result;
        }
    } catch (error) {
        console.error('Редактор вложений', error);
        alert('Не удалось обработать файл. Вложения не отправлены.');
        return;
    }
    const queue = await attachmentQueue;
    for (const file of files) {
        queue.add(
            file.name,
            () => ({ file, photo: file.type.startsWith('image/') }),
            async (attach, cid) => {
                const response = await apiCall(64, {
                    chatId,
                    message: { text: '', cid, attaches: [attach] },
                    notify: true,
                });
                if (!response.ok) {
                    throw { retryable: response.error !== 'timeout' };
                }
                refreshChatAfterSend(chatId);
            }
        );
    }
});

const attachmentQueue = Promise.all([
    import('./tg/mx-ui-uploads.js'),
    import('./tg/mx-ui-transfer-panel.js'),
]).then(([{ createUploadQueue }, { uploadPanel }]) => {
    const account = Number(new URLSearchParams(location.search).get('account')) || 1;
    const queue = createUploadQueue(
        account,
        uploadPanel((id, command) => queue.action(id, command))
    );
    return queue;
});

document.getElementById('messageText').addEventListener('input', (e) => {
    if (currentChatId) saveDraft(currentChatId, e.target.value);
});

function getDrafts() {
    try {
        return JSON.parse(localStorage.getItem('maxclient_drafts') || '{}');
    } catch (e) {
        return {};
    }
}

function saveDraft(chatId, text) {
    const drafts = getDrafts();
    if (text) {
        drafts[chatId] = text;
    } else {
        delete drafts[chatId];
    }
    localStorage.setItem('maxclient_drafts', JSON.stringify(drafts));
}

document.querySelectorAll('input').forEach((el) => {
    el.onkeypress = (e) => {
        if (e.key === 'Enter') {
            const map = {
                phone: 'requestOtp',
                code: 'verifyCode',
                password: 'verifyPassword',
                messageText: 'sendMessageBtn',
            };
            document.getElementById(map[el.id])?.click();
        }
    };
});

function getAutoreplySettings(chatId) {
    try {
        const all = JSON.parse(localStorage.getItem('maxclient_autoreply') || '{}');
        return all[chatId] || { enabled: false, text: '', firstReplySent: false };
    } catch (e) {
        return { enabled: false, text: '', firstReplySent: false };
    }
}

function saveAutoreplySettings(chatId, settings) {
    const all = JSON.parse(localStorage.getItem('maxclient_autoreply') || '{}');
    all[chatId] = settings;
    localStorage.setItem('maxclient_autoreply', JSON.stringify(all));
}

async function checkAuth() {
    try {
        const res = await fetch('/api/check-auth');
        const data = await res.json();
        if (!data.authenticated) {
            showLoginUI();
        }
    } catch (e) {
        showLoginUI();
    }
}
