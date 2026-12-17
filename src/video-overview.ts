import { JSDOM } from 'jsdom';
import type { Page } from 'playwright';
import { ReadError, validatePublicUrl, type PublicResponse, type ReadOperation } from './network.ts';
import { documentText, limitRenderedHtml } from './page-reader.ts';
import { videoPage, type OpenVideo, type ResolvedVideo, type VideoOverview } from './video.ts';

/**
 * A rendered page is read after its load event once it has a JSON-LD or Open Graph title,
 * and pages that never get one are read this long after the load event.
 */
const settleAfterLoadMs = 5000;
/** A page that still has no title of any kind when `settleAfterLoadMs` ends is read at the latest this much later. */
const emptyTitleWaitMs = 15000;
const pollMs = 500;

function clean(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function seconds(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  const text = clean(value);
  if (!text) return;
  if (/^\d+(\.\d+)?$/.test(text)) return seconds(Number(text));
  const iso = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(text);
  if (!iso || text === 'P' || text.endsWith('T')) return;
  const [days, hours, minutes, secs] = iso.slice(1).map(part => Number(part ?? 0));
  return seconds(((days * 24 + hours) * 60 + minutes) * 60 + secs);
}

function authorName(value: unknown): string | undefined {
  if (Array.isArray(value)) return authorName(value[0]);
  if (value && typeof value === 'object') return clean((value as Record<string, unknown>).name);
  return clean(value);
}

function isVideo(value: Record<string, unknown>): boolean {
  const type = value['@type'];
  return type === 'VideoObject' || (Array.isArray(type) && type.includes('VideoObject'));
}

/** Top-level JSON-LD nodes, array items and `@graph` members; nested properties are not searched. */
function jsonLdVideo(document: Document): Record<string, unknown> | undefined {
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data: unknown;
    try { data = JSON.parse(script.textContent ?? ''); } catch { continue; }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap(node =>
      node && typeof node === 'object' && Array.isArray((node as Record<string, unknown>)['@graph'])
        ? [node, ...(node as Record<string, unknown[]>)['@graph']] : [node]);
    const found = nodes.find(node => node && typeof node === 'object' && isVideo(node as Record<string, unknown>));
    if (found) return found as Record<string, unknown>;
  }
}

/**
 * Takes each field from JSON-LD `VideoObject`, Open Graph, `meta[name=description]`, microdata, `<title>` and finally
 * `videoDurationSec`, in that order. `titled` reports a JSON-LD or Open Graph title.
 */
export function overviewFromHtml(html: string, videoDurationSec?: number): { overview: VideoOverview; titled: boolean } {
  const dom = new JSDOM(html);
  try {
    const document = dom.window.document;
    const video = jsonLdVideo(document);
    const meta = (selector: string) => clean(document.querySelector(selector)?.getAttribute('content'));
    // Microdata of a VideoObject item, or of no item when the page declares none.
    const scope = document.querySelector('[itemscope][itemtype$="/VideoObject"]');
    const own = (element: Element) => (element.parentElement?.closest('[itemscope]') ?? null) === scope;
    const item = (name: string) => [...document.querySelectorAll(`meta[itemprop="${name}"]`)].filter(own)
      .map(element => clean(element.getAttribute('content'))).find(Boolean);
    const author = [...document.querySelectorAll('[itemprop="author"]')].find(own);
    const ogTitle = meta('meta[property="og:title"]');
    const ogDuration = [...document.querySelectorAll('meta[property="og:video:duration"], meta[property="video:duration"]')]
      .map(element => seconds(element.getAttribute('content'))).find(Boolean);
    const videoMetadata = video || scope || /^video(?:\.|$)/i.test(meta('meta[property="og:type"]') ?? '') || ogDuration;
    const title = clean(video?.name) ?? ogTitle ?? item('name') ?? clean(document.querySelector('title')?.textContent);
    const authorText = authorName(video?.author) ?? clean(author?.querySelector('[itemprop="name"]')?.getAttribute('content'));
    const durationSec = seconds(video?.duration) ?? ogDuration ?? seconds(item('duration')) ?? seconds(videoDurationSec);
    const description = clean(video?.description) ?? meta('meta[property="og:description"]') ?? meta('meta[name="description"]') ?? item('description');
    const overview: VideoOverview = { ...(videoMetadata && { isVideo: true }), ...(title && { title }), ...(authorText && { author: authorText }),
      ...(durationSec && { durationSec }), ...(description && { description }) };
    return { overview, titled: !!(clean(video?.name) ?? ogTitle) };
  } finally { dom.window.close(); }
}

function navigating(error: unknown): boolean {
  return error instanceof Error && /Execution context was destroyed|page is navigating|navigation/i.test(error.message);
}

/**
 * In-page counterpart of the `titled` result of `overviewFromHtml`: the first JSON-LD `VideoObject` has a name, or
 * `og:title` is not empty. `named` also counts `<title>` and a microdata name that `overviewFromHtml` takes.
 * `loadedForMs` is the time since the current document's load event, -1 before it.
 */
function pageState() {
  // Runs in the page, so it defines no named helper functions.
  let video: Record<string, unknown> | undefined;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data: unknown;
    try { data = JSON.parse(script.textContent ?? ''); } catch { continue; }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap(node =>
      node && typeof node === 'object' && Array.isArray((node as Record<string, unknown>)['@graph'])
        ? [node, ...(node as Record<string, unknown[]>)['@graph']] : [node]);
    video = nodes.find(node => {
      const type = node && typeof node === 'object' ? (node as Record<string, unknown>)['@type'] : undefined;
      return type === 'VideoObject' || (Array.isArray(type) && type.includes('VideoObject'));
    }) as Record<string, unknown> | undefined;
    if (video) break;
  }
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const loadEnd = navigation?.loadEventEnd ?? 0;
  const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
  const titled = (typeof video?.name === 'string' && !!video.name.trim()) || !!ogTitle?.trim();
  const scope = document.querySelector('[itemscope][itemtype$="/VideoObject"]');
  return {
    titled,
    named: titled || !!document.title.trim() || [...document.querySelectorAll('meta[itemprop="name"]')]
      .some(item => (item.parentElement?.closest('[itemscope]') ?? null) === scope && !!item.getAttribute('content')?.trim()),
    loadedForMs: loadEnd > 0 ? performance.now() - loadEnd : -1,
    duration: [...document.querySelectorAll('video')].find(item => item.videoWidth > 0 && item.videoHeight > 0
      && Number.isFinite(item.duration) && item.duration > 0)?.duration,
  };
}

/**
 * Starts before navigation, so it first waits for the target document to replace `about:blank`.
 * The load time comes from the current document, so a reload or new document restarts the wait.
 */
async function renderedOverview(page: Page, maxBytes: number, settleMs: number, titleWaitMs: number): Promise<VideoOverview> {
  await page.waitForURL(url => url.protocol !== 'about:', { waitUntil: 'commit', timeout: 0 });
  for (;;) {
    try {
      const state = await page.evaluate(pageState);
      if (state.loadedForMs >= 0 && (state.titled
        || (state.loadedForMs >= settleMs && (state.named || state.loadedForMs >= settleMs + titleWaitMs))))
        return overviewFromHtml(limitRenderedHtml(await page.content(), maxBytes), state.duration).overview;
    } catch (error) { if (!navigating(error)) throw error; }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

/**
 * Reads the overview of `input`, registered or not; `resolved` is its result of `resolveVideo`.
 * A page whose HTML lacks a JSON-LD or Open Graph title is rendered with the screenshot limit; `maxBytes` limits the rendered HTML.
 * `settleMs` is the wait after the load event for a rendered page that has no such title; a page with no title at all
 * after it is read once one appears, or `titleWaitMs` later.
 */
export async function readOverview(input: string, operation: ReadOperation, open: OpenVideo<VideoOverview>, maxBytes: number,
  resolved: ResolvedVideo = {}, settleMs = settleAfterLoadMs, titleWaitMs = emptyTitleWaitMs): Promise<VideoOverview> {
  const { target } = resolved;
  const generic = async (document = resolved.response): Promise<VideoOverview> => {
    const url = validatePublicUrl(document?.url ?? target?.url ?? input);
    const response = document ?? await operation.get(url.href);
    if (response.status !== 200) throw new ReadError(response.status === 404 ? 'not_found' : 'access_denied', '网页未允许本次公开读取。');
    const type = response.headers['content-type']?.toLowerCase() ?? '';
    if (type && !type.includes('text/html') && !type.includes('application/xhtml+xml'))
      throw new ReadError('content_unavailable', '视频概览只读取网页链接。');
    const found = overviewFromHtml(documentText(response));
    if (found.titled) return found.overview;
    return open(entry => ({
      ignore: videoPage(entry, operation)?.ignore,
      async collect(page) {
        const overview = await renderedOverview(page, maxBytes, settleMs, titleWaitMs);
        const finalUrl = validatePublicUrl(page.url()).href;
        if (finalUrl !== entry.href) overview.renderedUrl = finalUrl;
        return overview;
      },
    }), response);
  };
  return target?.source.overview ? target.source.overview(target, operation, generic) : generic();
}
