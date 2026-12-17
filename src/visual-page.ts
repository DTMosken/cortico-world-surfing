import type { Page, ElementHandle, Request } from 'playwright';
import { ReadError, waitWithSignal } from './network.ts';
import { inspectOverlays, type VisualOverlay } from '../dist/page-functions.mjs';

export interface VisualButton { tag: string; id: string; label: string; occurrence?: number }
export type VisualStep = { page: number; current?: boolean } & ({ button: VisualButton } | { overlay: VisualOverlay });
export interface VisualState {
  entry: string; steps: VisualStep[]; buttons: VisualButton[]; overlays: VisualOverlay[]; page: number; current: boolean;
}

async function scrollArea(page: Page) {
  return page.evaluateHandle(() => {
    const doc = document.scrollingElement!;
    let best = doc;
    let area = innerWidth * Math.min(innerHeight, Math.max(0, doc.scrollHeight - innerHeight));
    for (const el of document.querySelectorAll('*')) {
      if (el === doc || el.clientHeight < 1 || el.scrollHeight <= el.clientHeight + 1 ||
        !/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) continue;
      const r = el.getBoundingClientRect();
      const visible = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left))
        * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
      const score = visible * Math.min(1, (el.scrollHeight - el.clientHeight) / el.clientHeight);
      if (score > area) { best = el; area = score; }
    }
    return best;
  });
}

// All waits in a read share the same cutoff, including replays of earlier steps.
export function renderWait(deadline = Infinity) {
  const remaining = () => Math.max(0, deadline - performance.now());
  const cutoff = Number.isFinite(deadline) ? AbortSignal.timeout(Math.ceil(remaining())) : undefined;
  return {
    loading: false,
    remaining,
    async wait(action: () => Promise<unknown>) {
      if (!cutoff) { await action(); return; }
      if (cutoff.aborted || !remaining()) { this.loading = true; return; }
      try { await waitWithSignal(action(), cutoff); }
      catch (error) {
        if (error !== cutoff.reason) throw error;
        this.loading = true;
      }
    },
  };
}

// A previous navigation can stay marked idle while a button's fetch is in flight.
function watchRendering(page: Page, budget: ReturnType<typeof renderWait>) {
  const pending = new Set<Request>();
  let revision = 0;
  page.on('request', request => { pending.add(request); revision++; });
  const finish = (request: Request) => { pending.delete(request); revision++; };
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
  return async (afterClick = false) => {
    // Playwright restarts the predicate in the new document if a click navigates between frames.
    await budget.wait(async () => {
      const painted = await page.waitForFunction(() => new Promise<boolean>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))), undefined, { timeout: 0 });
      await painted.dispose();
    });
    let previous: number;
    do {
      previous = revision;
      await budget.wait(() => page.waitForTimeout(afterClick ? 750 : 200));
      if (budget.loading) return;
    } while (pending.size || previous !== revision || (afterClick && await page.evaluate(() =>
      document.getAnimations().some(animation => animation.playState === 'running' &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime))).catch(documentReplaced)));
  };
}

function documentReplaced(error: unknown) {
  if (error instanceof Error && /Execution context was destroyed|Inspected target navigated/.test(error.message)) return true;
  throw error;
}

async function screenPosition(area: ElementHandle<Element>) {
  return area.evaluate(el => {
    const height = el === document.scrollingElement ? innerHeight : el.clientHeight;
    return { height, pages: Math.max(1, Math.ceil(el.scrollHeight / height)), y: Math.round(el.scrollTop) };
  });
}

async function position(page: Page, number: number, settle: () => Promise<void>, budget: ReturnType<typeof renderWait>) {
  const area = await scrollArea(page);
  try {
    await area.evaluate(el => el.scrollTo({top: 0, behavior: 'instant'}));
    let pos = await screenPosition(area);
    for (let current = 2; current <= number; current++) {
      if (current > pos.pages) throw new ReadError('invalid_input', `网页共 ${pos.pages} 屏，请提供范围内的 page。`);
      const before = await area.evaluate(el => el.scrollHeight);
      await area.evaluate((el, top) => el.scrollTo({ top, behavior: 'instant' }), (current - 1) * pos.height);
      await settle();
      if (current === pos.pages) {
        await budget.wait(() => page.waitForFunction(({ el, before }) => el.scrollHeight > before, { el: area, before }, {timeout: 750})
          .catch(error => { if (error.name !== 'TimeoutError') throw error; }));
        const top = (current - 1) * pos.height;
        if (await area.evaluate((el, top) => el.scrollTop < top && el.scrollHeight > el.scrollTop + el.clientHeight + 1, top)) {
          await area.evaluate((el, top) => el.scrollTo({top, behavior: 'instant'}), top);
          await settle();
        }
      }
      pos = await screenPosition(area);
    }
    return pos;
  } finally { await area.dispose(); }
}

function inspectButtons(target: VisualButton | null) {
  const counts = new Map<string, number>();
  const buttons: VisualButton[] = [];
  for (const el of document.querySelectorAll('button,[role="button"],input[type="button"],[onclick],a[href="#"]')) {
    const anchor = el.closest('a[href]');
    if (anchor && anchor.getAttribute('href') !== '#' && !anchor.getAttribute('href')?.startsWith('javascript:')) continue;
    if (el.closest('form,[inert],[aria-disabled="true"]') || el.matches(':disabled,[form]')) continue;
    const rect = el.getBoundingClientRect();
    const x = (Math.max(0,rect.left) + Math.min(innerWidth,rect.right))/2;
    const y = (Math.max(0,rect.top) + Math.min(innerHeight,rect.bottom))/2;
    const hit = document.elementFromPoint(x,y);
    if (!hit || !el.contains(hit) || !rect.width || !rect.height) continue;
    const label = (el.getAttribute('aria-label') || el.getAttribute('title') ||
      (el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText) || '').trim().replace(/\s+/g, ' ');
    if (!label || label.length > 160) continue;
    const button = {tag: el.localName, id: el.id, label};
    const key = JSON.stringify([button.tag, button.id, button.label]);
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    if (target && key === JSON.stringify([target.tag, target.id, target.label]) && occurrence === (target.occurrence ?? 1)) return el;
    buttons.push(occurrence === 1 ? button : {...button, occurrence});
  }
  return target ? null : buttons;
}

async function screenshot(page: Page, loading: boolean) {
  if (!loading || await page.evaluate(() => document.fonts.status === 'loaded'))
    return page.screenshot({ type: 'png', timeout: 0 });

  // Playwright waits for document.fonts.ready even after the render deadline.
  const session = await page.context().newCDPSession(page);
  try {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
    return Buffer.from(data, 'base64');
  } finally { await session.detach(); }
}

export async function captureScreen(page: Page, number: number, steps: VisualStep[], afterClick: boolean, contentReady = false,
  budget = renderWait()) {
  const settle = watchRendering(page, budget);
  if (!contentReady) await settle();
  const removed: string[] = [];
  let afterButton = false;
  let waitForContent = true;
  let rounds = 3;
  async function overlays(target?: VisualOverlay) {
    const result = await page.evaluate(inspectOverlays, { afterButton, target, waitForContent, rounds, remainingMs: budget.remaining() });
    rounds = result.rounds;
    if (target && !result.matched) throw new ReadError('content_unavailable', '网页遮挡层已变化，请重新查看该屏。');
    removed.push(...result.removed);
    if (result.removed.length) await settle();
    if (result.timedOut) budget.loading = true;
    waitForContent = !result.pending.some(layer => !layer.label);
    return result.pending;
  }
  for (const step of steps) {
    await overlays();
    if (!step.current) {
      await position(page, step.page, settle, budget);
      await overlays();
    }
    if ('overlay' in step) {
      await overlays(step.overlay);
      continue;
    }
    const handle = await page.evaluateHandle(inspectButtons, step.button);
    try {
      const el = handle.asElement();
      if (!el) throw new ReadError('content_unavailable', '网页按钮已变化，请重新查看该屏。');
      const animations = await el.evaluateHandle(el => {
        const paused: Animation[] = [];
        for (let ancestor: Element | null = el; ancestor; ancestor = ancestor.parentElement) {
          for (const animation of ancestor.getAnimations()) {
            if (animation.playState !== 'running' || animation.effect?.getComputedTiming().endTime !== Infinity) continue;
            animation.pause();
            paused.push(animation);
          }
        }
        return paused;
      });
      try { await el.click({ timeout: 3000 }); }
      finally {
        // A navigation discards the old document and its paused animations.
        await animations.evaluate(paused => paused.forEach(animation => {
          if (animation.playState === 'paused') animation.play();
        })).catch(documentReplaced);
        await animations.dispose();
      }
      afterButton = true;
      await settle(true);
    } finally { await handle.dispose(); }
  }
  let screen = number;
  let pos;
  await overlays();
  if (afterClick) {
    const area = await scrollArea(page);
    try { pos = await screenPosition(area); }
    finally { await area.dispose(); }
    screen = Math.min(pos.pages, Math.ceil(pos.y / pos.height) + 1);
  } else {
    pos = await position(page, number, settle, budget);
  }
  const pending = await overlays();
  const buttons = await page.evaluate(inspectButtons, null) as VisualButton[];
  return { page: screen, pages: pos.pages, y: pos.y, current: afterClick, buttons, removed, overlays: pending, loading: budget.loading, title: await page.title(),
    bytes: await screenshot(page, budget.loading) };
}
