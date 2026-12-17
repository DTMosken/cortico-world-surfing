import { biliVideo } from './bili-video.ts';
import type { SurfingConfigSection } from './config.ts';
import { validatePublicUrl, type GetOptions, type PublicResponse, type ReadOperation } from './network.ts';
import type { CollectHooks, PageHooks } from './page-reader.ts';
import type { Material } from './snapshots.ts';
import { douyinVideo, tiktokVideo } from './short-video-comments.ts';
import { youtubeVideo } from './youtube-comments.ts';

export interface VideoMatch {
  id: string;
  url: string;
  /** Bilibili part number from `?p=`. */
  page?: number;
}
export interface VideoTarget extends VideoMatch { source: VideoSource }
export interface VideoSource {
  readonly site: string;
  readonly frames?: false;
  match(url: URL): VideoMatch | undefined;
  /** Matches a bare ID that is not a URL. */
  matchId?(text: string): VideoMatch | undefined;
  /** Short link hosts and the hosts their redirects may reach. */
  readonly shortLinks?: { readonly hosts: readonly string[]; readonly targets: readonly string[] };
  /** Browser behaviour while `url` is open, when it is this source's video page. */
  page?(url: URL, operation: ReadOperation): PageHooks | undefined;
  /**
   * Reads the overview without the page's HTML metadata. `generic` reads it from the page's HTML metadata, from
   * `document` when given, else from the followed short link's response, else by fetching the target's link.
   */
  overview?(target: VideoTarget, operation: ReadOperation,
    generic: (document?: PublicResponse) => Promise<VideoOverview>): Promise<VideoOverview>;
  /** Text materials `surfing_read_video` reads from this source, by mode. */
  readonly texts?: { readonly [mode in VideoTextMode]?: VideoTextReader };
}
interface VideoTextModeInfo {
  label: string;
  /**
   * For a source without a text reader of this mode, `surfing_read_video` returns a screenshot of the video page,
   * headed by `note`. `tool` follows the mode in the tool description.
   */
  screenshot?: { note: string; tool: string };
}
const textModeTable = {
  subtitles: { label: '字幕' },
  comments: { label: '评论', screenshot: {
    note: '此来源以页面截图查看评论；翻屏、点按钮和续读文字用 surfing_read_page。',
    tool: '其他来源返回页面截图，翻屏、点按钮和续读截图里的文字用回执的 pageRef 调 surfing_read_page。',
  } },
} satisfies Record<string, VideoTextModeInfo>;
export type VideoTextMode = keyof typeof textModeTable;
/** Text modes in the order the schema, description and overview list them. */
export const videoTextModes: Readonly<Record<VideoTextMode, VideoTextModeInfo>> = textModeTable;
export type FrameOptions = { timesSec: number[] } | { startSec: number; endSec?: number; count: number };
/** Text reader options. `part` counts from 1. */
export interface VideoReadOptions { part?: number; sort?: 'hot' | 'time'; replyTo?: string }
export interface VideoReadContext {
  operation: ReadOperation; config: SurfingConfigSection;
  /** `OpenVideo` for the target's link. */
  open<T>(hooks: (target: URL) => CollectHooks<T>, document?: PublicResponse): Promise<T>;
}
export interface VideoTextReader {
  /** Options the reader accepts; a call with any other option is rejected before reading. */
  readonly options: readonly (keyof VideoReadOptions)[];
  /** Reads from `position`, a value of an earlier material's `nextBatch`, or from the start when it is undefined. */
  read(target: VideoTarget, options: VideoReadOptions, position: number | undefined, context: VideoReadContext): Promise<Material>;
}
/**
 * Opens the link in the browser with the screenshot limit and returns what `collect` gathers on the page it resolved to.
 * `document`, the link's already fetched response, replaces the request sent from Node; Chromium still navigates to its URL.
 */
export type OpenVideo<T> = (hooks: (target: URL) => CollectHooks<T>, document?: PublicResponse) => Promise<T>;
/** Fields the source does not provide are omitted. */
export interface VideoOverview {
  renderedUrl?: string;
  isVideo?: boolean;
  title?: string; author?: string; durationSec?: number; description?: string;
  parts?: { page: number; title: string; durationSec?: number }[];
}
export interface ResolvedVideo {
  target?: VideoTarget;
  /** Final response of a followed short link or an unregistered link. */
  response?: PublicResponse;
  /** Final URL of a followed short link, as it was read. */
  landed?: string;
}

const sources: readonly VideoSource[] = [biliVideo, youtubeVideo, tiktokVideo, douyinVideo];

function first<T>(pick: (source: VideoSource) => T | undefined): T | undefined {
  for (const source of sources) {
    const found = pick(source);
    if (found) return found;
  }
}

/** Hooks of the source whose video page `url` is. A URL off its protocol's default port has none, as in `matchVideo`. */
export function videoPage(url: URL, operation: ReadOperation): PageHooks | undefined {
  return url.port ? undefined : first(source => source.page?.(url, operation));
}

export const videoSites = sources.map(source => source.site);
/** Sites that accept a bare video ID. */
export const idSites = sources.filter(source => source.matchId).map(source => source.site);

/** Sites whose source reads `mode`, and accepts `option` when it is given. */
export function textSites(mode: VideoTextMode, option?: keyof VideoReadOptions): string[] {
  return sources.filter(source => { const reader = source.texts?.[mode]; return reader && (!option || reader.options.includes(option)); })
    .map(source => source.site);
}

function target(source: VideoSource, match: VideoMatch | undefined): VideoTarget | undefined {
  return match && { ...match, source };
}

/** Public HTTP(S) URL on the default port, as HTTPS; `undefined` for anything else. */
function publicLink(url: URL): URL | undefined {
  try {
    const checked = validatePublicUrl(url.href);
    if (checked.port) return;
    checked.protocol = 'https:';
    return checked;
  } catch { return; }
}

export function matchVideo(input: string): VideoTarget | undefined {
  if (!URL.canParse(input)) return first(source => target(source, source.matchId?.(input)));
  const url = publicLink(new URL(input));
  return url && first(source => target(source, source.match(url)));
}

function shortLink(input: string): { url: URL; source: VideoSource } | undefined {
  const url = URL.canParse(input) ? publicLink(new URL(input)) : undefined;
  const source = url && sources.find(item => item.shortLinks?.hosts.includes(url.hostname));
  return source && { url: url!, source };
}

/** Source of a registered link or ID, or of a short link before it is followed. */
export function videoSource(input: string): VideoSource | undefined {
  return matchVideo(input)?.source ?? shortLink(input)?.source;
}

export function isVideoFile(headers: Record<string, string>): boolean {
  return /^video\//i.test(headers['content-type']);
}

/**
 * A registered link or ID resolves without requests. A short link is followed within its source's hosts, and another
 * link to any public host; the source is then matched by the final URL.
 */
export async function resolveVideo(input: string, operation: ReadOperation, options?: Pick<GetOptions, 'skipBody'>): Promise<ResolvedVideo> {
  const found = matchVideo(input);
  if (found) return { target: found };
  const link = shortLink(input);
  if (!link) {
    if (!URL.canParse(input)) return {};
    const response = await operation.get(validatePublicUrl(input).href, options);
    return { target: matchVideo(response.url), response };
  }
  const { url, source } = link;
  const { hosts, targets } = source.shortLinks!;
  const response = await operation.get(url.href, { ...options, allowHost: host => hosts.includes(host) || targets.includes(host) });
  const landed = validatePublicUrl(response.url);
  const video = publicLink(landed);
  if (!landed.hash) landed.hash = url.hash;
  return { target: target(source, video && source.match(video)), response, landed: landed.href };
}
