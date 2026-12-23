// Montage's export in the browser. The app's export engine has no web
// version, so the edit is played onto a canvas, in real time, and recorded
// with the mixed sound (MediaRecorder). Called from
// lib/platform/web/recorder_web.dart with a JSON plan:
//
//   { width, height, fps, durationMs, bitrate, audio: url|null,
//     clips:  [{ url, startMs, durMs, inMs, speed, matrix: [20]|null,
//                moves: [[ms, x, y, scale, rotationDeg, opacity], …] }],
//     layers: [{ url, startMs, endMs, x, y, w, h, rotation }] }
//
// Resolves to { blob, mime }.
(function () {
  let cancelled = false;

  function loadVideo(url) {
    return new Promise((resolve, reject) => {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.crossOrigin = 'anonymous';
      v.src = url;
      v.addEventListener('loadeddata', () => resolve(v), { once: true });
      v.addEventListener('error', () => reject(new Error('A clip the browser cannot play')), { once: true });
      v.load();
    });
  }

  function loadImage(url) {
    return new Promise((resolve) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => resolve(null);
      i.src = url;
    });
  }

  function seek(v, t) {
    return new Promise((resolve) => {
      if (Math.abs(v.currentTime - t) < 0.01) return resolve();
      v.addEventListener('seeked', () => resolve(), { once: true });
      v.currentTime = t;
    });
  }

  // A clip's look as an SVG colour matrix the canvas can filter through
  // (Chrome, Edge, Firefox; Safari draws the clip as it is).
  function lookFilter(id, m) {
    if (!m) return 'none';
    const ns = 'http://www.w3.org/2000/svg';
    let svg = document.getElementById('montage-looks');
    if (!svg) {
      svg = document.createElementNS(ns, 'svg');
      svg.id = 'montage-looks';
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.style.position = 'absolute';
      document.body.appendChild(svg);
    }
    const f = document.createElementNS(ns, 'filter');
    f.id = id;
    f.setAttribute('color-interpolation-filters', 'sRGB');
    const cm = document.createElementNS(ns, 'feColorMatrix');
    cm.setAttribute('type', 'matrix');
    // Flutter's offsets are 0..255; SVG's are 0..1.
    const v = m.map((x, i) => (i % 5 === 4 ? x / 255 : x));
    cm.setAttribute('values', v.join(' '));
    f.appendChild(cm);
    svg.appendChild(f);
    return 'url(#' + id + ')';
  }

  function moveAt(moves, ms) {
    if (!moves || moves.length === 0) return [0, 0, 0, 1, 0, 1];
    if (ms <= moves[0][0]) return moves[0];
    const last = moves[moves.length - 1];
    if (ms >= last[0]) return last;
    let i = 1;
    while (moves[i][0] < ms) i++;
    const a = moves[i - 1], b = moves[i];
    const t = (ms - a[0]) / Math.max(1, b[0] - a[0]);
    return a.map((x, k) => x + (b[k] - x) * t);
  }

  function pickMime() {
    const kinds = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    return kinds.find((k) => window.MediaRecorder && MediaRecorder.isTypeSupported(k)) || '';
  }

  window.montageExportCancel = function () {
    cancelled = true;
  };

  window.montageExport = async function (json, onProgress) {
    cancelled = false;
    const plan = JSON.parse(json);
    const W = plan.width, H = plan.height;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const clips = [];
    for (let i = 0; i < plan.clips.length; i++) {
      const c = plan.clips[i];
      const v = await loadVideo(c.url);
      await seek(v, c.inMs / 1000);
      clips.push({ ...c, v, filter: lookFilter('montage-look-' + i, c.matrix), playing: false });
      if (onProgress) onProgress(0.02 * (i + 1) / plan.clips.length);
    }
    const layers = [];
    for (const l of plan.layers) {
      const img = await loadImage(l.url);
      if (img) layers.push({ ...l, img });
    }

    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const dest = audioCtx.createMediaStreamDestination();
    let source = null;
    if (plan.audio) {
      const data = await (await fetch(plan.audio)).arrayBuffer();
      const buffer = await audioCtx.decodeAudioData(data);
      source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(dest);
    }

    const stream = canvas.captureStream(plan.fps);
    for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
    const mime = pickMime();
    const recorder = new MediaRecorder(stream, {
      mimeType: mime || undefined,
      videoBitsPerSecond: plan.bitrate,
      audioBitsPerSecond: 192000,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

    function draw(ms) {
      ctx.globalAlpha = 1;
      ctx.filter = 'none';
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      for (const c of clips) {
        const active = ms >= c.startMs && ms < c.startMs + c.durMs;
        if (!active) {
          if (c.playing) { c.v.pause(); c.playing = false; }
          continue;
        }
        const want = (c.inMs + (ms - c.startMs) * c.speed) / 1000;
        if (!c.playing) {
          c.v.playbackRate = c.speed;
          c.v.currentTime = want;
          c.v.play().catch(() => {});
          c.playing = true;
        } else if (Math.abs(c.v.currentTime - want) > 0.25) {
          c.v.currentTime = want;
        }
        const vw = c.v.videoWidth || W, vh = c.v.videoHeight || H;
        const cover = Math.max(W / vw, H / vh);
        const m = moveAt(c.moves, ms - c.startMs);
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, m[5]));
        ctx.filter = c.filter;
        ctx.translate(W / 2 + m[1] * W, H / 2 + m[2] * H);
        ctx.rotate((m[4] * Math.PI) / 180);
        ctx.scale(m[3], m[3]);
        ctx.drawImage(c.v, (-vw * cover) / 2, (-vh * cover) / 2, vw * cover, vh * cover);
        ctx.restore();
      }
      for (const l of layers) {
        if (ms < l.startMs || ms >= l.endMs) continue;
        ctx.save();
        ctx.translate(l.x + l.w / 2, l.y + l.h / 2);
        if (l.rotation) ctx.rotate(l.rotation);
        ctx.drawImage(l.img, -l.w / 2, -l.h / 2, l.w, l.h);
        ctx.restore();
      }
    }

    draw(0);
    recorder.start(1000);
    const startAt = audioCtx.currentTime + 0.1;
    if (source) source.start(startAt);
    await new Promise((resolve) => {
      function frame() {
        const ms = (audioCtx.currentTime - startAt) * 1000;
        if (cancelled || ms >= plan.durationMs) return resolve();
        draw(Math.max(0, ms));
        if (onProgress) onProgress(0.02 + 0.98 * Math.max(0, ms) / plan.durationMs);
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    draw(plan.durationMs - 1);
    recorder.stop();
    await stopped;
    for (const c of clips) { c.v.pause(); c.v.removeAttribute('src'); c.v.load(); }
    if (source) { try { source.stop(); } catch (e) {} }
    await audioCtx.close();
    if (cancelled) throw new Error('cancelled');
    const type = (mime || 'video/webm').split(';')[0];
    return { blob: new Blob(chunks, { type }), mime: type };
  };
})();
