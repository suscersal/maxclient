// Используем тот же конвертер MP4/MOV, что и Web K. Исходник остаётся на устройстве.
async function editAttachmentVideo(file, next) {
    const { qualitySelector, exportVideo } = await import('./tg/mx-ui-video.js');
    const { blurButton, subtitleButton } = await import('./tg/mx-ui-effects.js');
    const effects = { regions: [] };
    const dialog = document.getElementById('videoEditor');
    const form = dialog.querySelector('form');
    const tools = form.querySelector('fieldset');
    const { start, end, mute, rotate, play, cancel } = form.elements;
    const startTime = form.querySelector('output[for=clipStart]');
    const endTime = form.querySelector('output[for=clipEnd]');
    const video = dialog.querySelector('video');
    const status = form.querySelector('[role=status]');
    const submit = form.querySelector('[type=submit]');
    const reset = form.querySelector('[type=reset]');
    const events = new AbortController();
    const { signal } = events;
    const url = URL.createObjectURL(file);
    let angle = 0;
    let result = file;
    const quality = qualitySelector();
    const mask = blurButton(video, effects);
    const actions = document.createElement('div');
    actions.className = 'mx-video-actions';
    const captions = subtitleButton(file, effects);
    actions.append(mask, captions);
    tools.append(quality.label, actions);

    function time(seconds) {
        const tenths = Math.round(seconds * 10);
        return formatTime(tenths / 10) + ',' + (tenths % 10);
    }

    function update() {
        startTime.value = time(start.valueAsNumber);
        endTime.value = time(end.valueAsNumber);
        video.muted = mute.checked;
        video.style.transform = `rotate(${angle}deg)`;
        video.classList.toggle('sideways', angle % 180 !== 0);
        const duration = Math.min(end.valueAsNumber, video.duration) - start.valueAsNumber;
        const estimate = quality.estimate([{ file, duration: video.duration }], duration, mute.checked);
        status.textContent = time(duration) + ' · ' + estimate;
    }

    function originalOnly() {
        tools.disabled = reset.disabled = true;
        submit.disabled = false;
        tools.hidden = true;
        video.parentElement.hidden = true;
        status.textContent = 'Редактирование недоступно. Можно отправить исходный файл.';
    }

    function init() {
        if (!Number.isFinite(video.duration) || !video.videoWidth || video.duration < 0.1)
            return originalOnly();
        tools.disabled = reset.disabled = submit.disabled = false;
        video.pause();
        video.currentTime = 0;
        angle = 0;
        effects.regions = [];
        mask.textContent = 'Размыть область';
        effects.cues = [];
        captions.textContent = 'Автосубтитры';
        start.max = end.max = Math.ceil(video.duration * 10) / 10;
        start.value = 0;
        end.value = end.max;
        mute.checked = false;
        quality.select.selectedIndex = 0;
        update();
    }

    form.reset();
    dialog.returnValue = '';
    tools.hidden = video.parentElement.hidden = false;
    startTime.value = endTime.value = '';
    video.style.transform = '';
    video.classList.remove('sideways');
    tools.disabled = reset.disabled = submit.disabled = true;
    status.textContent = 'Загрузка видео…';
    play.textContent = '▶ Смотреть';
    video.addEventListener('loadedmetadata', init, { signal, once: true });
    video.addEventListener(
        'error',
        () => {
            if (!startTime.value) originalOnly();
            else status.textContent = 'Не удалось воспроизвести видео.';
        },
        { signal }
    );
    video.addEventListener(
        'pause',
        () => {
            play.textContent = '▶ Смотреть';
        },
        { signal }
    );
    video.addEventListener(
        'timeupdate',
        () => {
            if (!video.paused && video.currentTime >= end.valueAsNumber) video.pause();
        },
        { signal }
    );
    play.addEventListener(
        'click',
        () => {
            if (!video.paused) return video.pause();
            if (video.currentTime < start.valueAsNumber || video.currentTime >= end.valueAsNumber - 0.05) {
                video.currentTime = start.valueAsNumber;
            }
            video.play().catch((error) => {
                if (!signal.aborted && error.name !== 'AbortError')
                    status.textContent = 'Не удалось воспроизвести видео.';
            });
        },
        { signal }
    );
    video.addEventListener(
        'play',
        () => {
            play.textContent = 'Ⅱ Пауза';
        },
        { signal }
    );
    rotate.addEventListener(
        'click',
        () => {
            angle = (angle + 270) % 360;
            update();
        },
        { signal }
    );
    form.addEventListener(
        'input',
        ({ target }) => {
            if (target === start || target === end) {
                video.pause();
                if (start.valueAsNumber >= end.valueAsNumber) {
                    if (target === start) start.value = end.valueAsNumber - 0.1;
                    else end.value = start.valueAsNumber + 0.1;
                }
                video.currentTime = target === start ? start.valueAsNumber : end.valueAsNumber - 0.05;
            }
            update();
        },
        { signal }
    );
    form.addEventListener(
        'reset',
        (event) => {
            event.preventDefault();
            init();
        },
        { signal }
    );
    cancel.addEventListener('click', () => dialog.close('cancel'), { signal });
    submit.textContent = next ? 'Далее' : 'Отправить';
    form.addEventListener(
        'submit',
        async (event) => {
            if (submit.disabled) return event.preventDefault();
            if (
                tools.hidden ||
                (!effects.cues.length &&
                    !effects.regions.length &&
                    !quality.select.value &&
                    !angle &&
                    !mute.checked &&
                    start.value === '0' &&
                    end.value === end.max)
            )
                return;
            event.preventDefault();
            video.pause();
            tools.disabled = reset.disabled = submit.disabled = true;
            status.textContent = 'Подготовка видео…';
            try {
                const trim =
                    start.value === '0' && end.value === end.max
                        ? undefined
                        : { start: start.valueAsNumber, end: Math.min(video.duration, end.valueAsNumber) };
                const media = {
                    file,
                    effects,
                    duration: video.duration,
                    width: video.videoWidth,
                    height: video.videoHeight,
                };
                const exported = await exportVideo(
                    media,
                    quality.select.value,
                    trim,
                    angle,
                    mute.checked,
                    signal,
                    (fraction) => {
                        if (!signal.aborted)
                            status.textContent = 'Обработка видео — ' + Math.round(fraction * 100) + '%';
                    }
                );
                result = exported.file;
                if (!signal.aborted) dialog.close('send');
            } catch (error) {
                if (signal.aborted) return;
                console.error('Редактор видео', error);
                status.textContent = 'Не удалось сохранить видео. Повторите попытку или сбросьте изменения.';
                tools.disabled = reset.disabled = submit.disabled = false;
            }
        },
        { signal }
    );
    try {
        if (file.size > 100 * 1024 * 1024) originalOnly();
        else video.src = url;
        dialog.showModal();
        await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
        return dialog.returnValue === 'send' ? result : null;
    } finally {
        events.abort();
        quality.label.remove();
        actions.remove();
        video.pause();
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
    }
}
