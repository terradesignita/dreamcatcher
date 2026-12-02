// ==UserScript==
// @name         Dreamcatcher — PDF & video grabber
// @namespace    dreamcatcher
// @version      2.0.4
// @description  Находит и скачивает PDF, видео, аудио и субтитры, когда на сайте нет кнопки «Скачать». HLS — прямо в браузере, PDF — даже из отрисованных страниц. Alt+Shift+D.
// @homepageURL  https://github.com/terradesignita/dreamcatcher
// @updateURL    https://raw.githubusercontent.com/terradesignita/dreamcatcher/main/dreamcatcher.user.js
// @downloadURL  https://raw.githubusercontent.com/terradesignita/dreamcatcher/main/dreamcatcher.user.js
// @match        *://*/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(() => {
  'use strict';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const TAG = '__dreamcatcher__';
  const isTop = window.top === window;
  const decode = v => { try { return decodeURIComponent(v); } catch { return v; } };

  // ================= Классификация =================
  const VIDEO_EXT = /^(mp4|webm|mkv|mov|m4v|avi|ogv|ogg|mpeg|mpg|flv|wmv|3gp|3g2|m2ts|mts)$/;
  const AUDIO_EXT = /^(mp3|m4a|aac|opus|oga|wav|flac|weba)$/;
  const SUBS_EXT = /^(vtt|srt|ass|ssa|ttml|dfxp)$/;
  const VIDEO_MIME = {'video/webm':'webm', 'video/quicktime':'mov', 'video/x-matroska':'mkv', 'video/ogg':'ogv', 'video/x-msvideo':'avi', 'video/mpeg':'mpeg'};
  const AUDIO_MIME = {'audio/mpeg':'mp3', 'audio/mp4':'m4a', 'audio/aac':'aac', 'audio/ogg':'ogg', 'audio/opus':'opus', 'audio/wav':'wav', 'audio/webm':'weba', 'audio/flac':'flac'};
  const SUBS_MIME = {'text/vtt':'vtt', 'application/x-subrip':'srt', 'application/ttml+xml':'ttml'};

  // → {kind: 'hls'|'dash'|'file'|'audio'|'subs', ext} или null
  function classify(raw, mime = '') {
    let url; try { url = new URL(raw); } catch { return null; }
    if (!['http:', 'https:', 'blob:'].includes(url.protocol)) return null;
    const blob = url.protocol === 'blob:';
    const path = decode(url.pathname);
    mime = String(mime).toLowerCase().split(';')[0].trim();
    if (!blob && (/\.m3u8$/i.test(path) || /(x-mpegurl|vnd\.apple\.mpegurl)/.test(mime))) return {kind:'hls', ext:'m3u8'};
    if (!blob && (/\.mpd$/i.test(path) || /dash\+xml/.test(mime))) return {kind:'dash', ext:'mpd'};
    if (/\.(m4s|ts|cmfv|cmfa)$/i.test(path) || /(^|[/_.-])init[^/]*\.(mp4|m4[av])$/i.test(path) || /(mp2t|iso\.segment)/.test(mime)) return null; // куски потока
    const ext = (path.match(/\.(\w+)$/) || [])[1]?.toLowerCase();
    if (ext && VIDEO_EXT.test(ext)) return {kind:'file', ext};
    if (ext && AUDIO_EXT.test(ext)) return {kind:'audio', ext};
    if (ext && SUBS_EXT.test(ext)) return {kind:'subs', ext};
    if (mime.startsWith('video/')) return {kind:'file', ext:VIDEO_MIME[mime] || 'mp4'};
    if (mime.startsWith('audio/')) return {kind:'audio', ext:AUDIO_MIME[mime] || 'mp3'};
    if (SUBS_MIME[mime]) return {kind:'subs', ext:SUBS_MIME[mime]};
    return null;
  }

  // Адреса PDF внутри raw (включая viewer?file=…pdf и /download?filename=x.pdf).
  function pdfUrls(raw, base, mimePdf = false, depth = 0, out = []) {
    if (!raw || raw.length > 16384 || depth > 2) return out;
    let url; try { url = new URL(raw, base); } catch { return out; }
    if (!['http:', 'https:', 'blob:'].includes(url.protocol)) return out;
    url.hash = '';
    if (/\.pdf(?:$|[?#])/i.test(decode(url.pathname)) || mimePdf) out.push(url.href);
    for (const [key, value] of url.searchParams) {
      if (/^(file|url|src|pdf|document)$/i.test(key) && /\.pdf(?:$|[?#])/i.test(decode(value))) pdfUrls(value, base, false, depth + 1, out);
      if (/^(filename|download)$/i.test(key) && /\.pdf$/i.test(value) && url.protocol !== 'blob:') out.push(url.href);
    }
    return out;
  }

  function safeName(value, ext) {
    let name = String(value || 'Файл').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
      .replace(/[. ]+$/g, '').replace(/\.\w{2,4}$/i, '').slice(0, 130).trim() || 'Файл';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
    return name + '.' + ext;
  }

  // ================= Перехват сети и переходы внутри сайта =================
  // ponytail: видит fetch/XHR страницы; запросы <video src> без расширения покрывают currentSrc и performance.
  const net = new Map();
  let navMark = 0, lastHref = location.href.split('#')[0];
  const note = (url, mime) => {
    if (!url || !mime || (!classify(url, mime) && !/application\/pdf/i.test(mime))) return;
    net.set(url, {url, mime, label:'', source:'Сеть', time:performance.now()});
    if (net.size > 300) net.delete(net.keys().next().value);
  };
  try { W.performance.setResourceTimingBufferSize(5000); } catch {}
  try {
    const origFetch = W.fetch;
    if (origFetch) W.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      p.then(r => { try { note(r.url, r.headers.get('content-type')); } catch {} }, () => {});
      return p;
    };
    const origOpen = W.XMLHttpRequest.prototype.open;
    W.XMLHttpRequest.prototype.open = function (...args) {
      this.addEventListener('load', () => { try { note(this.responseURL, this.getResponseHeader('content-type')); } catch {} });
      return origOpen.apply(this, args);
    };
  } catch {}
  // Сайт сменил материал без перезагрузки — всё загруженное раньше больше не показываем.
  setInterval(() => {
    const href = location.href.split('#')[0];
    if (href !== lastHref) { lastHref = href; navMark = performance.now(); net.clear(); }
  }, 500);

  // ================= Сканирование одного фрейма =================
  function scanSelf() {
    const list = [];
    let drm = false, blobs = false;
    const roots = [document];
    for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      const tag = el.tagName;
      const type = tag === 'TRACK' ? 'text/vtt' : el.getAttribute('type') || '';
      const label = (el.getAttribute('title') || el.getAttribute('aria-label') || el.getAttribute('label') ||
        (tag === 'A' ? el.textContent : '') || '').trim().slice(0, 200);
      for (const attr of ['href', 'src', 'data', 'data-src', 'data-url', 'data-pdf', 'data-file', 'data-video']) {
        const raw = el.getAttribute(attr);
        if (raw) list.push({url:raw, mime:type, label, source:/application\/pdf/i.test(type) ? 'Встроенный PDF' : 'На странице', time:0});
      }
      if (tag === 'VIDEO' || tag === 'AUDIO') {
        if (el.mediaKeys) drm = true;
        const src = el.currentSrc || '';
        if (src.startsWith('blob:')) blobs = true;
        else if (src) list.push({url:src, mime:tag === 'AUDIO' ? 'audio/' : type, label, source:'Плеер', time:1});
      }
    }
    for (const e of performance.getEntriesByType('resource')) {
      if (e.startTime >= navMark) list.push({url:e.name, mime:'', label:'', source:'Загружено страницей', time:e.startTime});
    }
    list.push(...net.values());
    list.push({url:location.href, mime:document.contentType || '', label:'', source:'Адрес страницы', time:0});
    const title = [...document.querySelectorAll('h1,h2,h3')].map(e => e.textContent.trim()).filter(Boolean).at(-1) || document.title;
    return {title, page:location.href, list, drm, blobs};
  }

  // ================= Скачивание =================
  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    (document.body || document.documentElement).append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  // Выполняется во фрейме-владельце: blob: живёт только там.
  function download(url, name, report) {
    const viaAnchor = () => {
      const a = document.createElement('a');
      a.href = url; a.download = name; a.target = '_blank'; a.rel = 'noopener';
      (document.body || document.documentElement).append(a); a.click(); a.remove();
    };
    if (!/^https?:/i.test(url)) { viaAnchor(); report('Передано браузеру.'); return; }
    GM_download({
      url, name, saveAs:true,
      onload: () => report('Готово — смотрите загрузки браузера.'),
      onerror: e => { report(`GM_download не смог (${e?.error || 'ошибка'}), пробую обычной ссылкой…`); viaAnchor(); },
    });
  }

  // GET в обход CORS (нужен @connect). type: 'arraybuffer' | 'text'.
  const gm = (url, type = 'arraybuffer', headers = {}) => new Promise((resolve, reject) => GM_xmlhttpRequest({
    method:'GET', url, headers, timeout:60000, responseType:type === 'text' ? undefined : type,
    onload: r => (r.status >= 200 && r.status < 300 ? resolve(type === 'text' ? r.responseText : r.response) : reject(new Error(`HTTP ${r.status}`))),
    onerror: () => reject(new Error('ошибка сети')),
    ontimeout: () => reject(new Error('таймаут')),
  }));

  // ================= HLS прямо в браузере =================
  const attrs = s => Object.fromEntries([...s.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, '')]));
  const lines = text => text.split(/\r?\n/).map(s => s.trim());

  function parseMaster(text, base) {
    const ls = lines(text), variants = [], media = [];
    ls.forEach((l, i) => {
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = attrs(l.slice(18));
        const uri = ls.slice(i + 1).find(x => x && !x.startsWith('#'));
        if (uri) variants.push({url:new URL(uri, base).href, bw:+a.BANDWIDTH || 0, height:+(a.RESOLUTION || '').split('x')[1] || 0, audio:a.AUDIO});
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = attrs(l.slice(13));
        if (a.URI && (a.TYPE === 'AUDIO' || a.TYPE === 'SUBTITLES')) {
          media.push({type:a.TYPE, name:a.NAME || a.LANGUAGE || a.TYPE, url:new URL(a.URI, base).href});
        }
      }
    });
    return {variants, media};
  }

  function parseMedia(text, base) {
    let key = null, seq = 0, map = null, range = null;
    const segs = [], ends = {};
    const byteRange = (spec, url) => {
      const [n, o] = spec.split('@').map(Number);
      const start = Number.isFinite(o) ? o : ends[url] || 0;
      ends[url] = start + n;
      return `bytes=${start}-${start + n - 1}`;
    };
    for (const l of lines(text)) {
      if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = +l.slice(22) || 0;
      else if (l.startsWith('#EXT-X-KEY:')) {
        const a = attrs(l.slice(11));
        if (a.METHOD === 'NONE') key = null;
        else if (a.METHOD === 'AES-128') key = {uri:new URL(a.URI, base).href, iv:a.IV};
        else throw new Error(`поток защищён (${a.METHOD}) — такое не скачать`);
      } else if (l.startsWith('#EXT-X-MAP:')) {
        const a = attrs(l.slice(11)), url = new URL(a.URI, base).href;
        map = {url, range:a.BYTERANGE ? byteRange(a.BYTERANGE, url) : null};
      } else if (l.startsWith('#EXT-X-BYTERANGE:')) range = l.slice(17);
      else if (l && !l.startsWith('#')) {
        const url = new URL(l, base).href;
        segs.push({url, key, seq:seq + segs.length, range:range ? byteRange(range, url) : null});
        range = null;
      }
    }
    return {segs, map, live:!/#EXT-X-ENDLIST/.test(text)};
  }

  const hexBytes = hex => { const h = hex.replace(/^0x/i, '').padStart(32, '0'); return new Uint8Array(h.match(/../g).map(b => parseInt(b, 16))); };
  const seqIv = n => { const iv = new Uint8Array(16); new DataView(iv.buffer).setUint32(12, n); return iv; };

  function mergeVtt(texts) {
    // ponytail: X-TIMESTAMP-MAP не пересчитывается; у большинства потоков сдвиг нулевой.
    const seen = new Set(), cues = [];
    for (const t of texts) for (const block of t.replace(/\r/g, '').split(/\n{2,}/)) {
      const cue = block.trim();
      if (cue.includes('-->') && !seen.has(cue)) { seen.add(cue); cues.push(cue); }
    }
    return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
  }

  // kind: 'video' | 'audio' | 'subs'. Возвращает {blob, ext, live}.
  // ponytail: весь файл собирается в памяти — потолок около 2 ГБ; больше — через yt-dlp.
  async function fetchHls(url, kind, referer, job, maxHeight = 0) {
    const hdr = referer ? {Referer:referer} : {};
    let text = await gm(url, 'text', hdr);
    if (text.includes('#EXT-X-STREAM-INF')) {
      const all = parseMaster(text, url).variants;
      const vs = all.some(v => v.height) ? all.filter(v => v.height) : all;
      const fit = vs.filter(v => !maxHeight || !v.height || v.height <= maxHeight);
      url = (fit.length ? fit : vs).sort((a, b) => b.bw - a.bw)[0].url;
      text = await gm(url, 'text', hdr);
    }
    const {segs, map, live} = parseMedia(text, url);
    if (!segs.length) throw new Error('в плейлисте нет сегментов');
    const keys = new Map();
    const getKey = uri => {
      if (!keys.has(uri)) keys.set(uri, gm(uri, 'arraybuffer', hdr).then(b => crypto.subtle.importKey('raw', b, 'AES-CBC', false, ['decrypt'])));
      return keys.get(uri);
    };
    const get = async s => {
      for (let attempt = 0; ; attempt++) {
        try {
          let buf = await gm(s.url, 'arraybuffer', s.range ? {...hdr, Range:s.range} : hdr);
          if (s.key) buf = await crypto.subtle.decrypt({name:'AES-CBC', iv:s.key.iv ? hexBytes(s.key.iv) : seqIv(s.seq)}, await getKey(s.key.uri), buf);
          return buf;
        } catch (e) { if (attempt >= 2 || job.cancelled) throw e; }
      }
    };
    const out = new Array(segs.length);
    let next = 0, done = 0;
    await Promise.all(Array.from({length:6}, async () => {
      while (next < segs.length) {
        if (job.cancelled) throw new Error('остановлено');
        const i = next++;
        out[i] = await get(segs[i]);
        job.progress(++done, segs.length);
      }
    }));
    if (kind === 'subs') return {blob:new Blob([mergeVtt(out.map(b => new TextDecoder().decode(b)))], {type:'text/vtt'}), ext:'vtt', live};
    const parts = map ? [await gm(map.url, 'arraybuffer', map.range ? {...hdr, Range:map.range} : hdr), ...out] : out;
    const segExt = (new URL(segs[0].url).pathname.match(/\.(aac|mp3|ac3|ec3)$/i) || [])[1];
    const ext = map ? (kind === 'audio' ? 'm4a' : 'mp4') : segExt ? segExt.toLowerCase() : 'ts';
    return {blob:new Blob(parts, {type:'application/octet-stream'}), ext, live};
  }

  // ================= PDF из отрисованных страниц =================
  // Работает в каждом фрейме: просмотрщик часто сидит в чужом iframe.
  const pages = new Map();
  let pageTimer = null, pageSeq = 0, pageBusy = false;

  function pageKey(el) {
    const holder = el.closest('[data-page-number],[data-page],[data-page-index],[data-index]');
    if (!holder) return null;
    const v = ['data-page-number', 'data-page', 'data-page-index', 'data-index'].map(a => holder.getAttribute(a)).find(x => x !== null && x !== '');
    return v === undefined ? null : {key:'p' + v, order:Number.isFinite(+v) ? +v : 1e6 + pageSeq};
  }

  async function toCanvas(el) {
    const w = el.tagName === 'IMG' ? el.naturalWidth : el.width, h = el.tagName === 'IMG' ? el.naturalHeight : el.height;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    try { ctx.drawImage(el, 0, 0, w, h); ctx.getImageData(0, 0, 1, 1); return c; } catch {}
    if (el.tagName !== 'IMG') return null; // «испорченный» canvas с чужого домена
    try {
      const bmp = await createImageBitmap(new Blob([await gm(el.currentSrc || el.src)]));
      ctx.drawImage(bmp, 0, 0, w, h); return c;
    } catch { return null; }
  }

  function thumbOf(c) {
    const t = document.createElement('canvas'); t.width = t.height = 16;
    const ctx = t.getContext('2d'); ctx.drawImage(c, 0, 0, 16, 16);
    const px = ctx.getImageData(0, 0, 16, 16).data;
    let min = 255, max = 0;
    for (let i = 0; i < px.length; i += 4) { const v = px[i] + px[i + 1] + px[i + 2]; min = Math.min(min, v); max = Math.max(max, v); }
    return {sig:t.toDataURL(), blank:max - min < 24}; // ponytail: совсем пустые страницы пропускаются
  }

  async function collectTick() {
    if (pageBusy) return;
    pageBusy = true;
    try {
      for (const el of document.querySelectorAll('canvas, img')) {
        const r = el.getBoundingClientRect();
        const w = el.tagName === 'IMG' ? el.naturalWidth : el.width;
        if (r.width < 250 || r.height < 200 || w < 400) continue;
        const c = await toCanvas(el);
        if (!c) continue;
        const {sig, blank} = thumbOf(c);
        if (blank) continue;
        const pk = pageKey(el);
        const key = pk ? pk.key : el.tagName === 'IMG' ? 's' + (el.currentSrc || el.src) : 'h' + sig;
        const old = pages.get(key);
        if (old && old.sig === sig && old.w * old.h >= c.width * c.height) continue;
        const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
        if (!blob) continue;
        pages.set(key, {order:old?.order ?? pk?.order ?? 1e6 + pageSeq++, w:c.width, h:c.height, sig, jpeg:await blob.arrayBuffer()});
      }
    } finally { pageBusy = false; }
    send('pages-count', {count:pages.size});
  }

  function makePdf(list) {
    const enc = new TextEncoder(), parts = [], offs = [];
    let len = 0;
    const push = x => { const b = typeof x === 'string' ? enc.encode(x) : new Uint8Array(x); parts.push(b); len += b.length; };
    const obj = (n, ...body) => { offs[n] = len; push(`${n} 0 obj\n`); body.forEach(push); push('\nendobj\n'); };
    push('%PDF-1.4\n%âãÏÓ\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Count ${list.length} /Kids [${list.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
    list.forEach((p, i) => {
      const pg = 3 + i * 3, s = 842 / Math.max(p.w, p.h); // длинная сторона = A4
      const w = (p.w * s).toFixed(2), h = (p.h * s).toFixed(2), cs = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
      obj(pg, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${pg + 2} 0 R >> >> /Contents ${pg + 1} 0 R >>`);
      obj(pg + 1, `<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`);
      obj(pg + 2, `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.byteLength} >>\nstream\n`, p.jpeg, '\nendstream');
    });
    const size = 3 + list.length * 3, xref = len;
    push(`xref\n0 ${size}\n0000000000 65535 f \n${offs.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
    push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, {type:'application/pdf'});
  }

  // ================= Обмен между фреймами =================
  // Команды идут сверху вниз по дереву фреймов, ответы — сразу в верхнее окно.
  const send = (type, data) => { if (isTop) onReply(window, type, data); else window.top.postMessage({[TAG]:type, ...data}, '*'); };
  const broadcast = msg => { for (let i = 0; i < window.frames.length; i++) window.frames[i].postMessage(msg, '*'); };

  function runCommand(d) {
    if (d[TAG] === 'scan') send('result', {id:d.id, data:scanSelf()});
    else if (d[TAG] === 'pages-start') { pages.clear(); clearInterval(pageTimer); pageTimer = setInterval(collectTick, 800); collectTick(); }
    else if (d[TAG] === 'pages-stop') { clearInterval(pageTimer); pageTimer = null; }
    else if (d[TAG] === 'pages-get') send('pages-data', {id:d.id, pages:[...pages.values()].sort((a, b) => a.order - b.order)});
  }

  // Состояние верхнего окна (объявлено до слушателя, чтобы ответы фреймов не падали).
  let pendingId = null, frameResults = [], ui = null, job = null;
  const pageCounts = new Map(), pageReplies = [];

  function onReply(source, type, d) {
    if (type === 'result' && d.id === pendingId) frameResults.push({win:source, ...d.data});
    else if (type === 'status') setStatus(d.msg);
    else if (type === 'pages-count') { pageCounts.set(source, d.count); updatePagesButton(); }
    else if (type === 'pages-data' && d.id === pendingId) pageReplies.push(d.pages);
  }

  window.addEventListener('message', e => {
    const d = e.data;
    if (!d || typeof d !== 'object' || !(TAG in d)) return;
    if (isTop) { if (e.source !== window) onReply(e.source, d[TAG], d); return; }
    if (d[TAG] === 'dl') { if (e.source === window.top) download(d.url, d.name, msg => send('status', {msg})); }
    else if (e.source === window.parent) { broadcast(d); runCommand(d); }
  });

  if (!isTop) return;

  // ================= Панель (только верхнее окно) =================
  const everywhere = msg => { broadcast(msg); runCommand(msg); };

  function collect() {
    return new Promise(resolve => {
      pendingId = Math.random().toString(36).slice(2);
      frameResults = [];
      everywhere({[TAG]:'scan', id:pendingId});
      setTimeout(() => resolve(frameResults), window.frames.length ? 600 : 0);
    });
  }

  const SECTION = {pdf:'PDF', file:'Видео', hls:'Видео', dash:'Видео', page:'Видео', audio:'Аудио', subs:'Субтитры'};

  function merge(frames) {
    const found = new Map();
    let drm = false, blobs = false;
    const put = item => {
      const old = found.get(item.url);
      if (!old || item.time > old.time) found.set(item.url, {...old, ...item, label:item.label || old?.label || ''});
    };
    for (const f of frames) {
      drm ||= f.drm; blobs ||= f.blobs;
      for (const it of f.list) {
        const base = {win:f.win, page:f.page, title:f.title, label:it.label, source:it.source, time:it.time || 0};
        for (const url of pdfUrls(it.url, f.page, /application\/pdf/i.test(it.mime))) put({...base, url, kind:'pdf', ext:'pdf'});
        let abs; try { abs = new URL(it.url, f.page); abs.hash = ''; } catch { continue; }
        const c = classify(abs.href, it.mime);
        if (c) put({...base, url:abs.href, ...c});
      }
    }
    // Куски потоков без расширения (…/seg-12.mp4, …/chunk.aac, …/part.vtt) идут пачкой из одной папки — это не файлы.
    const items = [...found.values()];
    const dir = it => { try { const u = new URL(it.url); return `${it.kind}|${u.origin}${u.pathname.replace(/[^/]*$/, '')}`; } catch { return it.url; } };
    const sizes = {};
    for (const it of items) if (it.time > 1) sizes[dir(it)] = (sizes[dir(it)] || 0) + 1;
    // Плеер грузит главный плейлист первым, затем дочерние (качества, звук, субтитры) из той же папки
    // или её подпапок — показываем только главный. ponytail: эвристика по времени и пути;
    // два разных потока из одной папки слипнутся.
    const masters = [];
    for (const it of items.filter(i => i.kind === 'hls' && i.time > 1).sort((a, b) => a.time - b.time)) {
      if (!masters.some(m => dir(it).startsWith(dir(m)))) masters.push(it);
    }
    const keep = items.filter(it => it.kind === 'hls' ? it.time <= 1 || masters.includes(it)
      : it.time <= 1 || it.kind === 'pdf' || it.kind === 'dash' || sizes[dir(it)] <= 3);
    return {items:keep.sort((a, b) => b.time - a.time), drm, blobs};
  }

  // ---- Команды для терминала (yt-dlp, vot-cli, ffmpeg) ----
  // Адреса задаёт страница, поэтому в команду попадают только безопасные символы URL, остальное —
  // %XX (\, $, `, ", !, «умные» кавычки PowerShell…). Двойные кавычки работают в zsh/bash и PowerShell.
  const q = s => `"${String(s).replace(/[^A-Za-z0-9\-._~:/?#[\]@&'()*+,;=%]/g, c =>
    [...new TextEncoder().encode(c)].map(b => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join(''))}"`;
  const shellName = s => String(s).replace(/[^\p{L}\p{N} ._()-]/gu, '_'); // имя файла: только буквы, цифры и . _ ( ) -

  function command(url, page, title) {
    const h = ui.quality.value;
    const fmt = h ? `bv*[height<=${h}]+ba/b[height<=${h}]` : 'bv*+ba/b';
    const y = `yt-dlp --no-playlist --referer ${q(page)}`;
    const vot = extra => `npx -y vot-cli@2 --lang=auto --reslang=ru --outdir=Downloads ${extra}${q(page)}`;
    switch (ui.mode.value) {
      case 'audio': return `${y} -f "ba/b" -x --audio-format mp3 -P Downloads -- ${q(url)}`;
      case 'subs': return `${y} --skip-download --write-subs --write-auto-subs --sub-langs "ru.*,en.*" --convert-subs srt -P Downloads -- ${q(url)}`;
      case 'voice': return vot('');
      case 'dub': {
        const id = 'dc_' + Date.now().toString(36);
        return [
          `${y} -f "${fmt}" --remux-video mkv -o "Downloads/${id}.%(ext)s" -- ${q(url)}`,
          vot(`--outfile=${id}_ru `),
          `ffmpeg -i "Downloads/${id}.mkv" -i "Downloads/${id}_ru.mp3" -filter_complex "[0:a]volume=0.25[o];[o][1:a]amix=inputs=2:duration=first:normalize=0[a]" -map 0:v -map "[a]" -c:v copy -c:a aac "Downloads/${shellName(safeName(`${title} (перевод)`, 'mkv'))}"` +
          // Промежуточные файлы удаляем, только если склейка прошла: при ошибке скачанное не пропадёт.
          // Windows PowerShell 5.1 не знает &&, поэтому там — if ($?).
          (/Windows/i.test(navigator.userAgent)
            ? `; if ($?) { Remove-Item "Downloads/${id}.mkv","Downloads/${id}_ru.mp3" }`
            : ` && rm "Downloads/${id}.mkv" "Downloads/${id}_ru.mp3"`),
        ].join('; ');
      }
      default: return `${y} -f "${fmt}" --merge-output-format mkv -P Downloads -- ${q(url)}`;
    }
  }

  function copyCommand(url, page, title) {
    GM_setClipboard(command(url, page, title));
    setStatus(/^(voice|dub)$/.test(ui.mode.value)
      ? 'Команда скопирована — вставьте в PowerShell / Терминал. Яндекс переводит только с английского, китайского, корейского, арабского, французского, итальянского, испанского, немецкого и японского (казахский — нет).'
      : 'Команда скопирована — вставьте в PowerShell / Терминал.');
  }

  function setStatus(msg) { if (ui) ui.status.textContent = msg; }

  function nameFor(item, index) {
    if (item.label) return item.label;
    if (index === 0 && item.title && !/^(new tab|новая вкладка)$/i.test(item.title)) return item.title;
    try { return decode(new URL(item.url).pathname.split('/').pop()) || 'Файл'; } catch { return 'Файл'; }
  }

  // ---- Задача HLS ----
  async function runHls(url, kind, name, referer, maxHeight) {
    if (job) { setStatus('Уже идёт загрузка. Дождитесь её или нажмите «Остановить».'); return; }
    const what = {video:'Видео', audio:'Аудио', subs:'Субтитры'}[kind];
    job = {cancelled:false, progress:(d, t) => setStatus(`${what}: ${d} из ${t} частей…`)};
    ui.stop.hidden = false;
    try {
      setStatus(`${what}: читаю плейлист…`);
      const r = await fetchHls(url, kind, referer, job, maxHeight);
      saveBlob(r.blob, safeName(kind === 'video' ? name : `${name} (${what.toLowerCase()})`, r.ext));
      setStatus(`Готово: ${(r.blob.size / 1048576).toFixed(1)} МБ.${r.live ? ' Это трансляция — сохранён только текущий кусок.' : ''}${r.ext === 'ts' ? ' Файл .ts открывается в VLC и большинстве плееров.' : ''}`);
    } catch (e) {
      setStatus(`Не получилось: ${e.message}. Попробуйте «Команда» (yt-dlp).`);
    } finally { job = null; ui.stop.hidden = true; }
  }

  async function openHls(item, name, row) {
    setStatus('Разбираю поток…');
    try {
      const text = await gm(item.url, 'text', {Referer:item.page});
      if (!text.includes('#EXT-X-STREAM-INF')) { runHls(item.url, 'video', name, item.page); return; }
      const {variants, media} = parseMaster(text, item.url);
      row.replaceChildren();
      const add = (label, fn, quiet) => { const b = document.createElement('button'); b.textContent = label; if (quiet) b.className = 'quiet'; b.onclick = fn; row.append(b); };
      let heights = [...new Set(variants.map(v => v.height))].sort((a, b) => b - a);
      if (heights[0]) heights = heights.filter(Boolean); // вариант «только звук» не показываем как видео
      for (const hgt of heights) add(hgt ? `${hgt}p` : 'Видео', () => runHls(item.url, 'video', name, item.page, hgt));
      for (const m of media) add(`${m.type === 'AUDIO' ? 'Аудио' : 'Субтитры'}: ${m.name}`, () => runHls(m.url, m.type === 'AUDIO' ? 'audio' : 'subs', `${name} ${m.name}`, item.page), true);
      const separateAudio = variants.some(v => v.audio) && media.some(m => m.type === 'AUDIO');
      setStatus(separateAudio ? 'Выберите качество. Звук здесь идёт отдельной дорожкой — скачайте и «Аудио».' : 'Выберите качество.');
    } catch (e) { setStatus(`Не удалось прочитать поток: ${e.message}`); }
  }

  function card(item, index) {
    const name = nameFor(item, index);
    const el = document.createElement('article');
    const h = document.createElement('h3'); h.textContent = name;
    const meta = document.createElement('p'); meta.className = 'meta';
    let host = 'локальный'; try { host = new URL(item.url).hostname || host; } catch {}
    meta.textContent = `${item.ext.toUpperCase()} · ${host} · ${item.source}${item.url.startsWith('blob:') ? ' · временный адрес' : ''}`;
    meta.title = item.url;
    const row = document.createElement('div'); row.className = 'row';
    const btn = (text, fn, quiet) => { const b = document.createElement('button'); b.textContent = text; if (quiet) b.className = 'quiet'; b.onclick = fn; row.append(b); };
    if (['pdf', 'file', 'audio', 'subs'].includes(item.kind)) {
      btn('Скачать', () => {
        const fname = safeName(name, item.ext);
        setStatus('Запускаю загрузку…');
        if (item.win === window) download(item.url, fname, setStatus);
        else item.win.postMessage({[TAG]:'dl', url:item.url, name:fname}, '*');
      });
    }
    if (item.kind === 'hls') btn('Скачать', () => openHls(item, name, row));
    if (!['pdf', 'subs'].includes(item.kind)) btn('Команда', () => copyCommand(item.url, item.page, name), !['dash', 'page'].includes(item.kind));
    btn('Адрес', () => { GM_setClipboard(item.url); setStatus('Адрес скопирован.'); }, true);
    el.append(h, meta, row);
    return el;
  }

  async function scan() {
    setStatus('Ищу…');
    ui.list.replaceChildren();
    const r = merge(await collect());
    const hasVideo = r.items.some(i => SECTION[i.kind] === 'Видео');
    // MediaSource-плеер (YouTube, VK…): целого файла нет — yt-dlp берёт ролик по адресу страницы.
    const mse = r.blobs && !hasVideo && !r.drm;
    if (mse) r.items.unshift({win:window, page:location.href, url:location.href, title:document.title, label:document.title,
      source:'потоковый плеер — через команду', kind:'page', ext:'страница', time:0});
    for (const section of ['PDF', 'Видео', 'Аудио', 'Субтитры']) {
      const items = r.items.filter(i => SECTION[i.kind] === section);
      if (!items.length) continue;
      const h = document.createElement('h2'); h.textContent = `${section}: ${items.length}`;
      ui.list.append(h, ...items.map(card));
    }
    setStatus(mse ? 'Видео идёт потоком без единого файла. Выберите внизу, что скачать, и нажмите «Команда».'
      : r.items.length ? 'Выберите файл. «Команда» копирует команду для терминала (режим и качество — внизу).'
      : r.drm ? 'Плеер использует DRM — такое видео не скачать.'
      : 'Ничего не найдено. Дождитесь загрузки / запустите видео и нажмите «Обновить». Просмотрщик без файла — «Собрать PDF из страниц».');
  }

  // ---- Сбор PDF из страниц ----
  let collecting = false;
  function updatePagesButton() {
    if (!ui || !collecting) return;
    const n = [...pageCounts.values()].reduce((a, b) => a + b, 0);
    ui.pages.textContent = `Сохранить PDF (${n} стр.)`;
  }

  async function togglePages() {
    if (!collecting) {
      collecting = true; pageCounts.clear();
      everywhere({[TAG]:'pages-start'});
      ui.pages.textContent = 'Сохранить PDF (0 стр.)';
      setStatus('Собираю страницы. Пролистайте документ до конца (медленно), затем нажмите «Сохранить PDF».');
      return;
    }
    pendingId = Math.random().toString(36).slice(2);
    pageReplies.length = 0;
    everywhere({[TAG]:'pages-get', id:pendingId});
    await new Promise(r => setTimeout(r, 1200));
    everywhere({[TAG]:'pages-stop'});
    collecting = false;
    ui.pages.textContent = 'Собрать PDF из страниц';
    const list = pageReplies.flat();
    if (!list.length) { setStatus('Страниц не найдено. Откройте документ и пролистайте его, пока сбор включён.'); return; }
    saveBlob(makePdf(list), safeName(document.title || 'Документ', 'pdf'));
    setStatus(`PDF из ${list.length} стр. сохранён. Текст в нём — картинкой.`);
  }

  function open() {
    if (ui) { ui.host.style.display = ''; scan(); return; }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;';
    const root = host.attachShadow({mode:'closed'});
    // Без innerHTML: сайты с Trusted Types (YouTube и др.) его запрещают.
    const h = (tag, props = {}, ...kids) => {
      const e = document.createElement(tag);
      for (const [k, v] of Object.entries(props)) k.startsWith('aria') || k === 'role' ? e.setAttribute(k.replace('aria', 'aria-').toLowerCase(), v) : (e[k] = v);
      e.append(...kids); return e;
    };
    const style = h('style', {textContent:`
      :host{--bg:#fff;--fg:#1d1d1f;--mute:#6e6e73;--line:#e3e3e8;--acc:#1f6f63;--btn:#f2f2f5}
      @media (prefers-color-scheme:dark){:host{--bg:#1c1c1e;--fg:#f2f2f7;--mute:#a1a1a6;--line:#38383a;--acc:#2f8f80;--btn:#2c2c2e}}
      .p{all:initial;box-sizing:border-box;display:flex;flex-direction:column;width:min(400px,calc(100vw - 24px));max-height:calc(100vh - 24px);
        background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.25);
        font:13px/1.4 system-ui,-apple-system,sans-serif}
      header{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line)}
      header b{flex:1;font-size:14px}
      .list{overflow:auto;padding:4px 12px}
      h2{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--mute);margin:12px 0 4px}
      article{padding:8px 0;border-bottom:1px solid var(--line)}
      h3{font-size:13px;margin:0;overflow-wrap:anywhere}
      .meta{margin:2px 0 6px;color:var(--mute);font-size:12px;overflow-wrap:anywhere}
      .row{display:flex;gap:6px;flex-wrap:wrap}
      button,select{font:inherit;border:0;border-radius:6px;padding:5px 10px;cursor:pointer;background:var(--acc);color:#fff}
      button.quiet,select{background:var(--btn);color:var(--fg)}
      button:focus-visible,select:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
      [hidden]{display:none!important}
      footer{padding:8px 12px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
      .st{color:var(--mute);font-size:12px;margin:0}`});
    const opt = (value, text) => h('option', {value, textContent:text});
    const list = h('div', {className:'list'});
    const status = h('p', {className:'st', role:'status', ariaLive:'polite'});
    const mode = h('select', {ariaLabel:'Что скачать командой'}, opt('video', 'Видео'), opt('audio', 'Только аудио (MP3)'), opt('subs', 'Субтитры'),
      opt('voice', 'Перевод Яндекса (MP3)'), opt('dub', 'Видео с переводом Яндекса'));
    const quality = h('select', {ariaLabel:'Качество'}, opt('', 'Лучшее'), ...['1080', '720', '480'].map(v => opt(v, v + 'p')));
    const refresh = h('button', {className:'quiet', textContent:'Обновить', onclick:scan});
    const close = h('button', {className:'quiet', textContent:'✕', ariaLabel:'Закрыть', onclick:() => { host.style.display = 'none'; }});
    const page = h('button', {className:'quiet', textContent:'Команда для страницы', onclick:() => copyCommand(location.href, location.href, document.title)});
    const pagesBtn = h('button', {className:'quiet', textContent:'Собрать PDF из страниц', onclick:togglePages});
    const stop = h('button', {textContent:'Остановить', hidden:true, onclick:() => { if (job) job.cancelled = true; }});
    root.append(style, h('div', {className:'p', role:'dialog', ariaLabel:'Dreamcatcher'},
      h('header', {}, h('b', {textContent:'Dreamcatcher'}), refresh, close),
      list,
      h('footer', {}, status, stop, h('div', {className:'row'}, mode, quality), h('div', {className:'row'}, page, pagesBtn))));
    ui = {host, list, status, quality, mode, stop, pages:pagesBtn};
    document.documentElement.append(host);
    scan();
  }

  GM_registerMenuCommand('Открыть Dreamcatcher (Alt+Shift+D)', open);
  window.addEventListener('keydown', e => { if (e.altKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); open(); } }, true);

  // Для самопроверки (tests/check.html); на обычных сайтах не мешает.
  if (W.__dreamcatcherTest) W.__dreamcatcherTest({classify, pdfUrls, parseMaster, parseMedia, mergeVtt, makePdf, fetchHls, merge, open, togglePages});
})();
