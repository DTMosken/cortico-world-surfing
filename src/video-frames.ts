import type { BrowserContext } from 'playwright';
import { captureFrames, type CapturedFrames } from './frame-capture.ts';
import { frameSheet } from './frame-sheet.ts';
import { ReadError, validatePublicUrl } from './network.ts';
import { isVideoFile, resolveVideo, videoSource, type FrameOptions, type VideoSource, type VideoTarget } from './video.ts';
import type { VideoCall, VideoCallContext } from './video-read.ts';
import type { Material } from './snapshots.ts';

function invalid(message: string) { return new ReadError('invalid_input', message); }
function seconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
const displaySec = (value: number) => Number(value.toFixed(6));

function frameOptions(args: Record<string, unknown>): FrameOptions {
  if (['part', 'sort', 'replyTo', 'cursor', 'pageRef'].some(key => args[key] !== undefined))
    throw invalid('frames 不接受 part、sort、replyTo、cursor 或 pageRef。');
  const { timesSec, endSec } = args;
  if (timesSec !== undefined) {
    if (args.startSec !== undefined || endSec !== undefined || args.count !== undefined)
      throw invalid('timesSec 不能与 startSec、endSec 或 count 同传。');
    if (!Array.isArray(timesSec) || timesSec.length < 1 || timesSec.length > 8
      || !timesSec.every((t, i) => seconds(t) && (!i || t > timesSec[i - 1])))
      throw invalid('timesSec 请填 1–8 个严格递增的非负有限秒数。');
    return { timesSec };
  }
  const { startSec = 0, count = 6 } = args;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 8)
    throw invalid('count 请填 1–8 的整数。');
  if (!seconds(startSec) || (endSec !== undefined && (!seconds(endSec) || endSec <= startSec)))
    throw invalid('起止秒数须为非负有限数，endSec 须大于 startSec。');
  return { startSec, endSec, count };
}

function targets(options: FrameOptions, duration: number) {
  if ('timesSec' in options) {
    const within = options.timesSec.filter(t => t < duration);
    if (!within.length) throw invalid(`时间点 ${options.timesSec[0]} 超出视频范围，请填 0 到 ${displaySec(duration)} 秒之间的值，不含 ${displaySec(duration)}。`);
    return within;
  }
  const { startSec, endSec = duration, count } = options;
  if (startSec >= duration) throw invalid(`起点已到片尾，视频时长为 ${displaySec(duration)} 秒。`);
  const step = (Math.min(endSec, duration) - startSec) / count;
  return Array.from({ length: count }, (_, i) => startSec + (i + 0.5) * step);
}

async function material(context: BrowserContext, key: string, target: VideoTarget | undefined, options: FrameOptions,
  capture: CapturedFrames, maxDimension: number): Promise<Material> {
  const { durationSec, frames, missed } = capture;
  const source = validatePublicUrl(capture.url);
  const title = target ? `${target.source.site} · ${target.id}` : source.hostname;
  const missing = missed.map(m => `${displaySec(m.targetSec)} 秒（${m.reason}）`);
  let range = '指定时间点', note = '';
  if ('timesSec' in options) {
    for (const t of options.timesSec) if (t >= durationSec) missing.push(`${t} 秒（超出视频范围）`);
  } else {
    const end = options.endSec ?? durationSec;
    range = `取样范围 ${options.startSec}–${displaySec(Math.min(end, durationSec))} 秒`;
    if (end > durationSec) note = `视频仅 ${displaySec(durationSec)} 秒，已取至片尾。`;
  }
  if (!frames.length) throw new ReadError('content_unavailable', `未取得视频画面。${missing.join('，')}`);
  const { bytes, grid } = await frameSheet(context, capture, maxDimension);
  const layout = frames.length === 1 ? '单帧' : `拼图（每格 ${grid.cell.width}×${grid.cell.height} 像素）`;
  const header = [
    `视频画面：${title}`,
    `${range}，时长 ${displaySec(durationSec)} 秒，${layout} ${frames.length}/${frames.length + missing.length} 帧。${note}`,
    '目标秒 → 呈现秒（按行从左至右）：' + frames.map(f => `${f.targetSec.toFixed(3)} → ${f.ptsSec.toFixed(3)}`).join('，'),
    ...(missing.length ? ['未取到：' + missing.join('，')] : []),
    '看细节：缩小 startSec/endSec，或用 timesSec 传一个时间点取单张。',
  ];
  return { kind: 'video', key, source: source.href, title, header, units: [], scope: {},
    image: { bytes, mime: 'image/jpeg', name: 'frames.jpg',
      fallbackText: `视频画面：${title}，呈现秒：${frames.map(f => f.ptsSec.toFixed(3)).join('、')}` } };
}

function checkSource(source?: VideoSource) {
  if (source?.frames === false) throw new ReadError('content_unavailable', '此来源暂不支持看画面。');
}

export function frameCall(input: string, args: Record<string, unknown>, { config, open }: VideoCallContext): VideoCall {
  const options = frameOptions(args);
  const known = videoSource(input);
  if (!known && !URL.canParse(input)) throw invalid('提供视频链接、分享短链或视频 ID。');
  checkSource(known);
  const key = 'video:' + JSON.stringify([input, 'frames', options]);
  return { key, async load(_position, operation) {
    const { maxImageDimension } = config.reading;
    const deadlineMs = Date.now() + config.network.requestTimeoutMs - 5000;
    try {
      const probe = { skipBody: isVideoFile };
      const { target, landed, response } = await resolveVideo(input, operation, probe);
      if (response) checkSource(target?.source);
      const url = target?.url ?? landed ?? input;
      let document = response;
      if (!document || (target && target.url !== document.url && !isVideoFile(document.headers))) {
        operation.useVisualLimit();
        document = await operation.get(url, probe);
      }
      return await open<Material>(url, operation)(entry => {
        if (entry.href !== url) checkSource(videoSource(entry.href));
        return { media: true, async collect(page) {
          const capture = await captureFrames(page, duration => targets(options, duration),
            { maxImageDimension, deadlineMs }, operation.signal);
          await page.close();
          return material(page.context(), key, target, options, capture, maxImageDimension);
        } };
      }, document);
    } catch (error) {
      if (error instanceof ReadError && error.kind === 'source_limit')
        throw new ReadError(error.kind, error.message + '可减少帧数或缩小范围。');
      throw error;
    }
  } };
}
