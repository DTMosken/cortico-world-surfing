// src/page-functions.ts
function mainVideo(poll) {
  const area = (v) => {
    const r = v.getBoundingClientRect();
    return Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
  };
  const visible = (v) => v.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const candidates = Array.from(document.querySelectorAll("video")).filter((v) => v.checkVisibility() && area(v) > 0).sort((a, b) => Number(visible(b)) - Number(visible(a)) || area(b) - area(a));
  if (candidates.some((v) => visible(v) && !v.error && (v.readyState < 2 || v.videoWidth > 0)))
    poll.visibleSince ??= performance.now();
  else poll.visibleSince = void 0;
  const waiting = poll.visibleSince !== void 0 && performance.now() - poll.visibleSince < 1500;
  for (const v of candidates) {
    if (v.error || v.readyState && !(v.videoWidth && v.videoHeight)) continue;
    if (waiting && !visible(v)) return;
    if (v.readyState >= 2) return v;
    if (!(v.currentSrc || v.src || v.srcObject || v.querySelector("source"))) continue;
    v.muted = true;
    if (v.paused) void v.play().catch(() => {
    });
    return;
  }
  if (candidates.length && candidates.every((v) => v.readyState >= 2 && !v.videoWidth)) return "audio";
}
async function isolate(v, limit) {
  v.muted = true;
  v.loop = v.controls = false;
  v.removeAttribute("poster");
  const src = v.currentSrc;
  const width = v.videoWidth, height = v.videoHeight;
  const scale = Math.min(1, limit / Math.max(width, height), innerWidth / width, innerHeight / height);
  const w = Math.round(width * scale), h = Math.round(height * scale);
  v.setAttribute("data-surfing-video", "");
  const sheet = document.createElement("style");
  sheet.textContent = `
    body *:not([data-surfing-video]):not(:has([data-surfing-video])) { display:none !important }
    :has([data-surfing-video]) { transform:none !important; filter:none !important; perspective:none !important;
      clip-path:none !important; overflow:visible !important; contain:none !important; opacity:1 !important; visibility:visible !important }
    html, body { overflow:hidden !important }`;
  document.head.append(sheet);
  v.style.cssText = `all:initial !important; position:fixed !important; left:0 !important; top:0 !important;
    display:block !important; width:${w}px !important; height:${h}px !important; object-fit:contain !important;
    z-index:2147483647 !important; pointer-events:auto !important`;
  let pts;
  function presented(_time, meta) {
    pts = meta.mediaTime;
    v.pause();
    v.requestVideoFrameCallback(presented);
  }
  v.requestVideoFrameCallback(presented);
  const tick = () => new Promise(requestAnimationFrame);
  await v.play().catch(() => {
  });
  v.pause();
  await tick();
  await tick();
  function measure() {
    if (!v.isConnected || v.currentSrc !== src) return { left: true };
    const r = v.getBoundingClientRect();
    if (r.width !== w || r.height !== h || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight)
      return { reason: "\u65E0\u6CD5\u786E\u8BA4\u89C6\u9891\u753B\u9762\u533A\u57DF" };
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      if (document.elementFromPoint(r.x + (i + 0.5) * w / 5, r.y + (j + 0.5) * h / 5) !== v)
        return { reason: "\u65E0\u6CD5\u786E\u8BA4\u89C6\u9891\u753B\u9762\u533A\u57DF" };
    }
    return { ptsSec: pts, clip: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, scale: 1 } };
  }
  async function seek(target, previous) {
    const until = performance.now() + 8e3;
    let done = !v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - target) < 0.05 && (previous === void 0 || pts !== previous);
    const onSeek = () => {
      done = true;
      v.pause();
    };
    try {
      if (done && pts === void 0) void v.play().catch(() => {
      });
      if (!done) {
        v.pause();
        pts = void 0;
        v.addEventListener("seeked", onSeek);
        v.currentTime = target;
      }
      while (!done || v.seeking || v.readyState < 2 || pts === void 0 || Math.abs(pts - target) >= 0.25) {
        if (!v.isConnected || v.currentSrc !== src) return { left: true };
        if (v.error || performance.now() >= until) return { reason: "\u672A\u53D6\u5F97\u76EE\u6807\u5E27" };
        await tick();
      }
      await tick();
      await tick();
      return measure();
    } finally {
      v.removeEventListener("seeked", onSeek);
    }
  }
  return { info: { durationSec: v.duration, width, height }, seek, measure };
}
export {
  isolate,
  mainVideo
};
