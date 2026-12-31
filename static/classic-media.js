// Проверяет, может ли текущий пользователь писать в данный чат
function canWriteToChat(chat) {
    if (!chat || !selfId) return false;

    // Если это диалог — проверяем тип контакта (бот/канал)
    if (chat.type === 'DIALOG') {
        const otherId = otherParticipantId(chat);
        const contact = contactsById[otherId];

        // Боты обычно принимают сообщения всегда (если они публичные),
        // а вот каналы часто имеют флаг запрета отправки.
        if (contact && Array.isArray(contact.options)) {
            // Типичные флаги: CHANNEL, BROADCAST, NO_MESSAGES_FOR_SUBSCRIBERS
            if (contact.options.includes('CHANNEL') || contact.options.includes('BROADCAST')) {
                // В реальном протоколе здесь должен быть отдельный флаг "can_send".
                // Пока просто разрешаем отправку всем авторизованным пользователям,
                // так как точный флаг неизвестен из предоставленного кода.
                return true;
            }
        }
        return true;
    }

    // Обычная группа (chat.type === 'CHAT' в протоколе MAX) —
    // писать может любой участник.
    if (chat.type === 'CHAT') {
        return isChatMember(chat);
    }

    // Канал — по умолчанию это broadcast-only (пишет только
    // владелец/админы), обычные подписчики только читают.
    if (chat.type === 'CHANNEL') {
        if (!isChatMember(chat)) return false;
        const ownerId = chat.owner;
        const adminIds = chat.adminParticipants || {};
        return selfId === ownerId || !!adminIds[selfId];
    }

    return false;
}
// ========================================
// ПЛЕЕР (сокращён)
// ========================================
let currentVideoUrl = null;
let currentViewerMessageId = null;
let currentPhotoUrl = null;
let isPlaying = false;
let isMuted = false;
let controlsTimeout = null;
let isControlsVisible = true;
let currentProfilePayload = null;

// ---- EMOJI CDN ----
const EMOJI_CDN_URLS = {
    '👍': 'https://st.max.ru/emojis/1F44D_48.webp',
    '🇷🇺': 'https://st.max.ru/emojis/1F1F7-1F1FA_48.webp',
    '❤️': 'https://st.max.ru/emojis/2764_48.webp',
    '😂': 'https://st.max.ru/emojis/1F602_48.webp',
    '😮': 'https://st.max.ru/emojis/1F62E_48.webp',
    '😢': 'https://st.max.ru/emojis/1F622_48.webp',
    '🙏': 'https://st.max.ru/emojis/1F64F_48.webp',
    '🔥': 'https://st.max.ru/emojis/1F525_48.webp',
    '👏': 'https://st.max.ru/emojis/1F44F_48.webp',
    '👎': 'https://st.max.ru/emojis/1F44E_48.webp',
    '😱': 'https://st.max.ru/emojis/1F631_48.webp',
    '🤢': 'https://st.max.ru/emojis/1F922_48.webp',
    '💔': 'https://st.max.ru/emojis/1F494_48.webp',
    '🤩': 'https://st.max.ru/emojis/1F929_48.webp',
    '💀': 'https://st.max.ru/emojis/1F480_48.webp',
    '🤟': 'https://st.max.ru/emojis/1F91F_48.webp',
    '🤡': 'https://st.max.ru/emojis/1F921_48.webp',
    '😎': 'https://st.max.ru/emojis/1F60E_48.webp',
    '🤨': 'https://st.max.ru/emojis/1F928_48.webp',
    '😐': 'https://st.max.ru/emojis/1F610_48.webp',
    '🤪': 'https://st.max.ru/emojis/1F92A_48.webp',
    '😀': 'https://st.max.ru/emojis/1F600_48.webp',
    '🤤': 'https://st.max.ru/emojis/1F924_48.webp',
    '😇': 'https://st.max.ru/emojis/1F607_48.webp',
    '😘': 'https://st.max.ru/emojis/1F618_48.webp',
    '🥰': 'https://st.max.ru/emojis/1F970_48.webp',
    '🥳': 'https://st.max.ru/emojis/1F973_48.webp',
    '🌚': 'https://st.max.ru/emojis/1F31A_48.webp',
    '🌝': 'https://st.max.ru/emojis/1F31D_48.webp',
    '😴': 'https://st.max.ru/emojis/1F634_48.webp',
    '😈': 'https://st.max.ru/emojis/1F608_48.webp',
    '🤬': 'https://st.max.ru/emojis/1F92C_48.webp',
    '😏': 'https://st.max.ru/emojis/1F60F_48.webp',
    '🤔': 'https://st.max.ru/emojis/1F914_48.webp',
    '🫣': 'https://st.max.ru/emojis/1FAE3_48.webp',
    '😳': 'https://st.max.ru/emojis/1F633_48.webp',
    '😔': 'https://st.max.ru/emojis/1F614_48.webp',
    '🥲': 'https://st.max.ru/emojis/1F972_48.webp',
    '🐱': 'https://st.max.ru/emojis/1F431_48.webp',
    '🐶': 'https://st.max.ru/emojis/1F436_48.webp',
    '💪': 'https://st.max.ru/emojis/1F4AA_48.webp',
    '🤞': 'https://st.max.ru/emojis/1F91E_48.webp',
    '👋': 'https://st.max.ru/emojis/1F44B_48.webp',
    '🤝': 'https://st.max.ru/emojis/1F91D_48.webp',
    '💋': 'https://st.max.ru/emojis/1F48B_48.webp',
    '👑': 'https://st.max.ru/emojis/1F451_48.webp',
    '🍷': 'https://st.max.ru/emojis/1F377_48.webp',
    '🍑': 'https://st.max.ru/emojis/1F351_48.webp',
    '✨': 'https://st.max.ru/emojis/2728_48.webp',
};
// ========================================
// КЭШИРОВАНИЕ ЭМОДЗИ (картинки CDN)
// ========================================
const EMOJI_CACHE_KEY = 'maxclient_emoji_cache';
const EMOJI_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 часа

async function loadEmojiToCache() {
    try {
        const cached = localStorage.getItem(EMOJI_CACHE_KEY);
        let cache = {};
        let needUpdate = true;
        if (cached) {
            try {
                cache = JSON.parse(cached);
                if (cache.timestamp && Date.now() - cache.timestamp < EMOJI_CACHE_TTL) {
                    needUpdate = false;
                }
            } catch (e) {}
        }
        if (!needUpdate && cache.data) return;
        // Нужно обновить кэш — загружаем все картинки
        const newCache = { data: {}, timestamp: Date.now() };
        for (const [emoji, url] of Object.entries(EMOJI_CDN_URLS)) {
            try {
                const resp = await fetch(url);
                if (resp.ok) {
                    const blob = await resp.blob();
                    const reader = new FileReader();
                    const dataUrl = await new Promise((resolve) => {
                        reader.onload = () => resolve(reader.result);
                        reader.readAsDataURL(blob);
                    });
                    newCache.data[emoji] = dataUrl;
                } else {
                    // Если не удалось загрузить, оставляем оригинальный URL
                }
            } catch (e) {
                console.warn('Failed to cache emoji:', emoji, e);
            }
        }
        localStorage.setItem(EMOJI_CACHE_KEY, JSON.stringify(newCache));
        // После кэширования можно обновить страницу, но мы просто сохраним.
        // Можно добавить функцию getEmojiSrc, которая будет использовать кэш.
    } catch (e) {
        console.warn('Emoji cache failed:', e);
    }
}

// Функция получения src для эмодзи (сначала из кэша, потом с CDN)
function getEmojiSrc(emoji) {
    try {
        const cached = localStorage.getItem(EMOJI_CACHE_KEY);
        if (cached) {
            const cache = JSON.parse(cached);
            if (cache.data && cache.data[emoji]) {
                return cache.data[emoji]; // dataURL
            }
        }
    } catch (e) {}
    return EMOJI_CDN_URLS[emoji] || null;
}

// Предзагрузка при старте
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => loadEmojiToCache());
} else {
    loadEmojiToCache();
}

function getEmojiCDNUrl(emoji) {
    const code = emoji.codePointAt(0).toString(16).toUpperCase();
    return `https://st.max.ru/emojis/${code}_48.webp`;
}

const video = document.getElementById('videoPlayer');
video.muted = false;
const modal = document.getElementById('videoModal');
const progressFill = document.getElementById('progressFill');
const bufferBar = document.getElementById('bufferBar');
const currentTimeEl = document.getElementById('currentTime');
const totalTimeEl = document.getElementById('totalTime');
const playPauseIcon = document.getElementById('playPauseIcon');

function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function updateProgress() {
    if (!video.duration) return;
    const percent = (video.currentTime / video.duration) * 100;
    progressFill.style.width = percent + '%';
    currentTimeEl.textContent = formatTime(video.currentTime);
    totalTimeEl.textContent = formatTime(video.duration);
}

function updateBuffer() {
    if (!video.buffered || !video.buffered.length) return;
    const bufferedEnd = video.buffered.end(video.buffered.length - 1);
    const percent = (bufferedEnd / video.duration) * 100;
    bufferBar.style.width = percent + '%';
}

function togglePlay() {
    if (video.paused) {
        video.play().catch(() => {});
        playPauseIcon.textContent = '⏸';
        isPlaying = true;
    } else {
        video.pause();
        playPauseIcon.textContent = '▶';
        isPlaying = false;
    }
}

function toggleMute() {
    video.muted = !video.muted;
    isMuted = video.muted;
    document.getElementById('muteIcon').innerHTML = icon(isMuted ? 'volumeOff' : 'volume', 20);
    const slider = document.getElementById('volumeSlider');
    if (slider) slider.value = isMuted ? 0 : Math.round((video.volume || 1) * 100);
}

function setVolumeFromSlider(value) {
    const v = Number(value) / 100;
    video.volume = v;
    video.muted = v === 0;
    isMuted = video.muted;
    document.getElementById('muteIcon').innerHTML = icon(
        video.muted ? 'volumeOff' : v < 0.5 ? 'volumeLow' : 'volume',
        20
    );
}

function toggleFullscreen() {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
        document.exitFullscreen?.().catch(() => {});
    }
}

function seekVideo(e) {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    video.currentTime = x * video.duration;
}

function showControls() {
    const controls = document.getElementById('playerControls');
    controls.style.opacity = '1';
    isControlsVisible = true;
    clearTimeout(controlsTimeout);
    controlsTimeout = setTimeout(() => {
        if (isPlaying) {
            controls.style.opacity = '0';
            isControlsVisible = false;
        }
    }, 3000);
}

function hideControls() {
    if (isPlaying) {
        document.getElementById('playerControls').style.opacity = '0';
        isControlsVisible = false;
    }
}

video.addEventListener('timeupdate', updateProgress);
video.addEventListener('progress', updateBuffer);
video.addEventListener('loadedmetadata', () => {
    totalTimeEl.textContent = formatTime(video.duration);
    updateProgress();
});
video.addEventListener('play', () => {
    playPauseIcon.textContent = '⏸';
    isPlaying = true;
    showControls();
});
video.addEventListener('pause', () => {
    playPauseIcon.textContent = '▶';
    isPlaying = false;
    showControls();
});
video.addEventListener('click', togglePlay);

modal.addEventListener('mousemove', showControls);
modal.addEventListener('touchstart', showControls);

document.querySelector('.video-wrapper').addEventListener('click', (e) => {
    if (e.target === e.currentTarget || e.target.tagName === 'VIDEO') {
        if (isControlsVisible) {
            hideControls();
        } else {
            showControls();
        }
    }
});

document.addEventListener('keydown', (e) => {
    if (!modal.classList.contains('active')) return;
    if (e.key === ' ' || e.key === 'Space') {
        e.preventDefault();
        togglePlay();
    }
    if (e.key === 'Escape') {
        closeVideoModal();
    }
    if (e.key === 'f' || e.key === 'F') {
        toggleFullscreen();
    }
    if (e.key === 'm' || e.key === 'M') {
        toggleMute();
    }
});

async function inlineVideoTap(uid) {
    const container = document.getElementById(uid);
    if (!container) return;
    const existingVideo = container.querySelector('video');
    if (existingVideo) {
        existingVideo.paused ? existingVideo.play() : existingVideo.pause();
        _showVideoControls(uid);
        return;
    }
    const messageId = container.dataset.msgId;
    const chatId = container.dataset.chatId;
    const token = container.dataset.token;
    const videoId = container.dataset.videoId;
    if (!token || !videoId) {
        log('❌ Нет данных для видео', 'error');
        return;
    }
    container.classList.add('loading');
    try {
        const res = await fetch('/api/video-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId, chatId, token, videoId }),
        });
        const data = await res.json();
        const sources = data.sources || {};
        const best = sources['720p'] || sources['480p'] || Object.values(sources)[0];
        if (!best) {
            log('❌ Не удалось получить видео' + (data.error ? ` (${data.error})` : ''), 'error');
            container.classList.remove('loading');
            return;
        }
        const posterImg = container.querySelector('.msg-video-poster img');
        const posterSrc = posterImg ? posterImg.src : '';
        const v = document.createElement('video');
        v.className = 'inline-video-el';
        v.loop = true;
        v.muted = false;
        v.playsInline = true;
        v.autoplay = true;
        if (posterSrc) v.poster = posterSrc;
        v.src = '/video?url=' + encodeURIComponent(best);
        container.querySelector('.msg-video-poster').replaceWith(v);
        container.classList.remove('loading');

        // Спиннер буферизации поверх видео — виден, пока плеер
        // реально ждёт данные (waiting/stalled), а не всё время.
        const spinner = document.createElement('div');
        spinner.className = 'video-loading-spinner';
        spinner.style.display = 'none';
        container.appendChild(spinner);
        v.addEventListener('waiting', () => {
            spinner.style.display = 'block';
        });
        v.addEventListener('stalled', () => {
            spinner.style.display = 'block';
        });
        v.addEventListener('playing', () => {
            spinner.style.display = 'none';
        });
        v.addEventListener('canplay', () => {
            spinner.style.display = 'none';
        });

        // Крупная центральная кнопка play/pause — видна только на
        // паузе (как в Telegram). pointer-events:none — это чисто
        // decor, тап всё равно ловит контейнер целиком через
        // onclick="inlineVideoTap(uid)", так надёжнее, чем попадать
        // по маленькой кнопке.
        const centerBtn = document.createElement('div');
        centerBtn.className = 'video-center-btn hidden';
        centerBtn.textContent = '▶';
        container.appendChild(centerBtn);

        // Панель управления: единая плашка времени "0:07 / 0:32" +
        // тонкая шкала перемотки у нижнего края — как в Telegram.
        // Сам тап по видео (весь контейнер) переключает паузу и
        // ненадолго подсвечивает панель.
        const bottom = document.createElement('div');
        bottom.className = 'video-controls-bar';
        bottom.onclick = (e) => e.stopPropagation();
        bottom.innerHTML = `
            <span class="video-time video-time-label">0:00 / 0:00</span>
            <div class="video-seek">
                <div class="video-seek-track">
                    <div class="video-seek-fill"></div>
                    <div class="video-seek-thumb"></div>
                </div>
            </div>
        `;
        container.appendChild(bottom);

        const timeLabel = bottom.querySelector('.video-time-label');
        const seek = bottom.querySelector('.video-seek');
        const seekFill = bottom.querySelector('.video-seek-fill');
        const seekThumb = bottom.querySelector('.video-seek-thumb');

        v.addEventListener('play', () => {
            centerBtn.classList.add('hidden');
            _scheduleHideVideoControls(uid);
        });
        v.addEventListener('pause', () => {
            centerBtn.classList.remove('hidden');
            centerBtn.textContent = '▶';
            _showVideoControls(uid);
        });

        v.addEventListener('loadedmetadata', () => {
            timeLabel.textContent = formatTime(v.currentTime) + ' / ' + formatTime(v.duration);
        });
        v.addEventListener('timeupdate', () => {
            if (seek.classList.contains('dragging')) return;
            const pct = v.duration ? (v.currentTime / v.duration) * 100 : 0;
            seekFill.style.width = pct + '%';
            seekThumb.style.left = pct + '%';
            timeLabel.textContent = formatTime(v.currentTime) + ' / ' + formatTime(v.duration);
        });

        // Перемотка — свой ползунок вместо <input type=range>, чтобы
        // выглядел как остальной интерфейс. Работает и мышью, и
        // тачем через Pointer Events.
        function seekToClientX(clientX) {
            const rect = seek.getBoundingClientRect();
            const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            if (v.duration) v.currentTime = pct * v.duration;
            seekFill.style.width = pct * 100 + '%';
            seekThumb.style.left = pct * 100 + '%';
            timeLabel.textContent = formatTime(pct * (v.duration || 0)) + ' / ' + formatTime(v.duration);
        }
        seek.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
            seek.classList.add('dragging');
            seek.setPointerCapture(e.pointerId);
            seekToClientX(e.clientX);
            _showVideoControls(uid, true);
        });
        seek.addEventListener('pointermove', (e) => {
            if (!seek.classList.contains('dragging')) return;
            seekToClientX(e.clientX);
        });
        seek.addEventListener('pointerup', (e) => {
            seek.classList.remove('dragging');
            _scheduleHideVideoControls(uid);
        });
        // Синтетический click после pointerup тоже всплывает до
        // контейнера и переключил бы play/pause — гасим отдельно,
        // stopPropagation в pointerdown этого не покрывает.
        seek.addEventListener('click', (e) => e.stopPropagation());

        v.play().catch(() => {});
    } catch (e) {
        log('❌ Ошибка видео: ' + e.message, 'error');
        container.classList.remove('loading');
    }
}

// Показать панель управления видео и (опционально) отменить
// автоскрытие, пока идёт перетаскивание ползунка.
function _showVideoControls(uid, keepVisible) {
    const container = document.getElementById(uid);
    const bar = container?.querySelector('.video-controls-bar');
    if (!bar) return;
    bar.classList.remove('hidden');
    clearTimeout(bar._hideTimer);
    if (!keepVisible) _scheduleHideVideoControls(uid);
}

// Прячет панель управления через 2.5с, но только пока видео реально
// играет — на паузе панель всегда остаётся видимой (как в Telegram).
function _scheduleHideVideoControls(uid) {
    const container = document.getElementById(uid);
    const bar = container?.querySelector('.video-controls-bar');
    const v = container?.querySelector('video');
    if (!bar || !v) return;
    clearTimeout(bar._hideTimer);
    bar._hideTimer = setTimeout(() => {
        if (!v.paused) bar.classList.add('hidden');
    }, 2500);
}

function toggleInlineMute(uid) {
    const container = document.getElementById(uid);
    const video = container?.querySelector('video');
    const btn = container?.querySelector('.inline-mute-btn');
    if (!video) return;
    video.muted = !video.muted;
    if (btn) btn.innerHTML = icon(video.muted ? 'volumeOff' : 'volume', 18);
}

function expandInlineVideo(uid) {
    const container = document.getElementById(uid);
    const video = container?.querySelector('video');
    video.muted = true;
    video.pause();
    if (!container) return;
    openVideoPlayer(
        container.dataset.msgId,
        container.dataset.chatId,
        container.dataset.token,
        Number(container.dataset.videoId)
    );
}

async function openVideoPlayer(messageId, chatId, token, videoId) {
    currentViewerMessageId = messageId;
    if (!token || !videoId) {
        log('❌ Нет данных для видео', 'error');
        return;
    }
    log('⏳ Получаю ссылку на видео...', 'info');
    try {
        const res = await fetch('/api/video-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId, chatId, token, videoId }),
        });
        const data = await res.json();
        const sources = data.sources || {};
        const best = sources['1080p'] || sources['720p'] || sources['480p'] || Object.values(sources)[0];
        if (!best) {
            log('❌ Не удалось получить видео' + (data.error ? ` (${data.error})` : ''), 'error');
            return;
        }
        video.pause();
        video.removeAttribute('src');
        video.load();
        const videoUrl = '/video?url=' + encodeURIComponent(best);
        currentVideoUrl = videoUrl;
        video.src = videoUrl;
        video.load();
        modal.classList.add('active');
        document.body.style.overflow = 'hidden';
        video.play().catch(() => {
            log('ℹ️ Нажмите Play для воспроизведения', 'info');
        });
        showControls();
        log('✅ Видео загружено', 'success');
    } catch (e) {
        log('❌ Ошибка: ' + e.message, 'error');
    }
}

function closeVideoModal(e) {
    if (e) e.stopPropagation();
    video.pause();
    video.removeAttribute('src');
    video.load();
    modal.classList.remove('active');
    document.body.style.overflow = '';
    currentVideoUrl = null;
}

function openPhotoViewer(url, messageId) {
    currentPhotoUrl = url;
    currentViewerMessageId = messageId;
    document.getElementById('photoViewerImg').src = url;
    document.getElementById('photoViewer').classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closePhotoViewer() {
    document.getElementById('photoViewer').classList.remove('active');
    document.body.style.overflow = '';
    currentPhotoUrl = null;
}

function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            // reader.result выглядит как "data:<mime>;base64,<data>" —
            // мосту на Android нужна только часть после запятой.
            const commaIdx = reader.result.indexOf(',');
            resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
        };
        reader.onerror = () => reject(reader.error || new Error('FileReader error'));
        reader.readAsDataURL(blob);
    });
}

async function downloadBlobUrl(url, filename) {
    try {
        const res = await fetch(url);
        const blob = await res.blob();
        const mimeType = blob.type || 'application/octet-stream';

        // Внутри Android-приложения (system WebView) обычный
        // `<a download>` с blob:-ссылкой ничего не сохраняет — там
        // нет ни DownloadListener (он не срабатывает для blob:), ни
        // доступа к MediaStore напрямую из страницы. Поэтому раньше
        // здесь просто показывалось "успешно скачан", хотя файла
        // нигде не было. Если есть нативный мост — сохраняем через
        // него (запись в MediaStore/галерею), иначе (обычный браузер,
        // desktop_launcher.py) — старый способ через <a download>.
        if (window.AndroidDownload && window.AndroidDownload.isAvailable()) {
            const base64 = await blobToBase64(blob);
            const result = window.AndroidDownload.saveFile(base64, filename, mimeType);
            if (result === 'true') {
                log(`✅ «${filename}» сохранён в галерею`, 'success');
            } else {
                log('❌ Ошибка сохранения: ' + (result || 'неизвестная ошибка'), 'error');
            }
            return;
        }

        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        log(`✅ «${filename}» скачан`, 'success');
    } catch (e) {
        log('❌ Ошибка скачивания: ' + e.message, 'error');
    }
}

function downloadCurrentVideo() {
    if (!currentVideoUrl) return;
    downloadBlobUrl(currentVideoUrl, `video_${currentViewerMessageId || Date.now()}.mp4`);
}

function downloadCurrentPhoto() {
    if (!currentPhotoUrl) return;
    // GIF нужно сохранять с расширением .gif (и правильным mime),
    // иначе в галерее файл ляжет как "photo.jpg" и не будет
    // анимироваться при просмотре.
    const isGif = /\.gif(\?|$)/i.test(currentPhotoUrl) || currentPhotoUrl.startsWith('data:image/gif');
    const ext = isGif ? 'gif' : 'jpg';
    downloadBlobUrl(currentPhotoUrl, `photo_${currentViewerMessageId || Date.now()}.${ext}`);
}

function jumpToMessageFromViewer() {
    const messageId = currentViewerMessageId;
    closeVideoModal();
    closePhotoViewer();
    if (messageId == null) return;
    setTimeout(() => {
        const bubble = document.querySelector(`.msg-bubble[data-msg-id="${messageId}"]`);
        if (!bubble) return;
        bubble.scrollIntoView({ behavior: 'smooth', block: 'center' });
        bubble.style.outline = '2px solid #4fc3f7';
        setTimeout(() => {
            bubble.style.outline = '';
        }, 1200);
    }, 100);
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('active')) {
        closeVideoModal();
    }
    if (e.key === 'Escape' && document.getElementById('photoViewer').classList.contains('active')) {
        closePhotoViewer();
    }
});

// Кастомный плеер голосового сообщения (вместо нативного <audio
// controls>, у которого в разных браузерах разный вид). Простая
// кнопка play/pause + прогресс-бар с перемоткой по клику + таймер.
// Только приём/показ — записи и отправки голосовых в этом клиенте
// нет, только воспроизведение того, что прислали. Используем
// attach.baseUrl/attach.url через тот же бинарный прокси, что и
// для видео (/video?url=...) — он поддерживает Range, нужный для
// перемотки.
// --- Персистентный кеш медиа (стикеры/превью фото и видео) ---
// Cache Storage переживает перезагрузку страницы (в отличие от
// lottieJsonCache в памяти) — повторные открытия чата не должны
// заново качать одни и те же стикеры/картинки.
const MEDIA_CACHE_NAME = 'maxclient-media-v1';
async function getMediaCache() {
    try {
        if (!window.caches) return null;
        return await caches.open(MEDIA_CACHE_NAME);
    } catch (e) {
        console.warn('[media-cache] недоступен:', e);
        return null;
    }
}

// Отдаёт объект-URL по адресу: сперва пробует персистентный кеш,
// и только при промахе — реальный сетевой запрос (с записью
// результата в кеш на будущее). Используется и для фото, и для
// превью видео — вызывается ТОЛЬКО по клику пользователя (не
// автоматически), чтобы не тянуть трафик без явного запроса.
async function cachedObjectUrl(url) {
    const cache = await getMediaCache();
    if (cache) {
        const hit = await cache.match(url);
        if (hit) return URL.createObjectURL(await hit.blob());
    }
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    if (cache) {
        try {
            await cache.put(url, resp.clone());
        } catch (e) {
            /* переполнен/недоступен — не критично */
        }
    }
    return URL.createObjectURL(await resp.blob());
}

// Загрузка фото по клику на плейсхолдер (вместо автозагрузки через
// loading="lazy"). После загрузки заменяет плейсхолдер на
// настоящий <img> и вешает открытие полноэкранного просмотрщика.
// Проверяет плейсхолдеры фото в переданном контейнере и сразу
// "догружает" те, что уже есть в персистентном кеше — cache.match()
// ничего не качает по сети, только читает локально сохранённое.
async function autoLoadCachedPhotos(container) {
    const cache = await getMediaCache();
    if (!cache) return;
    const placeholders = container.querySelectorAll('.lazy-media-placeholder[data-src]');
    for (const el of placeholders) {
        try {
            const hit = await cache.match(el.dataset.src);
            if (hit && el.isConnected) loadLazyPhoto(el);
        } catch (e) {
            /* не критично — просто останется плейсхолдером */
        }
    }
}

// Локальный кэш обновлённых ссылок на фото (chatId:msgId -> сырой
// url ещё ДО оборачивания в /img?url=), переживает перезагрузку
// страницы. Как только один раз перезапросили протухшую ссылку у
// сервера — больше не дёргаем историю для этого же сообщения снова,
// подставляем сохранённую сразу. Ограничение по размеру простое:
// при превышении лимита выкидываем самые старые записи (порядок
// вставки в JS-объекте с строковыми ключами сохраняется).
const REFRESHED_URL_CACHE_KEY = 'maxclient_refreshed_photo_urls';
const REFRESHED_URL_CACHE_LIMIT = 500;
function getRefreshedUrl(chatId, msgId) {
    try {
        const map = JSON.parse(localStorage.getItem(REFRESHED_URL_CACHE_KEY) || '{}');
        return map[chatId + ':' + msgId] || null;
    } catch (e) {
        return null;
    }
}
function storeRefreshedUrl(chatId, msgId, url) {
    try {
        const map = JSON.parse(localStorage.getItem(REFRESHED_URL_CACHE_KEY) || '{}');
        map[chatId + ':' + msgId] = url;
        const keys = Object.keys(map);
        if (keys.length > REFRESHED_URL_CACHE_LIMIT) {
            keys.slice(0, keys.length - REFRESHED_URL_CACHE_LIMIT).forEach((k) => delete map[k]);
        }
        localStorage.setItem(REFRESHED_URL_CACHE_KEY, JSON.stringify(map));
    } catch (e) {
        /* localStorage переполнен/недоступен — не критично */
    }
}

// Подписанные ссылки на фото (i.oneme.ru/...&expires=...) живут
// ограниченное время — в старой переписке сервер честно отвечает
// "URL expired" (410). Один раз пробуем перезапросить это же
// сообщение историей (opcode 49, тот же формат, что и подгрузка
// истории при скролле) и взять из ответа свежий baseUrl/url.
async function refetchAttachUrl(el) {
    const msgId = el.dataset.msgId;
    const bubble = el.closest('.msg-bubble');
    const msgTime = bubble ? Number(bubble.dataset.msgTime) : 0;
    if (!msgId || !msgTime || currentChatId == null) return null;
    const idNum = /^\d{1,15}$/.test(String(msgId)) ? Number(msgId) : msgId;
    const res = await apiCall(49, {
        chatId: currentChatId,
        from: msgTime + 1,
        forward: 0,
        backward: 1,
        getMessages: true,
    });
    const list = res.ok && res.payload && Array.isArray(res.payload.messages) ? res.payload.messages : [];
    const fresh = list.find((x) => x && String(x.id) === String(idNum));
    const attach =
        fresh && Array.isArray(fresh.attaches) ? fresh.attaches.find((a) => a._type === 'PHOTO') : null;
    const url = attach && (attach.baseUrl || attach.url);
    if (url) storeRefreshedUrl(currentChatId, msgId, url);
    return url || null;
}

async function loadLazyPhoto(el) {
    if (el.classList.contains('loading')) return;
    let src = el.dataset.src;
    const msgId = el.dataset.msgId || '';
    // Раньше уже обновляли эту же ссылку — берём сохранённую сразу,
    // без похода к серверу за историей.
    if (msgId && currentChatId != null) {
        const cachedFresh = getRefreshedUrl(currentChatId, msgId);
        if (cachedFresh) {
            const wrapped = '/img?url=' + encodeURIComponent(cachedFresh);
            // urlRefreshed НЕ трогаем: если и сохранённая ссылка
            // успела протухнуть, ниже всё равно должна остаться
            // одна попытка перезапросить историю заново.
            if (wrapped !== src) {
                src = wrapped;
                el.dataset.src = src;
            }
        }
    }
    const label = el.querySelector('.lazy-media-label');
    el.classList.add('loading');
    if (label) label.textContent = 'Загрузка…';
    try {
        let objUrl;
        try {
            objUrl = await cachedObjectUrl(src);
        } catch (firstErr) {
            if (el.dataset.urlRefreshed) throw firstErr; // уже пробовали — не зацикливаемся
            el.dataset.urlRefreshed = '1';
            if (label) label.textContent = 'Ссылка устарела, обновляю…';
            const freshRaw = await refetchAttachUrl(el);
            if (!freshRaw) throw firstErr;
            src = '/img?url=' + encodeURIComponent(freshRaw);
            el.dataset.src = src;
            objUrl = await cachedObjectUrl(src);
        }
        const img = document.createElement('img');
        img.className = 'msg-img';
        img.alt = 'Фото';
        img.draggable = false;
        img.oncontextmenu = () => false;
        img.src = objUrl;
        img.onclick = () => openPhotoViewer(src, msgId);
        el.replaceWith(img);
    } catch (e) {
        console.warn('[lazy-photo] ошибка загрузки:', e);
        el.classList.remove('loading');
        if (label) label.textContent = 'Ошибка — нажмите ещё раз';
    }
}

let audioPlayerSeq = 0;

// Плавно показать/скрыть блок расшифровки (голосовое или
// видео-кружок) — вместо мгновенного display:none/block раскрываем
// через CSS-класс .expanded (max-height/opacity), как AnimatedSize
// в Komet у голосовых сообщений.
function showTranscriptBox(box) {
    box.classList.add('transcript-box');
    // Двойной rAF, чтобы браузер успел применить max-height:0 перед
    // включением .expanded — иначе переход не анимируется, если
    // элемент только что получил display:block.
    requestAnimationFrame(() =>
        requestAnimationFrame(() => {
            box.classList.add('expanded');
        })
    );
}

function hideTranscriptBox(box) {
    box.classList.remove('expanded');
}

function resolveMediaSrc(attach) {
    if (attach.__localBlobUrl) return attach.__localBlobUrl;
    const raw = attach.baseUrl || attach.fileUrl || attach.url;
    return raw ? '/video?url=' + encodeURIComponent(raw) : null;
}
