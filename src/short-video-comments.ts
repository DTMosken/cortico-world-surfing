import type { Page, Request, Response } from 'playwright';
import { ReadError, type ReadOperation } from './network.ts';
import type { Material } from './snapshots.ts';
import type { VideoOverview, VideoSource, VideoTarget } from './video.ts';

const awemeId = String.raw`(\d{15,22})`;
const tiktok = {site:'TikTok', origin:'https://www.tiktok.com', video:new RegExp(`^/@[^/]+/video/${awemeId}/?$`), list:'/api/comment/list/'} as const;
const douyin = {site:'抖音', origin:'https://www.douyin.com', video:new RegExp(`^/video/${awemeId}/?$`), list:'/aweme/v1/web/comment/list/',
  alternateOrigin:'https://www-hj.douyin.com', ignore:['/aweme/v1/web/aweme/related/'], container:'[data-e2e="comment-list"]', item:'[data-e2e="comment-item"]'} as const;
type Rule = typeof tiktok | typeof douyin;
type ShortVideo<R extends Rule = Rule> = R & {id:string};
interface CommentBatch { lines: string[]; next?: number }
/** `incomplete`: the page stopped loading comments before the site reported the last batch. */
interface VideoComments { batches: string[][]; next?: number; incomplete?: boolean }

function videoPage<R extends Rule>(rule: R, url: URL): ShortVideo<R> | undefined {
  const match = url.origin === rule.origin && rule.video.exec(url.pathname);
  if (match) return {...rule,id:match[1]};
}

function directId(rule: Rule, url: URL): string | undefined {
  return url.hostname === new URL(rule.origin).hostname ? rule.video.exec(url.pathname)?.[1] : undefined;
}
/** The default user agent intermittently receives TikTok's WAF challenge page instead of the video page. */
const tiktokUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
const tiktokData = /<script\b[^>]*\bid="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/;

/**
 * Caption, author and duration from the video data embedded in the page's HTML. `undefined` when the data is missing,
 * describes another video or has no `desc` string, or when caption, author and duration are all empty.
 */
function tiktokOverview(html: string, id: string): VideoOverview | undefined {
  const json = tiktokData.exec(html)?.[1];
  if (!json) return;
  let item;
  try { item = JSON.parse(json)?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct; } catch { return; }
  if (item?.id !== id || typeof item.desc !== 'string') return;
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const title = text(item.desc), author = text(item.author?.nickname), duration = item.video?.duration;
  const durationSec = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : undefined;
  if (title || author || durationSec) return {...(title && {title}), ...(author && {author}), ...(durationSec && {durationSec})};
}
const douyinShare = new RegExp(`^/share/video/${awemeId}/?$`);
const douyinModal = new RegExp(`^${awemeId}$`);
const douyinShareHosts = ['m.douyin.com', 'www.iesdouyin.com'];
export const tiktokVideo: VideoSource = {
  site: tiktok.site,
  shortLinks: {hosts:['vm.tiktok.com','vt.tiktok.com'], targets:['www.tiktok.com']},
  match(url) {
    const id = directId(tiktok, url);
    if (id) return {id, url:tiktok.origin + url.pathname.replace(/\/$/, '')};
  },
  async overview(target, operation, generic) {
    const response = await operation.get(target.url, {headers:{'user-agent':tiktokUserAgent}});
    return (response.status === 200 && tiktokOverview(response.body.toString('utf8'), target.id)) || generic(response);
  },
  page(url, operation) {
    const video = videoPage(tiktok, url);
    return video && {forward(request) {
      const cursor = tiktokListPosition(request, video);
      if (cursor !== undefined) return async (route, page) => {
        if (videoPage(tiktok, new URL(page.url()))?.id === video.id)
          await route.fulfill({status:200, contentType:'application/json', body:await tiktokList(video,cursor,operation)});
        else await route.abort();
      };
    }};
  },
  texts: {comments: {options: [], async read(target, _options, position = 0, {operation}) {
    const batch = parseCommentBatch(await tiktokList(videoPage(tiktok, new URL(target.url))!, position, operation), position);
    return commentMaterial(target, {batches: [batch.lines], next: batch.next});
  }}},
};
export const douyinVideo: VideoSource = {
  site: douyin.site,
  shortLinks: {hosts:['v.douyin.com'], targets:['www.douyin.com', ...douyinShareHosts]},
  match(url) {
    const id = directId(douyin, url)
      ?? (url.hostname === 'www.douyin.com' ? douyinModal.exec(url.searchParams.get('modal_id') ?? '')?.[1]
        : douyinShareHosts.includes(url.hostname) ? douyinShare.exec(url.pathname)?.[1] : undefined);
    if (id) return {id, url:`${douyin.origin}/video/${id}`};
  },
  page(url) {
    const video = videoPage(douyin, url);
    return video && {collect: page => douyinComments(page, video, false)};
  },
  texts: {comments: {options: [], read: async (target, _options, _position, {open}) => commentMaterial(target, await open(entry => {
    const video = videoPage(douyin, entry);
    if (!video) throw new ReadError('content_unavailable','视频链接未打开评论页。');
    return {collect: page => Promise.race([
      douyinComments(page, video, true),
      page.waitForURL(url => url.protocol !== 'about:' && videoPage(douyin, url)?.id !== video.id,
        {waitUntil:'commit', timeout:0}).then(() => { throw new ReadError('content_unavailable','已离开原视频，无法继续读取评论。'); }),
    ]),
      ignore: url => (url.origin === video.origin || url.origin === video.alternateOrigin) && video.ignore.some(path => path === url.pathname)};
  }))}},
};

function commentMaterial(target: VideoTarget, comments: VideoComments): Material {
  const units: Material['units'] = comments.batches.flatMap(batch => batch.map((line, index) => {
    const batchEnd = index === batch.length - 1;
    return {kind:'text' as const, text:batchEnd ? line : line + '\n\n', batchEnd};
  }));
  if (!units.length) units.push({kind:'text', text:'本页没有文字评论。'});
  return {kind:'video', key:'comments:' + target.url, source:target.url, title:target.source.site + ' 视频评论',
    header:[`视频评论：${target.source.site}`], scope:{kind:'video-comments', incomplete:!!comments.incomplete},
    units, nextBatch:comments.next};
}

export function parseCommentBatch(body: Buffer, position: number, seen?: Set<string>): CommentBatch {
  if (!body.length) throw new ReadError('content_unavailable','网站返回了空响应，未取得评论。');
  let data;
  try { data = JSON.parse(body.toString('utf8')); }
  catch { throw new ReadError('protocol_error','网站未返回有效的评论列表。'); }
  if (data?.status_code !== 0 || !Array.isArray(data.comments))
    throw new ReadError('content_unavailable','网站未返回公开评论。');
  const more = data.has_more;
  if (![0,1,false,true].includes(more) || (more && (!Number.isSafeInteger(data.cursor) || data.cursor <= position)))
    throw new ReadError('protocol_error','网站未返回有效的评论分页标记。');
  const lines: string[] = [];
  for (const item of data.comments) {
    if (!item || typeof item.text !== 'string') throw new ReadError('protocol_error','评论格式发生变化。');
    if (!item.text.trim()) continue;
    if (seen && typeof item.cid === 'string') {
      if (seen.has(item.cid)) continue;
      seen.add(item.cid);
    }
    lines.push(`${item.user?.nickname || '用户'}：${item.text}`);
  }
  return {lines, next: more ? data.cursor : undefined};
}

async function tiktokList(video: ShortVideo<typeof tiktok>, cursor: number, operation: ReadOperation) {
  const url = new URL(video.list,video.origin);
  url.search = new URLSearchParams({aid:'1988', aweme_id:video.id, cursor:String(cursor), count:'20'}).toString();
  const response = await operation.get(url.href, {allowHost: hostname => hostname === url.hostname});
  if (response.status !== 200) throw new ReadError('content_unavailable', 'TikTok 未提供公开评论。');
  return response.body;
}

function tiktokListPosition(request: Request, video: ShortVideo<typeof tiktok>): number | undefined {
  const url = new URL(request.url());
  if (request.method() !== 'GET' || !['xhr','fetch'].includes(request.resourceType()) ||
    url.origin !== video.origin || url.pathname !== video.list ||
    url.searchParams.get('aweme_id') !== video.id) return;
  const position = url.searchParams.get('cursor') ?? '0';
  if (/^\d+$/.test(position) && Number.isSafeInteger(Number(position))) return Number(position);
}

/** Anonymous rankings can change on reload. Keep the batches from one visit together. */
async function douyinComments(page: Page, video: ShortVideo<typeof douyin>, reveal: boolean): Promise<VideoComments> {
  const responses = new Map<number, Response>();
  function remember(reply: Response) {
    const url = new URL(reply.url());
    if ((url.origin !== video.origin && url.origin !== video.alternateOrigin) ||
      url.pathname !== video.list || reply.request().method() !== 'GET' ||
      url.searchParams.get('aweme_id') !== video.id || reply.frame() !== page.mainFrame() ||
      videoPage(douyin, new URL(page.url()))?.id !== video.id) return;
    responses.set(Number(url.searchParams.get('cursor') ?? 0), reply);
  }
  page.on('response', remember);
  const batches: string[][] = [];
  const seen = new Set<string>();
  let position = 0;
  try {
    for (;;) {
      const cached = responses.get(position);
      const pending = cached ?? page.waitForResponse(r => responses.get(position) === r, {timeout: position ? 6000 : 0});
      if (reveal && !cached) {
        const item = position ? page.locator(video.item).last() : page.locator(video.container).first();
        void item.scrollIntoViewIfNeeded({timeout:0}).catch(() => {});
      }
      let reply: Response;
      try { reply = await pending; }
      catch (error) {
        if (!position || !(error instanceof Error && error.name === 'TimeoutError')) throw error;
        return {batches, incomplete:true};
      }
      if (reply.status() !== 200) throw new ReadError('content_unavailable','抖音未提供公开评论。');
      const batch = parseCommentBatch(await reply.body(), position, seen);
      if (batch.lines.length) batches.push(batch.lines);
      if (!reveal || batch.next === undefined) return {batches};
      position = batch.next;
    }
  } finally { page.off('response', remember); }
}
