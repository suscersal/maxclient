// WebView не сохраняет blob: через DownloadManager. Передаём данные частями в MediaStore.
export async function saveAndroidBlob(blob, name, hintMime) {
  const d = window.AndroidDownload;
  if (!d) throw new Error('Нет нативного моста');
  var CH = 3 * 256 * 1024; /* кратно 3: base64 кусков склеивается без «хвостов» */
  function toB64(blob) {
    return blob.arrayBuffer().then(function (buf) {
      var u = new Uint8Array(buf),
        s = '';
      for (var i = 0; i < u.length; i += 0x8000)
        s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
      return btoa(s);
    });
  }
  function err(r) {
    return new Error(String(r).replace(/^error:\s*/, ''));
  }

  var mime = blob.type || hintMime || 'application/octet-stream';
  if (typeof d.beginDownload === 'function') {
    var tok = d.beginDownload(name || '', mime);
    if (String(tok).indexOf('error:') === 0) throw err(tok);
    try {
      for (var o = 0; o < blob.size; o += CH) {
        var r = d.appendChunk(tok, await toB64(blob.slice(o, o + CH)));
        if (r !== 'true') throw err(r);
      }
      var f = d.finishDownload(tok);
      if (f !== 'true') throw err(f);
    } catch (e) {
      try {
        d.abortDownload(tok);
      } catch (x) {}
      throw e;
    }
    return;
  }
  if (/^(image|video)\//.test(mime) && typeof d.saveFile === 'function') {
    var res = d.saveFile(await toB64(blob), name || 'file_' + Date.now(), mime);
    if (res !== 'true') throw err(res);
    return;
  }
  throw new Error('эта версия приложения не умеет сохранять такие файлы — обновите APK');
}
