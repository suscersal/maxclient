// До подтверждения фото остаётся в браузере. Не перекодируем оригинал без правок.
async function editAttachmentPhoto(file, next) {
    const { blurButton, blurAreas } = await import('./tg/mx-ui-effects.js');
    const effects = { regions: [] };
    const dialog = document.getElementById('photoEditor');
    const form = dialog.querySelector('form');
    const { crop, rotate, mirror, brightness, contrast } = form.elements;
    const canvas = dialog.querySelector('canvas');
    const image = new Image();
    const url = URL.createObjectURL(file);
    let blurred;
    const mask = blurButton(image, effects, () => {
        blurred = null;
        if (effects.regions.length) {
            blurred = document.createElement('canvas');
            blurred.width = image.naturalWidth;
            blurred.height = image.naturalHeight;
            const ctx = blurred.getContext('2d');
            ctx.drawImage(image, 0, 0);
            blurAreas(ctx, effects.regions);
        }
        draw(true);
    });
    let turns = 0;
    let flipped = false;

    function draw(preview) {
        const w = turns % 2 ? image.naturalHeight : image.naturalWidth;
        const h = turns % 2 ? image.naturalWidth : image.naturalHeight;
        const [x, y = 1] = crop.value.split(':').map(Number);
        const ratio = x ? x / y : w / h;
        const width = Math.min(w, h * ratio);
        const height = Math.min(h, w / ratio);
        const scale = preview ? Math.min(1, 960 / Math.max(width, height)) : 1;
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext('2d');
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.scale(flipped ? -scale : scale, scale);
        ctx.rotate((-turns * Math.PI) / 2);
        ctx.filter = `brightness(${brightness.value}%) contrast(${contrast.value}%)`;
        ctx.drawImage(blurred || image, -image.naturalWidth / 2, -image.naturalHeight / 2);
    }

    try {
        image.src = url;
        await image.decode();
        form.reset();
        form.querySelector('footer').before(mask);
        form.querySelector('[value=send]').textContent = next ? 'Далее' : 'Отправить';
        mirror.setAttribute('aria-pressed', 'false');
        brightness.parentElement.hidden = contrast.parentElement.hidden = !(
            'filter' in canvas.getContext('2d')
        );
        rotate.onclick = () => {
            turns = (turns + (flipped ? 3 : 1)) % 4;
            draw(true);
        };
        mirror.onclick = () => {
            flipped = !flipped;
            mirror.setAttribute('aria-pressed', String(flipped));
            draw(true);
        };
        form.oninput = () => draw(true);
        form.onreset = () => {
            effects.regions = [];
            blurred = null;
            mask.textContent = 'Размыть область';
            turns = 0;
            flipped = false;
            mirror.setAttribute('aria-pressed', 'false');
            queueMicrotask(() => draw(true));
        };
        draw(true);
        dialog.returnValue = '';
        dialog.showModal();
        await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
        if (dialog.returnValue !== 'send') return null;
        if (
            !blurred &&
            !turns &&
            !flipped &&
            crop.value === '0' &&
            brightness.value === '100' &&
            contrast.value === '100'
        ) {
            return file;
        }
        draw(false);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, file.type, 0.94));
        if (!blob) throw new Error('Не удалось сохранить фото. Попробуйте снимок меньшего размера.');
        return new File([blob], blob.type === file.type ? file.name : file.name + '.png', {
            type: blob.type,
        });
    } finally {
        form.oninput = form.onreset = rotate.onclick = mirror.onclick = null;
        mask.remove();
        canvas.width = canvas.height = 0;
        URL.revokeObjectURL(url);
    }
}
