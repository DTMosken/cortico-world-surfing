import { afterEach, expect, test } from 'vitest';
import type { WorldContext } from 'cortico/world.ts';
import { SURFING_DEFAULTS, type SurfingConfigSection } from '../src/config.ts';
import { PublicClient, ReadError, type GetOptions, type NetworkLimits, type PublicResponse, type ReadOperation } from '../src/network.ts';
import { PageReader } from '../src/page-reader.ts';
import { SurfingWorld } from '../src/world.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { PlatformFixture } from './platform-fixture.ts';
import { pdfFixture, png } from './visual-fixture.ts';

const normal = 1024 * 1024, visual = 4 * 1024 * 1024;
type Limit = 'normal' | 'visual';
type Respond = (url: string, options?: GetOptions) => Promise<PublicResponse>;

/** Records which limit applied to each request and enforces it on downloaded bytes. */
class LimitOperation implements ReadOperation {
  readonly signal = new AbortController().signal;
  downloadedBytes = 0;
  private visual = false;
  constructor(private readonly limits: NetworkLimits & { maxVisualDownloadBytes?: number }, private readonly respond: Respond,
    private readonly log: Array<{ url: string; limit: Limit }>, private readonly finals: Limit[]) {}
  limit(): Limit { return this.visual || this.limits.maxDownloadBytes === this.limits.maxVisualDownloadBytes ? 'visual' : 'normal'; }
  useVisualLimit() { this.visual = true; }
  accountBytes(bytes: number) {
    this.downloadedBytes += bytes;
    if (this.downloadedBytes > (this.limit() === 'visual' ? visual : normal)) throw new ReadError('source_limit', '超出上限。');
  }
  async get(url: string, options?: GetOptions) {
    this.log.push({ url, limit: this.limit() });
    const response = await this.respond(url, options);
    this.accountBytes(response.body.length);
    return response;
  }
  async postJson(): Promise<never> { throw new Error('No POST in limit fixtures'); }
  async connect(): Promise<never> { throw new Error('Unexpected fixture connection'); }
  close() { this.finals.push(this.limit()); }
}

class LimitClient extends PublicClient {
  readonly log: Array<{ url: string; limit: Limit }> = [];
  readonly finals: Limit[] = [];
  current?: LimitOperation;
  constructor(private readonly respond: Respond) { super(); }
  override operation(limits: NetworkLimits) { return this.current = new LimitOperation(limits, this.respond, this.log, this.finals); }
  limits(match: string) { return this.log.filter(entry => entry.url.includes(match)).map(entry => entry.limit); }
}

function pages(responses: Record<string, { type: string; body: string | Buffer }>): Respond {
  return async url => {
    const found = responses[url];
    if (!found) throw new Error('Unexpected request: ' + url);
    return { url, status: 200, headers: { 'content-type': found.type }, body: Buffer.from(found.body) };
  };
}

const worlds: SurfingWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map(world => world.stop())); });

function world(client: LimitClient) {
  const cfg = structuredClone(SURFING_DEFAULTS);
  cfg.network.maxDownloadBytes = normal;
  cfg.network.maxVisualDownloadBytes = visual;
  const ctx = { id: 'surfing', cfg, timezone: 'UTC', botName: 'test', botDir: '.', packageDir: '.', dataDir: '.', repoRoot: '.',
    secret: () => '', storeSecret() {}, persist() {}, async restart() {} } as WorldContext<SurfingConfigSection>;
  const created = new SurfingWorld(ctx, client);
  // Browser requests go through the operation of the running call.
  const browserOperation = { get: (url: string, options?: GetOptions) => client.current!.get(url, options) } as ReadOperation;
  Reflect.set(created, 'pages', new PageReader(fixtureRenderer(browserOperation)));
  worlds.push(created);
  const tools = created.tools();
  return async (name: string, args: Record<string, unknown>) => {
    const outcome = await tools.find(tool => tool.name === name)!.handler(args, { role: 'test', log: {} as never });
    return typeof outcome === 'string' ? { text: outcome, failed: false } : { text: outcome.text, failed: !!outcome.failed };
  };
}

const site = 'https://example.org';
const article = (bytes: number) => `<meta charset="utf-8"><title>文章</title><article>${'<p>这是一段足够长的正文句子，用来读取。</p>'.repeat(Math.ceil(bytes / 60))}</article>`;
const canvas = '<canvas></canvas><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="green";c.fillRect(0,0,300,150)</script>';

test('网页 text 和 auto 静态正文用普通上限', async () => {
  const client = new LimitClient(pages({ [site + '/big']: { type: 'text/html', body: article(1536 * 1024) } }));
  const read = world(client);
  for (const mode of ['text', 'auto']) {
    const result = await read('surfing_read_page', { url: site + '/big', mode });
    expect(result.text).toContain('上限');
  }
  expect(client.limits('/big')).toEqual(['normal', 'normal']);
});

test('auto 浏览器取文字时用普通上限，决定截图时才升到截图上限', async () => {
  const client = new LimitClient(pages({
    [site + '/shell']: { type: 'text/html', body: '<div id="app"></div><script>fetch("/data").then(r=>r.text()).then(t=>app.innerHTML=t)</script>' },
    [site + '/data']: { type: 'text/html', body: article(2000) },
    [site + '/canvas']: { type: 'text/html', body: canvas },
  }));
  const read = world(client);
  expect((await read('surfing_read_page', { url: site + '/shell' })).failed).toBe(false);
  expect(client.limits('/shell')).toEqual(['normal', 'normal']);
  expect(client.limits('/data')).toEqual(['normal']);
  expect(client.finals).toEqual(['normal']);
  expect((await read('surfing_read_page', { url: site + '/canvas' })).text).toContain('pageRef');
  expect(client.limits('/canvas')).toEqual(['normal', 'normal']);
  expect(client.finals).toEqual(['normal', 'visual']);
});

test('显式截图、单独指定 page、pageRef 重放、图片直链和 PDF 在第一个请求前用截图上限', async () => {
  const client = new LimitClient(pages({
    [site + '/canvas']: { type: 'text/html', body: canvas },
    [site + '/image']: { type: 'image/png', body: png },
    [site + '/doc.pdf']: { type: 'application/pdf', body: pdfFixture() },
  }));
  const read = world(client);
  const shot = await read('surfing_read_page', { url: site + '/canvas', mode: 'visual' });
  const pageRef = /^pageRef: ([\w.-]+)$/m.exec(shot.text)![1];
  await read('surfing_read_page', { pageRef, mode: 'visual' });
  await read('surfing_read_page', { url: site + '/image', mode: 'visual' });
  await read('surfing_read_page', { url: site + '/doc.pdf', page: 2 });
  expect(client.limits('/canvas')).toEqual(['visual', 'visual', 'visual', 'visual']);
  expect(client.limits('/image')).toEqual(['visual']);
  expect(client.limits('/doc.pdf')).toEqual(['visual']);
});

test('pageRef 和 cursor 续读缓存文字不发请求，不升上限', async () => {
  const client = new LimitClient(pages({ [site + '/long']: { type: 'text/html', body: article(30 * 1024) } }));
  const read = world(client);
  const first = await read('surfing_read_page', { url: site + '/long' });
  const pageRef = /^pageRef: ([\w.-]+)$/m.exec(first.text)![1];
  const cursor = /续读 cursor: ([\w.-]+)$/.exec(first.text)![1];
  const before = client.log.length;
  expect((await read('surfing_read_page', { pageRef, cursor })).failed).toBe(false);
  expect(client.log.length).toBe(before);
  expect(client.finals).toEqual(['normal', 'normal']);
});

test('浏览器收集评论在打开入口前已用截图上限；TikTok 评论接口和续读用普通上限', async () => {
  const douyin = 'https://www.douyin.com/video/1234567890123456789';
  const list = 'https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=1234567890123456789&cursor=0';
  const tiktok = 'https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=7300000000000000001';
  const comments = (cursor: number, more: number) => ({ type: 'application/json',
    body: JSON.stringify({ status_code: 0, comments: [{ text: '评论' + cursor, user: { nickname: '读者' } }], cursor, has_more: more }) });
  const client = new LimitClient(pages({
    [douyin]: { type: 'text/html', body: `<div data-e2e="comment-list"></div><script>fetch('${list}')</script>` },
    [list]: comments(0, 0),
    [tiktok + '&cursor=0&count=20']: comments(20, 1), [tiktok + '&cursor=20&count=20']: comments(40, 0),
  }));
  const read = world(client);
  expect((await read('surfing_read_video', { video: douyin, mode: 'comments' })).text).toContain('评论0');
  expect(client.limits(douyin)).toEqual(['visual', 'visual']);
  expect(client.limits('cursor=0')).toEqual(['visual']);
  const video = { video: 'https://www.tiktok.com/@user/video/7300000000000000001', mode: 'comments' };
  const first = await read('surfing_read_video', video);
  const cursor = /续读 cursor: ([\w.-]+)$/.exec(first.text)![1];
  expect((await read('surfing_read_video', { ...video, cursor })).text).toContain('评论40');
  expect(client.limits('tiktok.com')).toEqual(['normal', 'normal']);
  expect(client.finals.slice(-2)).toEqual(['normal', 'normal']);
});

test('B站字幕、简介、评论、短链和两个搜索用普通上限', async () => {
  const fixture = new PlatformFixture();
  const client = new LimitClient(async (url, options) => fixture.get(url, options));
  const read = world(client);
  await read('surfing_read_bili', { bvid: 'BV1aa411a7aa' });
  await read('surfing_read_bili', { url: 'https://b23.tv/short', mode: 'info' });
  await read('surfing_search_bili', { query: '比赛' });
  await read('surfing_search_all', { query: '比赛', sources: ['bili'] });
  await read('surfing_read_bili', { bvid: 'BV1aa411a7aa', mode: 'comments' });
  await read('surfing_read_bili', { bvid: 'BV1aa411a7aa', mode: 'comments', root: '9007199254740993' });
  expect(client.limits('b23.tv')).toEqual(['normal']);
  expect(client.limits('/reply/')).toHaveLength(2);
  expect(client.log.every(entry => entry.limit === 'normal')).toBe(true);
  expect(client.finals.every(limit => limit === 'normal')).toBe(true);
});

test('视频概览：B站接口用普通上限；需要渲染的页面先按普通上限取静态页，浏览器打开前升到截图上限', async () => {
  const fixture = new PlatformFixture();
  const tiktok = 'https://www.tiktok.com/@user/video/7300000000000000001';
  const shell = `<meta charset="utf-8"><script>setTimeout(() => document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="渲染标题">'), 100)</script>`;
  const client = new LimitClient(async (url, options) => url === tiktok
    ? { url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(shell) } : fixture.get(url, options));
  const read = world(client);
  expect((await read('surfing_read_video', { video: 'BV1aa411a7aa' })).text).toContain('视频：竞赛介绍');
  expect((await read('surfing_read_page', { url: 'https://www.bilibili.com/video/BV1aa411a7aa/' })).text).toContain('视频：竞赛介绍');
  expect(client.log.every(entry => entry.limit === 'normal')).toBe(true);
  expect(client.finals).toEqual(['normal', 'normal']);
  expect((await read('surfing_read_video', { video: tiktok })).text).toContain('视频：渲染标题');
  expect((await read('surfing_read_page', { url: tiktok })).text).toContain('视频：渲染标题');
  expect(client.limits(tiktok)).toEqual(['normal', 'visual', 'normal', 'visual']);
  expect(client.finals.slice(-2)).toEqual(['visual', 'visual']);
});

test('B站视频链接的 visual 照常截图，第一个请求前用截图上限', async () => {
  const bili = 'https://www.bilibili.com/video/BV1aa411a7aa/';
  const client = new LimitClient(pages({ [bili]: { type: 'text/html', body: canvas } }));
  const read = world(client);
  expect((await read('surfing_read_page', { url: bili, mode: 'visual' })).text).toContain('pageRef');
  expect(client.limits(bili)).toEqual(['visual', 'visual']);
});

test('未登记链接落地后没有文字评论读取器时 comments 截图，复用已取回的入口页并在截图前升到截图上限；pageRef 交给 surfing_read_page 翻屏和点按钮', async () => {
  const watch = 'https://clips.example/watch';
  const client = new LimitClient(pages({ [watch]: { type: 'text/html', body: `<meta charset="utf-8"><title>视频页</title><video width="320" height="180"></video>
    <button onclick="document.title = '已展开评论'">展开评论</button><div style="height:3000px"></div><p>评论区</p>` } }));
  const read = world(client);
  const first = await read('surfing_read_video', { video: watch, mode: 'comments' });
  expect(first.failed).toBe(false);
  // The entry page is fetched once before the source is known, then once by the browser.
  expect(client.limits(watch)).toEqual(['normal', 'visual']);
  const pageRef = /^pageRef: ([\w.-]+)$/m.exec(first.text)![1];
  expect(first.text).toContain('网页截图：第 1/');
  expect(first.text).toContain('\n\n此来源以页面截图查看评论；翻屏、点按钮和续读文字用 surfing_read_page。\n\n[B1] 展开评论');
  const second = await read('surfing_read_page', { pageRef, page: 2 });
  expect(second.failed).toBe(false); expect(second.text).toContain('网页截图：第 2/');
  const clicked = await read('surfing_read_page', { pageRef, buttonId: 'B1' });
  expect(clicked.failed).toBe(false); expect(clicked.text).toContain('网页：已展开评论');
  let requests = client.log.length;
  // No comments reader accepts part, so it is rejected before the request; a reader may accept sort.
  const part = await read('surfing_read_video', { video: watch, mode: 'comments', part: 1 });
  expect(part.failed).toBe(true); expect(part.text).toContain('评论截图不接受 part；');
  expect(client.log.length).toBe(requests);
  const sort = await read('surfing_read_video', { video: watch, mode: 'comments', sort: 'hot' });
  expect(sort.failed).toBe(true); expect(sort.text).toContain('评论截图不接受 sort；');
  expect(client.log.map(entry => entry.url).slice(requests)).toEqual([watch]);
  requests = client.log.length;
  const cursor = await read('surfing_read_video', { video: watch, mode: 'comments', cursor: 'x' });
  expect(cursor.failed).toBe(true);
  expect(client.log.length).toBe(requests);
});

test('YouTube shorts 链接的评论截图打开规范观看页', async () => {
  const watch = 'https://www.youtube.com/watch?v=YE7VzlLtp-4';
  const client = new LimitClient(pages({ [watch]: { type: 'text/html', body: canvas } }));
  const read = world(client);
  expect((await read('surfing_read_video', { video: 'https://www.youtube.com/shorts/YE7VzlLtp-4', mode: 'comments' })).text).toContain('pageRef');
  expect(client.limits('youtube.com')).toEqual(['visual', 'visual']);
});

test('抖音弹窗和分享链接读评论时打开规范视频链接', async () => {
  const douyin = 'https://www.douyin.com/video/1234567890123456789';
  const list = 'https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=1234567890123456789&cursor=0';
  const client = new LimitClient(pages({
    [douyin]: { type: 'text/html', body: `<div data-e2e="comment-list"></div><script>fetch('${list}')</script>` },
    [list]: { type: 'application/json', body: JSON.stringify({ status_code: 0, comments: [{ text: '规范页评论', user: { nickname: '读者' } }], cursor: 0, has_more: 0 }) },
  }));
  const read = world(client);
  for (const video of ['https://www.douyin.com/jingxuan?modal_id=1234567890123456789', 'https://www.iesdouyin.com/share/video/1234567890123456789/']) {
    const result = await read('surfing_read_video', { video, mode: 'comments' });
    expect(result.text).toContain(`链接：${douyin}`); expect(result.text).toContain('规范页评论');
  }
  expect(client.log.map(entry => entry.url).filter(url => !url.startsWith(douyin))).toEqual([list, list]);
});
