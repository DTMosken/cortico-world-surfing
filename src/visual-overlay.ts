export interface VisualOverlay {
  tag: string; id: string; label: string; occurrence: number; paired: boolean; evidence: string;
}

interface Inspection {
  afterButton: boolean;
  target?: VisualOverlay;
  waitForContent: boolean;
  rounds?: number;
  remainingMs?: number;
}

// Runs in the page. Re-identify and remove in the same turn, without dispatching a control event.
export async function inspectOverlays({ afterButton, target, waitForContent, rounds = 3, remainingMs = Infinity }: Inspection) {
  const cutoff = performance.now() + remainingMs;
  const area = (r: DOMRect) => Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left))
    * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top)) / (innerWidth * innerHeight);
  function visible(el: Element, includeEarlier = false) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    if (!area(rect) && !(includeEarlier && rect.bottom <= 0 && document.scrollingElement!.scrollTop > 0)) return false;
    for (let box: Element | null = el; box && box !== document.body; box = box.parentElement) {
      const r = box.getBoundingClientRect();
      if ((r.width <= 2 || r.height <= 2) && (box === el || getComputedStyle(box).overflow !== 'visible')) return false;
    }
    return true;
  }
  const text = (el: HTMLElement) => el.innerText.trim().replace(/\s+/g, ' ');
  // innerText includes fully transparent and off-screen login options.
  function visibleText(el: HTMLElement) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const parts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue?.trim() || !visible(node.parentElement!)) continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 2 && r.height > 2 && area(r) > 0) parts.push(node.nodeValue);
    }
    return parts.join(' ').trim().replace(/\s+/g, ' ');
  }
  // A translucent element can still have an opaque background, as on a login page.
  const alpha = (s: CSSStyleDeclaration) =>
    Number(s.backgroundColor.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)$/)?.[1] ?? 1);
  const dim = (a: number) => a > 0 && a < 1;

  // Grid points can miss short text or a single button. Skip the entire proposed removal
  // and look for independent rendered text or media, including earlier screens after scrolling.
  function hasContent(root: Element, el: Element, pair?: Element) {
    if (root === el) return false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
      if (node === el || node === pair) return NodeFilter.FILTER_REJECT;
      if (node instanceof Element) return node.matches('img,video,canvas,svg,iframe')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    });
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node instanceof Element ? node : node.parentElement!;
      if (!visible(owner, true)) continue;
      range.selectNode(node);
      const r = range.getBoundingClientRect();
      if (r.width > 2 && r.height > 2 && r.right > 0 && r.left < innerWidth && r.top < innerHeight &&
        (r.bottom > 0 || document.scrollingElement!.scrollTop > 0)) return true;
    }
    return false;
  }

  // A portal may also own hidden drawers or content outside its scroll window.
  function hasOtherContent(parent: Element, panel: Element, pair?: Element) {
    const walker = document.createTreeWalker(parent, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
      if (node === panel || node === pair) return NodeFilter.FILTER_REJECT;
      const content = node instanceof Element
        ? node.shadowRoot || node.matches('img,video,canvas,svg,iframe,input,textarea,select,button') ||
          getComputedStyle(node).backgroundImage !== 'none'
        : node.nodeValue?.trim();
      return content ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    });
    return !!walker.nextNode();
  }

  function curtain(el: Element | null): el is HTMLElement {
    if (!(el instanceof HTMLElement) || el.childElementCount || !visible(el) || text(el) ||
      el.matches('img,video,canvas,iframe,input,button')) return false;
    const s = getComputedStyle(el);
    return /^(fixed|absolute)$/.test(s.position) && dim(alpha(s)) && s.backgroundImage === 'none'
      && area(el.getBoundingClientRect()) === 1;
  }

  function backdrop(el: HTMLElement) {
    const siblings = [el.previousElementSibling, el.nextElementSibling].filter(curtain);
    if (siblings.length === 1) return siblings[0];
  }

  function scan() {
    const hits = new Map<Element, number>();
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      let node = document.elementFromPoint(innerWidth * (i + .5) / 5, innerHeight * (j + .5) / 5);
      for (; node; node = node.parentElement) hits.set(node, (hits.get(node) ?? 0) + 1);
    }
    const layers: { el: HTMLElement; pair?: HTMLElement; panel?: HTMLElement; veil: boolean; auto: boolean; label: string; evidence: string }[] = [];
    for (const [el, hit] of hits) {
      if (hit < 10 || !(el instanceof HTMLElement) || !visible(el)) continue;
      const s = getComputedStyle(el);
      if (s.position !== 'fixed' && s.position !== 'absolute') continue;
      const modal = el.matches('dialog:modal');
      const cover = modal ? 1 : area(el.getBoundingClientRect());
      if (cover < .6) continue;
      const shown = (q: string) => [...el.querySelectorAll<HTMLElement>(q)].filter(node => visible(node));
      if (el.matches('video,img,canvas,iframe') || shown('video').length ||
        shown('img,canvas,svg,iframe').some(media => area(media.getBoundingClientRect()) >= .12)) continue;
      const a = alpha(modal ? getComputedStyle(el, '::backdrop') : s);
      const child = a === 0 && cover >= .8 && [...el.children].find(curtain);
      let panel: HTMLElement | undefined;
      if (child) {
        const panels = [...el.children].filter(node => node !== child && visible(node));
        if (panels.length !== 1 || hasContent(el, panels[0], child)) continue;
        if (hasOtherContent(el, panels[0], child)) {
          if (!(panels[0] instanceof HTMLElement)) continue;
          panel = panels[0];
        }
      }
      const pair = !child && a === 0 && cover >= .8 ? backdrop(el) : undefined;
      if (!hasContent(document.body, el, pair)) continue;
      const veil = dim(a) || !!pair || !!child;
      const label = visibleText(el);
      if (label.length >= 300 || shown('p').some(p => visibleText(p).length >= 120)) continue;
      const login = label.match(/登录|登錄|登入|\b(?:log|sign)\s*in\b/gi)?.length ?? 0;
      const pwd = shown('input[type=password]').length > 0;
      const guide = /\bscroll\b|arrow keys|滚动|滑动|方向键/i.test(label);
      if (!veil && !login && !pwd && !guide && !el.matches('dialog,[role=dialog],[aria-modal=true]')) continue;
      const agreement = /用户协议|隱私|隐私|terms of (use|service)|privacy/i.test(label);
      const method = /扫码登录|验证码登录|密码登录|手机号|使用.{1,16}账号登录|sign in with|log in with/i.test(label);
      const checkbox = shown('input[type=checkbox],[role=checkbox]').length > 0;
      const auth = login > 0 && (pwd || (agreement && (method || checkbox || login >= 2)));
      const tutorial = guide && shown('button,[role=button],input[type=button]').some(b =>
        /^(got it|知道了)$/i.test(b.getAttribute('aria-label')?.trim() || (b instanceof HTMLInputElement ? b.value : visibleText(b))));
      const consent = /cookies?|consent|同意全部|全部接受|接受所有|同意追踪|同意追蹤/i.test(label);
      const shadow = el.shadowRoot || [...el.querySelectorAll('*')].some(node => node.shadowRoot && visible(node));
      const auto = !afterButton && cover >= .8 && label.length <= 240 && veil && !consent && !shadow && (auth || tutorial);
      const square = shown('img,canvas').some(img => {
        const { width, height } = img.getBoundingClientRect();
        return width >= 64 && Math.abs(width / height - 1) < .1;
      });
      const clues = [consent ? '同意提示' : auth ? '登录框' : tutorial ? '操作提示' : '遮挡层', '覆盖' + Math.round(cover * 100) + '%',
        pair ? '含相邻幕' : veil && '半透明幕', pwd && '密码框', square && '方图'].filter(Boolean);
      const evidence = clues.join('，') + '：' + ([...label].slice(0, 240).join('') || '无可见文字');
      layers.push({ el, pair: panel && child || pair, panel, veil, auto, label, evidence });
    }
    // Prefer the outer veil only when it contains this panel and no independent content.
    const groups = layers.filter(layer => !layers.some(other => other !== layer && other.veil &&
      layer.el.contains(other.el) && (!layer.veil || (!curtain(other.el) && hasContent(layer.el, other.el, other.pair)))));
    const result = groups.filter(layer => !groups.some(other => other !== layer && other.veil && other.el.contains(layer.el)));
    for (const layer of result) {
      if (layer.panel) {
        layer.el = layer.panel;
        continue;
      }
      while (layer.veil && layer.el.parentElement && layer.el.parentElement !== document.body) {
        const parent = layer.el.parentElement;
        const style = getComputedStyle(parent);
        if (!/^(fixed|absolute)$/.test(style.position) || alpha(style) !== 0 ||
          area(parent.getBoundingClientRect()) < .8 || hasOtherContent(parent, layer.el, layer.pair)) break;
        layer.el = parent;
        layer.pair = undefined;
      }
    }
    return result.sort((a, b) => a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }

  let timedOut = false;
  const frame = () => new Promise<void>(resolve => {
    const remaining = cutoff - performance.now();
    if (remaining <= 0) { timedOut = true; resolve(); return; }
    const timer = Number.isFinite(remaining) ? setTimeout(() => { timedOut = true; resolve(); }, remaining) : undefined;
    requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
  });
  let layers = scan();
  if (waitForContent && layers.some(layer => !layer.label)) {
    let stableSince = performance.now();
    const deadline = stableSince + 2000;
    while (!timedOut && layers.length && !layers.some(layer => layer.auto) && performance.now() - stableSince < 800 && performance.now() < deadline) {
      await frame();
      const next = scan();
      if (next.length !== layers.length || next.some((layer, i) => layer.evidence !== layers[i].evidence))
        stableSince = performance.now();
      layers = next;
    }
  }
  type Layer = typeof layers[number];
  const key = (layer: Layer) => JSON.stringify([layer.el.localName, layer.label]);
  const removed = new Map<string, string>();
  function remove(layer: Layer) {
    removed.set(key(layer), (target ? '指定移除遮挡层：' : '已移除遮挡层：') + layer.evidence);
    Element.prototype.remove.call(layer.el);
    if (layer.pair) Element.prototype.remove.call(layer.pair);
  }
  async function rescan() {
    await frame(); await frame();
    layers = scan();
    for (const layer of layers) removed.delete(key(layer));
  }
  while (!target && rounds > 0 && layers.some(layer => layer.auto)) {
    for (const layer of layers) if (layer.auto) remove(layer);
    rounds--;
    await rescan();
  }
  const pending: VisualOverlay[] = [];
  let matched = false;
  for (const layer of layers) {
    const { el, pair, auto, label, evidence } = layer;
    const same = (o: VisualOverlay) => o.tag === el.localName && o.id === el.id && o.label === label && o.paired === !!pair;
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
