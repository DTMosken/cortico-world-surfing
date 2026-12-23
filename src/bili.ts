import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { SURFING_DEFAULTS, type SurfingConfigSection } from './config.ts';
import { ReadError, asReadError, validatePublicUrl, type PublicResponse, type ReadOperation } from './network.ts';
import { BILI_SEARCH_PAGE, readSearchPage } from './bili-search-page.ts';
import type { Material, Unit } from './snapshots.ts';
import type { VideoMatch, VideoOverview } from './video.ts';

const MIXIN_ORDER = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const API = 'https://api.bilibili.com';
const SEARCH_PATH = '/x/web-interface/wbi/search/type';
const videoHosts = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const bvidPattern = 'BV[0-9A-Za-z]{10}';
const bvidFormat = new RegExp(`^${bvidPattern}$`);
const videoIdPattern = String.raw`${bvidPattern}|av\d+`;
const videoPath = new RegExp(`^/(?:zh-Hans/)?video/(${videoIdPattern})/?$`);
const bareVideoId = new RegExp(`^(?:${videoIdPattern})$`);
export interface BiliInput { bvid?: string; aid?: number; cid?: number; url?: string }
export interface BiliCommentsInput extends BiliInput { sort?: 'hot' | 'time'; root?: string }
interface WbiImages { img_url: string; sub_url: string }
interface Part { cid: number; page: number; part: string; duration: number }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReadError('protocol_error', '平台响应格式发生变化。');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new ReadError('protocol_error', '平台响应缺少文本字段。');
  return value;
}
function id(value: unknown, name: string, kind: 'invalid_input' | 'protocol_error' = 'invalid_input'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new ReadError(kind, `${name} 必须为正整数。`);
  return value;
}
export function validateBiliInput(input: BiliInput): void {
  if (input.bvid === undefined && input.aid === undefined && input.url === undefined)
    throw new ReadError('invalid_input', '提供 BV、aid 或视频 URL 即可读取；cid 不能单独定位稿件。');
  if (input.bvid !== undefined && (typeof input.bvid !== 'string' || !bvidFormat.test(input.bvid)))
    throw new ReadError('invalid_input', 'BV号格式无效。');
  if (input.aid !== undefined) id(input.aid, 'aid');
  if (input.cid !== undefined) id(input.cid, 'cid');
  if (input.url !== undefined) {
    const url = validatePublicUrl(input.url);
    if (!(videoHosts.has(url.hostname) || url.hostname === 'b23.tv')) throw new ReadError('invalid_input', '需要 B站视频链接或 b23.tv 短链。');
  }
}
export const biliVideoHosts: readonly string[] = [...videoHosts];
export function biliMatch(videoId: string, page?: number): VideoMatch {
  return page ? { id: videoId, page, url: `https://www.bilibili.com/video/${videoId}/?p=${page}` }
    : { id: videoId, url: `https://www.bilibili.com/video/${videoId}/` };
}
/** BV号 or `av` ID of a video page URL on a Bilibili host. */
export function biliVideoId(url: URL): string | undefined {
  return videoHosts.has(url.hostname) ? url.pathname.match(videoPath)?.[1] : undefined;
}
/** Video page URL on a Bilibili host; an invalid `?p=` is an input error. */
export function matchBiliUrl(url: URL): VideoMatch | undefined {
  const videoId = biliVideoId(url);
  if (!videoId) return;
  const pages = url.searchParams.getAll('p');
  if (pages.length > 1 || (pages.length && !/^\d+$/.test(pages[0]))) throw new ReadError('invalid_input', '分P编号无效。');
  return biliMatch(videoId, pages.length ? id(Number(pages[0]), '分P编号') : undefined);
}
export function matchBiliId(text: string): VideoMatch | undefined {
  return bareVideoId.test(text) ? biliMatch(text) : undefined;
}
export function biliKey(input: BiliInput): string {
  validateBiliInput(input);
  return 'bili:' + JSON.stringify({ bvid: input.bvid, aid: input.aid, cid: input.cid,
    url: input.url === undefined ? undefined : validatePublicUrl(input.url).href });
}

export function biliCommentsKey(input: BiliCommentsInput): string {
  if (input.sort !== undefined && !['hot', 'time'].includes(input.sort))
    throw new ReadError('invalid_input', '评论排序为 hot 或 time。');
  if (input.root !== undefined && (typeof input.root !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input.root)))
    throw new ReadError('invalid_input', 'root 填主评论 # 后的数字字符串。');
  const sort = input.root ? 'hot' : input.sort ?? 'hot';
  return 'comments:' + biliKey(input) + ':' + sort + ':' + (input.root ?? '');
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new ReadError('protocol_error', '平台返回的评论计数或分页位置无效。');
  return value;
}

const commentDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

function renderComment(value: unknown, prefix: string, input: BiliCommentsInput) {
  const comment = object(value);
  const rpid = comment.rpid_str ?? comment.rpid;
  if (!(typeof rpid === 'string' && /^[1-9][0-9]{0,19}$/.test(rpid))
    && !(typeof rpid === 'number' && Number.isSafeInteger(rpid) && rpid > 0))
    throw new ReadError('protocol_error', '平台返回的评论 ID 无效。');
  const author = text(object(comment.member).uname).replace(/\s+/g, ' ');
  const likes = count(comment.like);
  const replies = input.root ? 0 : count(comment.rcount);
  const fields = [prefix + author];
  if (!input.root && input.sort === 'time') {
    const at = new Date(count(comment.ctime) * 1000);
    if (!Number.isFinite(at.getTime())) throw new ReadError('protocol_error', '平台返回的评论时间无效。');
    fields.push(commentDate.format(at));
  }
  if (likes) fields.push(`${likes}赞`);
  if (replies) fields.push(`${replies}回复 #${rpid}`);
  return { id: String(rpid), hasReplies: replies > 0, text: fields.join(' ') + '：' + text(object(comment.content).message) + '\n\n' };
}

function replies(value: unknown): unknown[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new ReadError('protocol_error', '平台返回的评论列表格式发生变化。');
  return value;
}

export function signWbi(params: Record<string, string | number>, images: WbiImages, timestamp = Math.floor(Date.now() / 1000)): string {
  const key = (value: string) => new URL(value).pathname.split('/').at(-1)!.split('.')[0];
  const raw = key(images.img_url) + key(images.sub_url);
  if (raw.length !== 64) throw new ReadError('protocol_error', '公开签名信息格式发生变化。');
  const mixin = MIXIN_ORDER.map(index => raw[index]).join('').slice(0, 32);
  const values: Record<string, string | number> = { ...params, wts: timestamp };
  const query = Object.keys(values).sort().map(name => encodeURIComponent(name) + '='
    + encodeURIComponent(String(values[name]).replace(/[!'()*]/g, ''))).join('&');
  return query + '&w_rid=' + createHash('md5').update(query + mixin).digest('hex');
}

function request(operation: ReadOperation, url: string, allowHost: (host: string) => boolean = host => host === 'api.bilibili.com') {
  return operation.get(url, { allowHost, headers: { referer: 'https://www.bilibili.com/' } });
}

function json(response: PublicResponse): Record<string, unknown> {
  if (response.status === 404) throw new ReadError('not_found', '视频或字幕不存在。');
  if (response.status !== 200) throw new ReadError('access_denied', `B站读取请求失败（HTTP ${response.status}）。`);
  let result: Record<string, unknown>;
  try { result = object(JSON.parse(response.body.toString('utf8'))); }
  catch { throw new ReadError('protocol_error', '平台返回了无法解析的响应。'); }
  if (result.code !== undefined && !Number.isInteger(result.code)) throw new ReadError('protocol_error', '平台响应代码格式发生变化。');
  return result;
}

function checkCode(code: unknown) {
  if (code === undefined || code === 0) return;
  if (code === -404 || code === 62002) throw new ReadError('not_found', '视频不存在或不可公开访问。');
  throw new ReadError('access_denied', `B站未允许本次读取（代码 ${code}）。`);
}

class VerificationRequired extends ReadError {
  constructor() { super('access_denied', 'B站要求验证，暂时无法匿名读取。'); }
}

function verifiedJson(response: PublicResponse) {
  if (response.status === 412 || response.headers['x-bili-gaia-vvoucher']) throw new VerificationRequired();
  const result = json(response);
  if (result.code === -352 || result.code === -412) throw new VerificationRequired();
  const data = result.data;
  if (data && typeof data === 'object' && 'v_voucher' in data && typeof data.v_voucher === 'string' && data.v_voucher)
    throw new VerificationRequired();
  return result;
}

export class BiliClient {
  private wbi?: { images: WbiImages; expiresAtMs: number };

  private async signed(operation: ReadOperation, path: string, params: Record<string, string | number>): Promise<string> {
    if (!this.wbi || this.wbi.expiresAtMs < Date.now()) {
      const nav = verifiedJson(await request(operation, API + '/x/web-interface/nav'));
      const images = object(object(nav.data).wbi_img);
      this.wbi = { images: { img_url: text(images.img_url), sub_url: text(images.sub_url) }, expiresAtMs: Date.now() + 3600000 };
    }
    return API + path + '?' + signWbi(params, this.wbi.images);
  }

  private async video(input: BiliInput, operation: ReadOperation) {
    validateBiliInput(input);
    let bvid = input.bvid, aid = input.aid;
    let requestedPage: number | undefined;
    if (input.url) {
      let url = validatePublicUrl(input.url);
      if (url.hostname === 'b23.tv') {
        const response = await operation.get(url.href, { allowHost: host => videoHosts.has(host) || host === 'b23.tv' });
        url = validatePublicUrl(response.url);
      }
      if (!videoHosts.has(url.hostname)) throw new ReadError('invalid_input', '短链没有指向 B站视频。');
      const match = matchBiliUrl(url);
      if (!match) throw new ReadError('invalid_input', '该 B站链接不是可读取的视频地址。');
      if (match.id.startsWith('BV')) {
        if (bvid && bvid !== match.id) throw new ReadError('invalid_input', 'BV号与 URL 指向不同视频。');
        bvid = match.id;
      } else {
        const parsedAid = id(Number(match.id.slice(2)), 'URL 中的 aid');
        if (aid && aid !== parsedAid) throw new ReadError('invalid_input', 'aid 与 URL 指向不同视频。');
        aid = parsedAid;
      }
      requestedPage = match.page;
    }
    const params: Record<string, string | number> = bvid ? { bvid } : { aid: aid! };
    const url = await this.signed(operation, '/x/web-interface/wbi/view', params);
    const result = json(await request(operation, url));
    if (result.code === -400) throw new ReadError('content_unavailable',
      `B站未返回视频信息（代码 -400）。请核对视频编号 ${bvid ?? 'av' + aid}，并确认原视频页能否正常打开。`);
    checkCode(result.code);
    const metadata = object(result.data);
    const actualAid = id(metadata.aid, 'aid', 'protocol_error');
    const actualBvid = text(metadata.bvid);
    if (!bvidFormat.test(actualBvid)) throw new ReadError('protocol_error', '平台响应缺少有效 BV号。');
    if ((aid && aid !== actualAid) || (bvid && bvid !== actualBvid)) throw new ReadError('invalid_input', '提供的稿件标识不一致。');
    if (!Array.isArray(metadata.pages)) throw new ReadError('protocol_error', '平台没有返回分P目录。');
    const parts: Part[] = metadata.pages.map((value: unknown) => {
      const part = object(value);
      if (typeof part.duration !== 'number' || !Number.isFinite(part.duration) || part.duration < 0)
        throw new ReadError('protocol_error', '平台返回的分P时长无效。');
      return { cid: id(part.cid, 'cid', 'protocol_error'), page: id(part.page, 'page', 'protocol_error'),
        part: text(part.part), duration: part.duration };
    });
    const selected = input.cid ? parts.find(part => part.cid === input.cid) : parts.find(part => part.page === (requestedPage ?? 1));
    if (!selected) throw new ReadError('not_found', '指定的分P不存在。');
    if (requestedPage && selected.page !== requestedPage) throw new ReadError('invalid_input', 'cid 与 URL 的分P编号不一致。');
    return { metadata, actualAid, actualBvid, parts, selected };
  }

  async readInfo(input: BiliInput, operation: ReadOperation): Promise<Material> {
    const { metadata, actualAid, actualBvid, parts } = await this.video(input, operation);
    const description = text(metadata.desc);
    return { kind: 'bili-info', key: 'info:' + biliKey(input),
      source: `https://www.bilibili.com/video/${actualBvid}/`, title: text(metadata.title),
      scope: { bvid: actualBvid, aid: actualAid, author: text(object(metadata.owner).name) },
      units: [{ kind: 'text', text: (description || '该视频简介为空。') + '\n\n' },
        ...parts.map(part => ({ kind: 'part' as const, value: { page: part.page, cid: part.cid, title: part.part } }))] };
  }

  async overview(input: BiliInput, operation: ReadOperation): Promise<VideoOverview> {
    const { metadata, parts } = await this.video(input, operation);
    const description = text(metadata.desc);
    const duration = metadata.duration;
    return { title: text(metadata.title), author: text(object(metadata.owner).name),
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? { durationSec: duration } : {}),
      ...(description ? { description } : {}),
      ...(parts.length > 1 ? { parts: parts.map(part => ({ page: part.page, title: part.part, durationSec: part.duration })) } : {}) };
  }

  async readComments(input: BiliCommentsInput, position: number, operation: ReadOperation): Promise<Material> {
    const key = biliCommentsKey(input);
    const { metadata, actualAid, actualBvid } = await this.video(input, operation);
    const mode = input.sort === 'time' ? 2 : 3;
    const params = new URLSearchParams({ type: '1', oid: String(actualAid), ps: '20' });
    if (input.root) { params.set('root', input.root); params.set('pn', String(position)); }
    else { params.set('next', String(position)); params.set('mode', String(mode)); }
    const url = input.root ? `${API}/x/v2/reply/reply?${params}`
      : await this.signed(operation, '/x/v2/reply/wbi/main', Object.fromEntries(params));
    const result = json(await request(operation, url));
    if (result.code === 12002) throw new ReadError('content_unavailable', '该视频评论区已关闭。');
    if (result.code === 12006 || result.code === 12022) throw new ReadError('not_found', '指定评论不存在或已删除。');
    if (result.code !== 0) throw new ReadError('access_denied', `B站未允许本次评论读取（代码 ${result.code}）。`);
    const data = object(result.data);
    const comments = replies(data.replies);
    let nextBatch: number | undefined;
    if (input.root) {
      const page = object(data.page);
      if (count(page.num) !== position || count(page.size) === 0)
        throw new ReadError('protocol_error', '平台未返回所请求的评论页。');
      if (position * count(page.size) < count(page.count)) nextBatch = position + 1;
    } else {
      const cursor = object(data.cursor);
      if (typeof cursor.is_end !== 'boolean') throw new ReadError('protocol_error', '平台没有返回评论结束标记。');
      if (cursor.mode !== mode) throw new ReadError('content_unavailable', '平台未返回所请求的评论排序。');
      if (!cursor.is_end) {
        nextBatch = count(cursor.next);
        if (nextBatch === position) throw new ReadError('protocol_error', '平台返回的评论位置没有前进。');
      }
    }
    const units: Unit[] = [];
    const seen = new Set<string>();
    const append = (value: unknown, prefix: string) => {
      const { id, text, hasReplies } = renderComment(value, prefix, input);
      if (seen.has(id)) return;
      seen.add(id);
      units.push({ kind: 'text', text, hasReplies });
    };
    if (input.root && position === 1) append(data.root, '主评 ');
    if (!input.root && position === 0) {
      for (const pinned of replies(data.top_replies ?? null)) append(pinned, '置顶 ');
      if (data.top) for (const pinned of Object.values(object(data.top))) if (pinned) append(pinned, '置顶 ');
    }
    for (const comment of comments) append(comment, input.root ? '↳ ' : '');
    return { kind: 'bili-comments', key, source: `https://www.bilibili.com/video/${actualBvid}/`,
      title: text(metadata.title), scope: { bvid: actualBvid, aid: actualAid,
        sort: input.root ? 'thread' : (input.sort ?? 'hot'), ...(input.root ? { root: input.root, page: position } : {}) },
      units, nextBatch };
  }

  async read(input: BiliInput, operation: ReadOperation, groupSec: number,
    retry: Pick<SurfingConfigSection['bili'], 'maxSubtitleRetries' | 'subtitleRetryDelayMs'> = SURFING_DEFAULTS.bili): Promise<Material> {
    const { metadata, actualAid, actualBvid, parts, selected } = await this.video(input, operation);
    let track: SubtitleTrack | undefined;
    let segments: Array<{ from: number; to: number; content: string }> = [];
    for (let attempt = 0; attempt <= retry.maxSubtitleRetries; attempt++) {
      if (attempt) await delay(retry.subtitleRetryDelayMs * 2 ** (attempt - 1), undefined, { signal: operation.signal });
      operation.signal.throwIfAborted();
      const tracks = await this.subtitleTracks(operation, actualBvid, actualAid, selected);
      track = tracks.find(item => item.language === 'zh-Hans') ?? tracks.find(item => item.language === 'ai-zh') ?? tracks[0];
      if (!track) continue;
      const subtitle = json(await request(operation, resolveSubtitleUrl(track.url), host => host.endsWith('.hdslb.com')));
      checkCode(subtitle.code);
      if (!Array.isArray(subtitle.body)) throw new ReadError('protocol_error', '字幕正文格式发生变化。');
      segments = subtitle.body.map((value: unknown) => {
        const line = object(value);
        if (typeof line.from !== 'number' || typeof line.to !== 'number' || !Number.isFinite(line.from)
          || !Number.isFinite(line.to) || line.from < 0 || line.to < line.from)
          throw new ReadError('protocol_error', '字幕时间范围无效。');
        return { from: Number(line.from), to: Number(line.to), content: text(line.content) };
      }).filter(line => line.content.trim());
      if (segments.length) break;
    }
    if (!segments.length || !track) throw new ReadError('no_subtitle', `本次未取得 P${selected.page} 字幕（已尝试${retry.maxSubtitleRetries + 1}次）。`);
    const groups: Array<{ from: number; to: number; texts: string[] }> = [];
    for (const line of segments) {
      let group = groups.at(-1);
      if (!group || line.from - group.from >= groupSec) { group = { from: line.from, to: line.to, texts: [] }; groups.push(group); }
      group.to = Math.max(group.to,line.to);
      group.texts.push(line.content);
    }
    const clock = (sec: number) => Math.floor(sec / 60).toString().padStart(2, '0') + ':' + Math.floor(sec % 60).toString().padStart(2, '0');
    const units: Unit[] = groups.map(group => ({ kind: 'text', startSec: group.from, endSec: group.to,
      text: `[${clock(group.from)}–${clock(group.to)}] ${group.texts.join(' ')}\n\n` }));
    if (parts.length > 1) for (const part of parts) units.push({ kind: 'part', value: { page: part.page, cid: part.cid, title: part.part } });
    return { kind: 'bili', key: biliKey(input), source: `https://www.bilibili.com/video/${actualBvid}/?p=${selected.page}`,
      title: text(metadata.title), units, sentenceTimes: segments.map(({ from, to }) => ({ from, to })),
      scope: { kind: 'video-part', bvid: actualBvid, aid: actualAid, cid: selected.cid, page: selected.page,
        part: selected.part, author: text(object(metadata.owner).name), language: track.language, isAi: track.language.startsWith('ai-'),
        durationSec: selected.duration, subtitleGroupSec: groupSec } };
  }

  private async subtitleTracks(operation: ReadOperation, bvid: string, aid: number, part: Part): Promise<SubtitleTrack[]> {
    const nativeUrl = await this.signed(operation, '/x/v2/subtitle/web/view', {
      oid: part.cid, pid: aid, context_ext: JSON.stringify({ video_type: 1 }),
      type: 1, cur_production_type: 0, preferred_language: 'ai-zh', playlist_switch: 0,
    });
    const response = await operation.get(nativeUrl, { allowHost: host => host === 'api.bilibili.com',
      headers: { referer: `https://www.bilibili.com/video/${bvid}/?p=${part.page}` } });
    if (response.status !== 200) throw new ReadError('access_denied', `B站字幕请求失败（HTTP ${response.status}）。`);
    if (response.body.toString('utf8').trimStart().startsWith('{')) {
      let result: Record<string, unknown>;
      try { result = object(JSON.parse(response.body.toString('utf8'))); }
      catch { throw new ReadError('protocol_error', '平台返回了无法解析的字幕响应。'); }
      if (result.code !== undefined && !Number.isInteger(result.code)) throw new ReadError('protocol_error', '字幕响应代码格式发生变化。');
      if (result.code !== undefined && result.code !== 0) throw new ReadError('access_denied', `B站未允许本次字幕读取（代码 ${result.code}）。`);
      throw new ReadError('protocol_error', '原生字幕响应格式发生变化。');
    }
    return parseSubtitleTracks(response.body);
  }

  private async searchApi(query: string, page: number, operation: ReadOperation) {
    try {
      const url = await this.signed(operation, SEARCH_PATH, { keyword: query, search_type: 'video', page, page_size: 20 });
      const result = verifiedJson(await request(operation, url));
      checkCode(result.code);
      const data = object(result.data);
      if (!Array.isArray(data.result)) throw new ReadError('protocol_error', '视频搜索响应格式发生变化。');
      return { result: data.result, numPages: Number(data.numPages ?? data.num_pages ?? 1) };
    } catch (error) {
      if (!(error instanceof VerificationRequired)) throw error;
      if (page !== 1) throw new ReadError('access_denied', 'B站搜索接口要求验证，无法继续翻页。请去掉 cursor 重新搜索。');
    }
  }

  async search(query: string, page: number, operation: ReadOperation, previousSource?: string): Promise<Material> {
    if (typeof query !== 'string' || !query.trim() || [...query].length > 240) throw new ReadError('invalid_input', '搜索词需为1–240字符。');
    // The API and public page have different page sizes. A cursor stays with its original source.
    const api = previousSource === BILI_SEARCH_PAGE ? undefined : await this.searchApi(query, page, operation);
    const dom = new JSDOM('<!doctype html><body></body>');
    const decodeTitle = (title: string) => { dom.window.document.body.innerHTML = title; return dom.window.document.body.textContent ?? ''; };
    try {
      const data = api ?? await readSearchPage(query, page, operation);
      // Results may include other entry types, such as paid courses (`ketang`) without a BV号.
      const units: Unit[] = data.result.flatMap((entry: unknown) => {
        const video = object(entry);
        if (video.type !== undefined && video.type !== 'video') return [];
        const bvid = text(video.bvid);
        if (!bvidFormat.test(bvid)) throw new ReadError('protocol_error', '搜索结果缺少可用 BV号。');
        return [{ kind: 'result', value: { bvid, aid: id(video.aid, 'aid', 'protocol_error'), title: decodeTitle(text(video.title)),
          author: text(video.author), duration: text(video.duration) } }];
      });
      return { kind: 'search', key: 'search:' + query, source: api ? API + SEARCH_PATH : BILI_SEARCH_PAGE,
        title: 'B站视频搜索', scope: { kind: 'video-search', query, page }, units,
        nextBatch: data.result.length && Number.isSafeInteger(data.numPages) && page < data.numPages ? page + 1 : undefined };
    } catch (error) {
      if (api || page !== 1 || operation.signal.aborted) throw error;
      const failure = asReadError(error);
      throw new ReadError(failure.kind, 'B站搜索接口要求验证。' + failure.message);
    } finally { dom.window.close(); }
  }
}

/** The process-wide client; reads and searches share its signing key cache. */
export const biliClient = new BiliClient();

/** Independent protobuf reader; protocol facts and URL constants follow the Bilibili web player. */

const URL_KEYS = [
  ['nP](wOFRvU.+<fjS{jn-!$D|Dz&",zT`', '=CFxYRn{.y|uVyO$uh&sikph?N.ilF/`'],
  ['Bn"q~|albg@]Go~ACgyDvKnd+)_D}^&J?', "Cu~L!xs~f^&r@'vh=q]q{eeng*sEg^kp#J"],
];

interface Field { number: number; value: bigint | Uint8Array }
export interface SubtitleTrack { language: string; label: string; url: string }

function fields(bytes: Uint8Array): Field[] {
  let offset = 0;
  const result: Field[] = [];
  const integer = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= bytes.length) throw new ReadError('protocol_error', '字幕二进制响应不完整。');
      const byte = bytes[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new ReadError('protocol_error', '字幕二进制数值超出范围。');
  };
  while (offset < bytes.length) {
    const tag = integer();
    if (tag > 0xffffffffn || tag < 8n) throw new ReadError('protocol_error', '字幕二进制字段无效。');
    const number = Number(tag) >>> 3, wire = Number(tag) & 7;
    if (wire === 0) result.push({ number, value: integer() });
    else if ([1, 2, 5].includes(wire)) {
      const length = wire === 2 ? Number(integer()) : wire === 1 ? 8 : 4;
      if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - offset)
        throw new ReadError('protocol_error', '字幕二进制字段不完整。');
      result.push({ number, value: bytes.subarray(offset, offset + length) });
      offset += length;
    } else throw new ReadError('protocol_error', '字幕二进制格式发生变化。');
  }
  return result;
}

export function parseSubtitleTracks(bytes: Uint8Array): SubtitleTrack[] {
  const data = fields(bytes).find(field => field.number === 1 && field.value instanceof Uint8Array);
  if (!data || !(data.value instanceof Uint8Array)) throw new ReadError('protocol_error', '字幕响应缺少数据字段。');
  return fields(data.value).filter(field => field.number === 3).map(field => {
    if (!(field.value instanceof Uint8Array)) throw new ReadError('protocol_error','字幕轨道字段格式发生变化。');
    const entries = fields(field.value);
    const text = (number: number) => {
      const value = entries.find(entry => entry.number === number && entry.value instanceof Uint8Array)?.value;
      try { return value instanceof Uint8Array ? new TextDecoder('utf-8', { fatal: true }).decode(value) : ''; }
      catch { throw new ReadError('protocol_error', '字幕轨道包含无效文本。'); }
    };
    const track = { language: text(3), label: text(4), url: text(5) };
    if (!track.language || !track.url) throw new ReadError('protocol_error','字幕轨道缺少语言或正文地址。');
    return track;
  });
}

export function resolveSubtitleUrl(input: string): string {
  try {
    let url = new URL(input, 'https://www.bilibili.com/');
    if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error();
    if (url.hostname === 'subtitle.bilibili.com') {
      const encoded = decodeURIComponent(url.pathname.slice(1));
      let path: string | undefined;
      for (const [prefix, suffix] of URL_KEYS) {
        const key = suffix + 'bilibili';
        const decoded = [...encoded].map((character, index) =>
          String.fromCharCode(character.charCodeAt(0) ^ key.charCodeAt(index % key.length))).join('');
        if (decoded.startsWith(prefix)) { path = decoded.slice(prefix.length); break; }
      }
      if (!path?.startsWith('/') || path.startsWith('//')) throw new Error();
      url = new URL('https://aisubtitle.hdslb.com' + path + url.search);
    }
    if (!(url.hostname.endsWith('.hdslb.com')) || url.protocol !== 'https:') throw new Error();
    return url.href;
  } catch { throw new ReadError('protocol_error', '字幕正文地址格式不受支持。'); }
}
