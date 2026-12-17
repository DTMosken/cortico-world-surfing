import { errors, type CDPSession, type JSHandle, type Page } from 'playwright';
import { ReadError, waitWithSignal } from './network.ts';
import { matchVideo } from './video.ts';
import { mainVideo, isolate } from '../dist/page-functions.mjs';

export interface CaptureOptions {
  maxImageDimension: number;
  /** Absolute Date.now() cutoff, already excluding time reserved for composition. */
  deadlineMs: number;
}

export interface CapturedFrames {
  url: string; durationSec: number; width: number; height: number;
  frames: { targetSec: number; ptsSec: number; image: Buffer }[];
  missed: { targetSec: number; reason: string }[];
}

const leftVideo = () => new ReadError('content_unavailable', '已离开原视频，无法继续取帧。');
const timeout = () => new ReadError('timeout', '读取已取消或超时。');

async function capturePoint(player: JSHandle<Awaited<ReturnType<typeof isolate>>>, session: CDPSession,
  targetSec: number, previous: number | undefined, stop: AbortSignal) {
  const frame = await waitWithSignal(player.evaluate((p, {targetSec, previous}) =>
    p.seek(targetSec, previous), {targetSec, previous}), stop);
  if ('left' in frame && frame.left) throw leftVideo();
  if (frame.reason) return { targetSec, reason: frame.reason };
  const { ptsSec, clip } = frame;
  if (ptsSec === undefined || Math.abs(ptsSec - targetSec) >= 0.25 || ptsSec === previous)
    return { targetSec, reason: '未取得新画面' };
  const shot = await waitWithSignal(session.send('Page.captureScreenshot', { format: 'png', clip }), stop);
  const after = await waitWithSignal(player.evaluate(p => p.measure()), stop);
  if (after.left) throw leftVideo();
  if (after.ptsSec !== ptsSec || after.clip?.x !== clip.x || after.clip.y !== clip.y)
    return { targetSec, reason: after.reason ?? '截图时画面已变化' };
  return { targetSec, ptsSec, image: Buffer.from(shot.data, 'base64') };
}

export async function captureFrames(page: Page, targetsForDuration: (durationSec: number) => number[],
  options: CaptureOptions, signal: AbortSignal): Promise<CapturedFrames> {
  const remaining = options.deadlineMs - Date.now();
  signal.throwIfAborted();
  if (remaining <= 0) throw timeout();
  const cutoff = AbortSignal.timeout(remaining);
  const budget = AbortSignal.any([signal, cutoff]);
  await waitWithSignal(page.waitForURL(url => url.protocol !== 'about:', { waitUntil: 'commit', timeout: 0 }), budget);
  const original = matchVideo(page.url());
  const checkVideo = () => {
    if (!original) return;
    const current = matchVideo(page.url());
    if (current?.source !== original.source || current.id !== original.id || (current.page ?? 1) !== (original.page ?? 1))
      throw leftVideo();
  };
  const session = await page.context().newCDPSession(page);
  try {
    // A seek awaiting an animation frame can remain pending when its document is replaced.
    let document = new AbortController();
    session.on('Page.frameNavigated', ({ frame }) => {
      if (!frame.parentId) {
        document.abort();
        document = new AbortController();
      }
    });
    await session.send('Page.enable');
    for (;;) {
      checkVideo();
      const current = document.signal;
      const stop = AbortSignal.any([budget, current]);
      try {
        const video = await waitWithSignal(page.waitForFunction(mainVideo, {}, { polling: 100, timeout: 40000 }), stop);
        checkVideo();
        const element = video.asElement();
        if (!element) throw new ReadError('content_unavailable', '未找到可播放的视频画面。');
        const player = await waitWithSignal(element.evaluateHandle(isolate, options.maxImageDimension), stop);
        const info = await waitWithSignal(player.evaluate(p => p.info), stop);
        if (info.durationSec === Infinity) throw new ReadError('content_unavailable', '直播暂不支持看画面。');
        if (!(info.durationSec > 0)) throw new ReadError('content_unavailable', '未取得视频时长，无法定位。');
        const targets = targetsForDuration(info.durationSec);
        const frames: CapturedFrames['frames'] = [], missed: CapturedFrames['missed'] = [];
        for (const [index, targetSec] of targets.entries()) {
          checkVideo();
          try {
            stop.throwIfAborted();
            const result = await capturePoint(player, session, targetSec, frames.at(-1)?.ptsSec, stop);
            if (result.reason !== undefined) missed.push(result);
            else frames.push(result);
          } catch (error) {
            signal.throwIfAborted();
            if (error !== cutoff.reason) throw error;
            if (!frames.length) throw timeout();
            for (const targetSec of targets.slice(index)) missed.push({ targetSec, reason: '时间不足' });
            break;
          }
        }
        checkVideo();
        return { url: page.url(), ...info, frames, missed };
      } catch (error) {
        signal.throwIfAborted();
        if (cutoff.aborted) throw timeout();
        if (current.aborted) continue;
        if (error instanceof errors.TimeoutError) throw new ReadError('content_unavailable', '未找到可播放的视频画面。');
        // A permitted reload invalidates the handle. Never mix frames from two documents.
        if (!(error instanceof Error && /Execution context was destroyed|Inspected target navigated/.test(error.message))) throw error;
      }
    }
  } finally {
    await session.detach().catch(() => {});
  }
}
