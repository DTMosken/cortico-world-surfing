// src/visual-overlay.ts
async function inspectOverlays({ afterButton, target, waitForContent, rounds = 3, remainingMs = Infinity }) {
  const cutoff = performance.now() + remainingMs;
  const area = (r) => Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top)) / (innerWidth * innerHeight);
  function visible(el, includeEarlier = false) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    if (!area(rect) && !(includeEarlier && rect.bottom <= 0 && document.scrollingElement.scrollTop > 0)) return false;
    for (let box = el; box && box !== document.body; box = box.parentElement) {
      const r = box.getBoundingClientRect();
      if ((r.width <= 2 || r.height <= 2) && (box === el || getComputedStyle(box).overflow !== "visible")) return false;
    }
    return true;
  }
  const text = (el) => el.innerText.trim().replace(/\s+/g, " ");
  function visibleText(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const parts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue?.trim() || !visible(node.parentElement)) continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 2 && r.height > 2 && area(r) > 0) parts.push(node.nodeValue);
    }
    return parts.join(" ").trim().replace(/\s+/g, " ");
  }
  const alpha = (s) => Number(s.backgroundColor.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)$/)?.[1] ?? 1);
  const dim = (a) => a > 0 && a < 1;
  function hasContent(root, el, pair) {
    if (root === el) return false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (node === el || node === pair) return NodeFilter.FILTER_REJECT;
      if (node instanceof Element) return node.matches("img,video,canvas,svg,iframe") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    });
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node instanceof Element ? node : node.parentElement;
      if (!visible(owner, true)) continue;
      range.selectNode(node);
      const r = range.getBoundingClientRect();
      if (r.width > 2 && r.height > 2 && r.right > 0 && r.left < innerWidth && r.top < innerHeight && (r.bottom > 0 || document.scrollingElement.scrollTop > 0)) return true;
    }
    return false;
  }
  function hasOtherContent(parent, panel, pair) {
    const walker = document.createTreeWalker(parent, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (node === panel || node === pair) return NodeFilter.FILTER_REJECT;
      const content = node instanceof Element ? node.shadowRoot || node.matches("img,video,canvas,svg,iframe,input,textarea,select,button") || getComputedStyle(node).backgroundImage !== "none" : node.nodeValue?.trim();
      return content ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    });
    return !!walker.nextNode();
  }
  function curtain(el) {
    if (!(el instanceof HTMLElement) || el.childElementCount || !visible(el) || text(el) || el.matches("img,video,canvas,iframe,input,button")) return false;
    const s = getComputedStyle(el);
    return /^(fixed|absolute)$/.test(s.position) && dim(alpha(s)) && s.backgroundImage === "none" && area(el.getBoundingClientRect()) === 1;
  }
  function backdrop(el) {
    const siblings = [el.previousElementSibling, el.nextElementSibling].filter(curtain);
    if (siblings.length === 1) return siblings[0];
  }
  function scan() {
    const hits = /* @__PURE__ */ new Map();
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      let node = document.elementFromPoint(innerWidth * (i + 0.5) / 5, innerHeight * (j + 0.5) / 5);
      for (; node; node = node.parentElement) hits.set(node, (hits.get(node) ?? 0) + 1);
    }
    const layers2 = [];
    for (const [el, hit] of hits) {
      if (hit < 10 || !(el instanceof HTMLElement) || !visible(el)) continue;
      const s = getComputedStyle(el);
      if (s.position !== "fixed" && s.position !== "absolute") continue;
      const modal = el.matches("dialog:modal");
      const cover = modal ? 1 : area(el.getBoundingClientRect());
      if (cover < 0.6) continue;
      const shown = (q) => [...el.querySelectorAll(q)].filter((node) => visible(node));
      if (el.matches("video,img,canvas,iframe") || shown("video").length || shown("img,canvas,svg,iframe").some((media) => area(media.getBoundingClientRect()) >= 0.12)) continue;
      const a = alpha(modal ? getComputedStyle(el, "::backdrop") : s);
      const child = a === 0 && cover >= 0.8 && [...el.children].find(curtain);
      let panel;
      if (child) {
        const panels = [...el.children].filter((node) => node !== child && visible(node));
        if (panels.length !== 1 || hasContent(el, panels[0], child)) continue;
        if (hasOtherContent(el, panels[0], child)) {
          if (!(panels[0] instanceof HTMLElement)) continue;
          panel = panels[0];
        }
      }
      const pair = !child && a === 0 && cover >= 0.8 ? backdrop(el) : void 0;
      if (!hasContent(document.body, el, pair)) continue;
      const veil = dim(a) || !!pair || !!child;
      const label = visibleText(el);
      if (label.length >= 300 || shown("p").some((p) => visibleText(p).length >= 120)) continue;
      const login = label.match(/登录|登錄|登入|\b(?:log|sign)\s*in\b/gi)?.length ?? 0;
      const pwd = shown("input[type=password]").length > 0;
      const guide = /\bscroll\b|arrow keys|滚动|滑动|方向键/i.test(label);
      if (!veil && !login && !pwd && !guide && !el.matches("dialog,[role=dialog],[aria-modal=true]")) continue;
      const agreement = /用户协议|隱私|隐私|terms of (use|service)|privacy/i.test(label);
      const method = /扫码登录|验证码登录|密码登录|手机号|使用.{1,16}账号登录|sign in with|log in with/i.test(label);
      const checkbox = shown("input[type=checkbox],[role=checkbox]").length > 0;
      const auth = login > 0 && (pwd || agreement && (method || checkbox || login >= 2));
      const tutorial = guide && shown("button,[role=button],input[type=button]").some((b) => /^(got it|知道了)$/i.test(b.getAttribute("aria-label")?.trim() || (b instanceof HTMLInputElement ? b.value : visibleText(b))));
      const consent = /cookies?|consent|同意全部|全部接受|接受所有|同意追踪|同意追蹤/i.test(label);
      const shadow = el.shadowRoot || [...el.querySelectorAll("*")].some((node) => node.shadowRoot && visible(node));
      const auto = !afterButton && cover >= 0.8 && label.length <= 240 && veil && !consent && !shadow && (auth || tutorial);
      const square = shown("img,canvas").some((img) => {
        const { width, height } = img.getBoundingClientRect();
        return width >= 64 && Math.abs(width / height - 1) < 0.1;
      });
      const clues = [
        consent ? "\u540C\u610F\u63D0\u793A" : auth ? "\u767B\u5F55\u6846" : tutorial ? "\u64CD\u4F5C\u63D0\u793A" : "\u906E\u6321\u5C42",
        "\u8986\u76D6" + Math.round(cover * 100) + "%",
        pair ? "\u542B\u76F8\u90BB\u5E55" : veil && "\u534A\u900F\u660E\u5E55",
        pwd && "\u5BC6\u7801\u6846",
        square && "\u65B9\u56FE"
      ].filter(Boolean);
      const evidence = clues.join("\uFF0C") + "\uFF1A" + ([...label].slice(0, 240).join("") || "\u65E0\u53EF\u89C1\u6587\u5B57");
      layers2.push({ el, pair: panel && child || pair, panel, veil, auto, label, evidence });
    }
    const groups = layers2.filter((layer) => !layers2.some((other) => other !== layer && other.veil && layer.el.contains(other.el) && (!layer.veil || !curtain(other.el) && hasContent(layer.el, other.el, other.pair))));
    const result = groups.filter((layer) => !groups.some((other) => other !== layer && other.veil && other.el.contains(layer.el)));
    for (const layer of result) {
      if (layer.panel) {
        layer.el = layer.panel;
        continue;
      }
      while (layer.veil && layer.el.parentElement && layer.el.parentElement !== document.body) {
        const parent = layer.el.parentElement;
        const style = getComputedStyle(parent);
        if (!/^(fixed|absolute)$/.test(style.position) || alpha(style) !== 0 || area(parent.getBoundingClientRect()) < 0.8 || hasOtherContent(parent, layer.el, layer.pair)) break;
        layer.el = parent;
        layer.pair = void 0;
      }
    }
    return result.sort((a, b) => a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }
  let timedOut = false;
  const frame = () => new Promise((resolve) => {
    const remaining = cutoff - performance.now();
    if (remaining <= 0) {
      timedOut = true;
      resolve();
      return;
    }
    const timer = Number.isFinite(remaining) ? setTimeout(() => {
      timedOut = true;
      resolve();
    }, remaining) : void 0;
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  let layers = scan();
  if (waitForContent && layers.some((layer) => !layer.label)) {
    let stableSince = performance.now();
    const deadline = stableSince + 2e3;
    while (!timedOut && layers.length && !layers.some((layer) => layer.auto) && performance.now() - stableSince < 800 && performance.now() < deadline) {
      await frame();
      const next = scan();
      if (next.length !== layers.length || next.some((layer, i) => layer.evidence !== layers[i].evidence))
        stableSince = performance.now();
      layers = next;
    }
  }
  const key = (layer) => JSON.stringify([layer.el.localName, layer.label]);
  const removed = /* @__PURE__ */ new Map();
  function remove(layer) {
    removed.set(key(layer), (target ? "\u6307\u5B9A\u79FB\u9664\u906E\u6321\u5C42\uFF1A" : "\u5DF2\u79FB\u9664\u906E\u6321\u5C42\uFF1A") + layer.evidence);
    Element.prototype.remove.call(layer.el);
    if (layer.pair) Element.prototype.remove.call(layer.pair);
  }
  async function rescan() {
    await frame();
    await frame();
    layers = scan();
    for (const layer of layers) removed.delete(key(layer));
  }
  while (!target && rounds > 0 && layers.some((layer) => layer.auto)) {
    for (const layer of layers) if (layer.auto) remove(layer);
    rounds--;
    await rescan();
  }
  const pending = [];
  let matched = false;
  for (const layer of layers) {
    const { el, pair, auto, label, evidence } = layer;
    const same = (o) => o.tag === el.localName && o.id === el.id && o.label === label && o.paired === !!pair;
    const occurrence = 1 + pending.filter(same).length;
    if (target && (!auto || rounds === 0) && same(target) && target.occurrence === occurrence) {
      remove(layer);
      matched = true;
      await rescan();
      break;
    }
    pending.push({ tag: el.localName, id: el.id, label, occurrence, paired: !!pair, evidence });
  }
  return { removed: [...removed.values()], pending, matched, rounds, timedOut };
}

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
  inspectOverlays,
  isolate,
  mainVideo
};
