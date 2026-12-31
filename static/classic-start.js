settingsMenu
    .addItem({
        id: 'account',
        icon: 'user',
        color: '#4E9DE0',
        label: 'Аккаунт',
        sub: 'Номер, имя, «О себе»',
        page: renderAccountPage,
    })
    .addItem({
        id: 'inviteFriends',
        icon: 'link',
        color: '#8B7FE8',
        label: 'Пригласить друзей',
        sub: 'Ссылка-приглашение',
        page: renderInviteFriendsPage,
    })
    .addDivider()
    .addItem({
        id: 'folders',
        icon: 'folder',
        color: '#4E9DE0',
        label: 'Папки',
        sub: 'Сортировка чатов по папкам',
        page: renderFoldersPage,
    })
    .addItem({
        id: 'security',
        icon: 'lock',
        color: '#4FCF6E',
        label: 'Безопасность',
        sub: 'Двухфакторная аутентификация',
        page: renderSecurityPage,
    })
    .addItem({
        id: 'sessions',
        icon: 'laptop',
        color: '#43BFC7',
        label: 'Устройства',
        sub: 'Управление активными сеансами',
        page: renderSessionsPage,
    })
    .addItem({
        id: 'notifications',
        icon: 'bell',
        color: '#F05656',
        label: 'Уведомления',
        sub: 'Звуки и push-уведомления',
        page: renderNotificationsPage,
    })
    .addItem({
        id: 'storage',
        icon: 'save',
        color: '#5A9CE8',
        label: 'Использование памяти',
        sub: 'Кэш и медиафайлы',
        page: renderStoragePage,
    })
    .addItem({
        id: 'theme',
        icon: 'palette',
        color: '#D6549E',
        label: 'Оформление',
        sub: 'Тема и цвета',
        page: renderThemePage,
    })
    .addItem({
        id: 'language',
        icon: 'globe',
        color: '#9B59D0',
        label: 'Язык приложения',
        sub: 'Язык интерфейса',
        page: renderLanguagePage,
    })
    .addItem({
        id: 'uiMode',
        icon: 'laptop',
        color: '#4E9DE0',
        label: 'Интерфейс',
        sub: 'Классический или новый (бета)',
        page: renderUiModePage,
    })
    .addDivider()
    .addItem({ id: 'vars', icon: 'gear', color: '#8E8E93', label: 'Переменные', page: renderVarsPage })
    .addItem({
        id: 'debugDump',
        icon: 'bug',
        color: '#8E8E93',
        label: 'Дебаг-дамп',
        page: renderDebugDumpPage,
    })
    .addItem({
        id: 'device',
        icon: 'wrench',
        color: '#8E8E93',
        label: 'Устройство (протокол)',
        page: renderDevicePage,
    })
    .addItem({
        id: 'gifPreview',
        icon: 'image',
        color: '#8E8E93',
        label: 'Просмотреть Gif',
        page: renderGifPreviewPage,
    })
    .addItem({ id: 'bots', icon: 'bot', color: '#8E8E93', label: 'Кастомные боты', page: renderBotsPage })
    .addItem({
        id: 'scamCheck',
        icon: 'shield',
        color: '#8E8E93',
        label: 'Скам-проверка (ИИ)',
        page: renderScamCheckPage,
    })

    .addItem({ id: 'about', icon: 'info', color: '#8E8E93', label: 'О приложении', page: renderAboutPage })
    .render();

applyLogPanelVisibility();

applySettingsVars(loadSettingsVars());
const localSchedule = import('./tg/mx-ui-schedule.js');
let checkScheduled;
localSchedule
    .then(({ startSchedule }) => {
        checkScheduled = startSchedule(
            (job) =>
                String(selfId) === job.owner &&
                isConnected &&
                ws?.readyState === WebSocket.OPEN &&
                !!chatsById[job.chatId],
            async (job) => {
                const session = e2eSessions[job.chatId];
                if (job.encrypted && session?.status !== 'active') throw new Error('Нет ключа чата');
                if (job.encrypted) await e2eDecryptText(session.aesKey, job.text);
                const text =
                    !job.encrypted && session?.status === 'active'
                        ? await e2eEncryptText(session.aesKey, job.text)
                        : job.text;
                const result = await apiCall(64, {
                    chatId: job.chatId,
                    message: { text, cid: Date.now() },
                    notify: true,
                });
                if (!result.ok) throw new Error('Не удалось подтвердить отправку');
                refreshChatAfterSend(job.chatId);
            }
        );
    })
    .catch((error) => console.warn('Отложенные сообщения', error));
async function showScheduled(chatId) {
    const { openSchedule } = await localSchedule;
    return openSchedule(
        {
            owner: selfId,
            chatId,
            encrypted: e2eSessions[chatId]?.status === 'active',
            protect: (text) => e2eEncryptText(e2eSessions[chatId].aesKey, text),
        },
        chatDisplayName(chatsById[chatId])
    );
}
e2eBridgePull();
checkAuth();
if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
}

ensureScamCheckSettingsLoaded();
connect();

window.addEventListener('online', () => {
    log('🌐 Сеть появилась — переподключаемся', 'info');
    reconnectAttempts = 0;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (!isConnected) connect();
});

window.onbeforeunload = () => {
    if (ws) ws.close();
};
