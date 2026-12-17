import type { SurfingConfigSection } from './config.ts';
import { ReadError, validatePublicUrl, type PublicResponse, type ReadOperation } from './network.ts';
import type { Material } from './snapshots.ts';
import { resolveVideo, textSites, videoSource, videoTextModes, type OpenVideo, type ResolvedVideo, type VideoOverview, type VideoReadOptions,
  type VideoSource, type VideoTarget, type VideoTextMode, videoSites } from './video.ts';
import { readOverview } from './video-overview.ts';
import { frameCall } from './video-frames.ts';

/**
 * One tool call: `key` binds its cursors, `load` reads from the start or from a position of the `nextBatch` of an earlier
 * material, whose `source` it then gets.
 */
export interface VideoCall {
  key: string;
  load(position: number | undefined, operation: ReadOperation, source?: string): Promise<Material>;
}
export interface VideoCallContext {
  config: SurfingConfigSection;
  /** Browser opener for `url`. */
  open<T>(url: string, operation: ReadOperation): OpenVideo<T>;
  /** First screen of `url` as `surfing_read_page` reads it with `mode: visual`, from `document` when it was already fetched. */
  screenshot(url: string, operation: ReadOperation, document?: PublicResponse): Promise<Material>;
}

const textModes = Object.keys(videoTextModes) as VideoTextMode[];
type VideoMode = 'overview' | VideoTextMode | 'frames';
const modes: readonly VideoMode[] = ['overview', ...textModes, 'frames'];
const label = (mode: VideoTextMode) => videoTextModes[mode].label;

/** `a、b和c`, with `last` before the last item. */
function series(items: readonly string[], last: string): string {
  return items.length > 1 ? `${items.slice(0, -1).join('、')}${last}${items.at(-1)}` : items.join('');
}

/** `mode` parameter of `surfing_read_video`. */
export const videoModeParameter = { type: 'string', enum: modes,
  description: `overview 概览（默认），${textModes.map(mode => `${mode} ${label(mode)}`).join('，')}，frames 看画面。` };
export const videoToolDescription = `读取视频。登记站点为${videoSites.join('、')}，其他链接按落地网址识别。`
  + '默认 overview 按可用性返回标题、作者、时长、简介、分P和可读取清单；清单列出来源支持的读取，不保证该视频有字幕。'
  + `${series(textModes.map(label), '和')}按清单传 mode 读取。`
  + textModes.map(mode => {
    const screenshot = videoTextModes[mode].screenshot;
    return `${mode} 读${textSites(mode).join('、')}的${label(mode)}原文${screenshot ? '；' + screenshot.tool : '。'}`;
  }).join('')
  + 'frames 尝试看点播视频画面，返回单帧或按时间排列的拼图。分P用链接中的 p，不传 part、sort、replyTo 或 cursor。'
  + '概览、字幕和文字评论沿用原参数加 cursor 续读。';

/** Additional modes available after the overview. */
function readableModes(source: VideoSource | undefined, isVideo = false): (VideoTextMode | 'frames')[] {
  const result: (VideoTextMode | 'frames')[] = textModes.filter(mode => source?.texts?.[mode] || videoTextModes[mode].screenshot);
  if ((source || isVideo) && source?.frames !== false) result.push('frames');
  return result;
}

function invalid(message: string): ReadError { return new ReadError('invalid_input', message); }

function options(args: Record<string, unknown>): VideoReadOptions {
  const result: VideoReadOptions = {};
  if (args.part !== undefined) {
    if (typeof args.part !== 'number' || !Number.isSafeInteger(args.part) || args.part < 1) throw invalid('part 是从 1 开始的分P序号。');
    result.part = args.part;
  }
  if (args.sort !== undefined) {
    if (args.sort !== 'hot' && args.sort !== 'time') throw invalid('sort 为 hot 或 time。');
    result.sort = args.sort;
  }
  if (args.replyTo !== undefined) {
    if (typeof args.replyTo !== 'string' || !/^[1-9][0-9]{0,19}$/.test(args.replyTo)) throw invalid('replyTo 填评论回执中的评论 ID 字符串。');
    result.replyTo = args.replyTo;
  }
  return result;
}

/**
 * `surfing_read_video`. The key is computed from the arguments alone, so a cursor reads cached text without requests.
 * A short or unregistered link gets its source from its final URL, so its reader or screenshot is chosen after the first request.
 */
export function readVideo(args: Record<string, unknown>, context: VideoCallContext): VideoCall {
  if (typeof args.video !== 'string' || !args.video.trim()) throw invalid('提供视频链接、分享短链或视频 ID。');
  const input = args.video.trim();
  const mode = (args.mode ?? 'overview') as VideoMode;
  if (!modes.includes(mode)) throw invalid(`mode 为 ${series(modes, ' 或 ')}。`);
  if (mode === 'frames') return frameCall(input, args, context);
  if (['startSec', 'endSec', 'timesSec', 'count'].some(name => args[name] !== undefined))
    throw invalid('startSec、endSec、timesSec、count 仅用于 frames。');
  const chosen = options(args);
  const given = Object.keys(chosen) as (keyof VideoReadOptions)[];
  const key = 'video:' + JSON.stringify([URL.canParse(input) ? validatePublicUrl(input).href : input, mode,
    chosen.part ?? null, chosen.sort ?? null, chosen.replyTo ?? null]);
  if (mode === 'overview' && given.length) throw invalid(`overview 不接受 ${given.join('、')}。`);
  const known = videoSource(input);
  const fallback = mode === 'overview' ? undefined : videoTextModes[mode].screenshot;
  const screenshotError = (names: string[]) => invalid(
    `${label(mode as VideoTextMode)}截图不接受 ${names.join('、')}；翻屏、点按钮或续读文字用 surfing_read_page 和回执中的 pageRef。`);
  const screenshot = async (resolved: ResolvedVideo, operation: ReadOperation): Promise<Material> => {
    // A pageRef replays the page the short link led to the first time.
    const material = await context.screenshot(resolved.target?.url ?? resolved.landed ?? input, operation,
      resolved.target ? undefined : resolved.response);
    const note = fallback!.note;
    return { ...material, key, units: [{ kind: 'text', text: material.units.length ? note + '\n\n' : note }, ...material.units] };
  };
  if (mode !== 'overview' && fallback) {
    if (known && !known.texts?.[mode]) {
      const named = [...given, ...(args.cursor !== undefined ? ['cursor'] : [])];
      if (named.length) throw screenshotError(named);
      return { key, load: async (_position, operation) => screenshot(await resolveVideo(input, operation), operation) };
    }
    if (!known) {
      if (!URL.canParse(input)) throw invalid(`${mode} 需要视频链接。`);
      // An option that no text reader of this mode accepts is rejected whatever the link resolves to.
      if (given.some(name => !textSites(mode, name).length)) throw screenshotError(given);
    }
  }
  return { key, async load(position, operation, source) {
    // A next batch reads the video of the earlier material, even when a share link now leads elsewhere.
    const resolved = await resolveVideo(position !== undefined && source ? source : input, operation);
    const target = resolved.target;
    if (target?.page && chosen.part && target.page !== chosen.part) throw invalid('链接中的 p 与 part 指向不同分P。');
    if (mode === 'overview')
      return overviewMaterial(input, resolved, key, operation, context.open(input, operation), context.config.network.maxDownloadBytes);
    const reader = target?.source.texts?.[mode];
    if (!reader && fallback) {
      if (given.length) throw screenshotError(given);
      return screenshot(resolved, operation);
    }
    if (!target || !reader) {
      if (target) throw invalid(`${target.source.site}支持的 mode：${['overview', ...readableModes(target.source)].join('、')}。`);
      throw invalid(`${mode} 需要${textSites(mode).join('或')}的视频链接或 ID。`);
    }
    const unsupported = given.filter(name => !reader.options.includes(name));
    if (unsupported.length) throw invalid(`${target.source.site}的 ${mode} ${reader.options.length
      ? `只接受 ${reader.options.join('、')}，` : ''}不接受 ${unsupported.join('、')}。`);
    const material = await reader.read(target, { ...chosen, part: chosen.part ?? target.page }, position,
      { operation, config: context.config, open: context.open(target.url, operation) });
    return { ...material, key };
  } };
}

function clock(seconds: number): string {
  const total = Math.round(seconds);
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  const pad = (value: number) => String(value).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Actions listed in an overview: the modes `surfing_read_video` reads, then a screenshot of the page. */
function actions(target: VideoTarget | undefined, overview: VideoOverview): string[] {
  return [...readableModes(target?.source, overview.isVideo).map(mode => {
    if (mode === 'frames') return '- 画面（尝试）：surfing_read_video，mode: frames';
    const reader = target?.source.texts?.[mode];
    return `- ${label(mode)}（${reader ? '文字' : '截图'}）：surfing_read_video，mode: ${mode}`
      + (reader?.options.includes('part') && overview.parts?.length ? '，part 选分P' : '');
  }), '- 页面截图：surfing_read_page，mode: visual'];
}

/** Overview receipt of a video link; `resolved` is the result of `resolveVideo` for `input`. */
export async function overviewMaterial(input: string, resolved: ResolvedVideo, key: string, operation: ReadOperation,
  open: OpenVideo<VideoOverview>, maxBytes: number): Promise<Material> {
  const overview = await readOverview(input, operation, open, maxBytes, resolved);
  const target = resolved.target;
  const link = target?.url ?? validatePublicUrl(resolved.response?.url ?? input).href;
  const site = target?.source.site ?? new URL(link).hostname;
  const head = [
    ...(overview.title ? [`${target || overview.isVideo ? '视频' : '标题'}：${overview.title}`] : []),
    [site, ...(overview.author ? [`作者：${overview.author}`] : []),
      ...(overview.durationSec ? [`时长：${clock(overview.durationSec)}`] : [])].join('；'),
    `链接：${overview.renderedUrl ?? link}`,
  ].join('\n');
  const sections = [`${head}\n\n可读取：\n${actions(target, overview).join('\n')}`,
    ...(overview.description ? [`简介：\n${overview.description}`] : []),
    ...(overview.parts?.length ? [`分P（${overview.parts.length}）：\n` + overview.parts.map(part =>
      `P${part.page} ${part.title}${part.durationSec ? `（${clock(part.durationSec)}）` : ''}`).join('\n')] : [])];
  return { kind: 'video', key, source: link, title: overview.title ?? site, scope: {}, header: [],
    units: sections.map((text, index) => ({ kind: 'text', text: index < sections.length - 1 ? text + '\n\n' : text })) };
}
