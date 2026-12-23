import { afterEach, expect, test } from 'vitest';
import type { WorldContext } from 'cortico/world.ts';
import { SURFING_DEFAULTS, type SurfingConfigSection } from '../src/config.ts';
import { PublicClient, waitWithSignal, type GetOptions, type NetworkLimits, type ReadOperation } from '../src/network.ts';
import { estimateTokens, type Material } from '../src/snapshots.ts';
import { PageReader } from '../src/page-reader.ts';
import { readVideo, videoToolDescription } from '../src/video-read.ts';
import { SurfingWorld } from '../src/world.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { PlatformFixture, receipt } from './platform-fixture.ts';
import { visualOperation } from './visual-fixture.ts';

class VideoFixture extends PlatformFixture {
  parts?: number;
  navRequests = 0;
  pages: Record<string, string> = {};
  override async get(url: string, options?: GetOptions) {
    const target = new URL(url);
    if (target.pathname.endsWith('/nav')) this.navRequests++;
    if (this.pages[url] !== undefined) {
      this.requests++;
      if (this.offline) throw new Error('fixture network offline');
      return { url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(this.pages[url]) };
    }
    const response = await super.get(url, options);
    if (this.parts && target.pathname.endsWith('/wbi/view')) {
      const body = JSON.parse(response.body.toString());
      body.data.pages = Array.from({ length: this.parts }, (_, index) =>
        ({ cid: 200 + index, page: index + 1, part: `第${index + 1}讲`, duration: 750 + index }));
      body.data.duration = 4000;
      return { ...response, body: Buffer.from(JSON.stringify(body)) };
    }
    return response;
  }
}

class FixtureClient extends PublicClient {
  constructor(readonly fixture: PlatformFixture) { super(); }
  override operation(limits: NetworkLimits, parent?: AbortSignal) {
    const signal = AbortSignal.any([AbortSignal.timeout(limits.requestTimeoutMs), ...(parent ? [parent] : [])]);
    const fixture = this.fixture;
    return { signal, get downloadedBytes() { return fixture.downloadedBytes; }, close() {}, useVisualLimit: () => fixture.useVisualLimit(),
      connect: () => fixture.connect(), accountBytes: (bytes: number) => fixture.accountBytes(bytes),
      postJson: (url: string, payload: unknown, allowHost: (host: string) => boolean) => fixture.postJson(url, payload, allowHost),
      get: (url: string, options?: GetOptions) => waitWithSignal(fixture.get(url, options), signal) };
  }
}

const worlds: SurfingWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map(world => world.stop())); });

function setup(fixture = new VideoFixture(), configure?: (config: SurfingConfigSection) => void) {
  const cfg = structuredClone(SURFING_DEFAULTS);
  configure?.(cfg);
  const ctx = { id: 'surfing', cfg, timezone: 'UTC', botName: 'test', botDir: '.', packageDir: '.', dataDir: '.', repoRoot: '.',
    secret: () => '', storeSecret() {}, persist() {}, async restart() {} } as WorldContext<SurfingConfigSection>;
  const world = new SurfingWorld(ctx, new FixtureClient(fixture));
  worlds.push(world);
  const tools = world.tools();
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await tools.find(tool => tool.name === name)!.handler(args, { role: 'test', log: {} as never });
    const text = typeof outcome === 'string' ? outcome : outcome.text;
    return { ...receipt(text), failed: typeof outcome !== 'string' && !!outcome.failed };
  };
  return { fixture, call, cfg };
}

const bvid = 'BV1aa411a7aa';

test('读取、搜索和概览共用一个 B站客户端的签名缓存', async () => {
  const { fixture, call } = setup();
  await call('surfing_read_video', { video: bvid });
  await call('surfing_read_bili', { bvid, mode: 'info' });
  await call('surfing_search_bili', { query: '比赛' });
  await call('surfing_search_all', { query: '比赛', sources: ['bili'] });
  expect(fixture.navRequests).toBe(1);
});

test('B站概览按固定顺序列出标题、元信息、可读取内容、简介和分P', async () => {
  const { call } = setup();
  const result = await call('surfing_read_video', { video: `https://www.bilibili.com/video/${bvid}/?p=2` });
  expect(result.failed).toBe(false);
  expect(result.text).toBe([
    '视频：竞赛介绍',
    'B站；作者：作者；时长：2:00',
    `链接：https://www.bilibili.com/video/${bvid}/?p=2`,
    '',
    '可读取：',
    '- 字幕（文字）：surfing_read_video，mode: subtitles，part 选分P',
    '- 评论（文字）：surfing_read_video，mode: comments',
    '- 画面（尝试）：surfing_read_video，mode: frames',
    '- 页面截图：surfing_read_page，mode: visual',
    '',
    '简介：',
    '简介第一行。',
    '简介第二行。',
    '',
    '分P（2）：',
    'P1 介绍（1:30）',
    'P2 附录（0:30）',
  ].join('\n'));
});

test('长简介和 164 个分P分页时清单在第一页，续读不请求', async () => {
  const fixture = new VideoFixture(); fixture.parts = 164; fixture.description = '简介原文。'.repeat(400);
  const { call, cfg } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  let page = await call('surfing_read_video', { video: bvid });
  expect(page.text).toContain('时长：1:06:40');
  expect(page.text).toContain('可读取：\n- 字幕');
  let text = page.text.replace(/\n\n续读 cursor: .*$/, '');
  fixture.offline = true;
  let pages = 1;
  while (page.nextCursor) {
    page = await call('surfing_read_video', { video: bvid, cursor: page.nextCursor });
    expect(page.failed).toBe(false);
    expect(estimateTokens(page.text)).toBeLessThanOrEqual(cfg.reading.maxResponseEstimatedTokens);
    text += page.text.replace(/\n\n续读 cursor: .*$/, '');
    pages++;
  }
  expect(pages).toBeGreaterThan(2);
  expect(text).toContain(`简介：\n${fixture.description}\n\n分P（164）：\nP1 第1讲（12:30）\n`);
  expect(text.endsWith('P164 第164讲（15:13）')).toBe(true);
});

test('短链续读缓存文字时不解析短链、不请求', async () => {
  const fixture = new VideoFixture(); fixture.description = '简介原文。'.repeat(400);
  const { call } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const first = await call('surfing_read_video', { video: 'https://b23.tv/short' });
  expect(first.text).toContain(`链接：https://www.bilibili.com/video/${bvid}/?p=2`);
  const requests = fixture.requests;
  const next = await call('surfing_read_video', { video: 'https://b23.tv/short', cursor: first.nextCursor });
  expect(next.failed).toBe(false);
  expect(fixture.requests).toBe(requests);
});

test('字幕与 surfing_read_bili 同参数的回执相同，part 选分P', async () => {
  const { call } = setup();
  const strip = (text: string) => text.replace(/续读 cursor: .*$/, '');
  expect(strip((await call('surfing_read_video', { video: bvid, mode: 'subtitles' })).text))
    .toBe(strip((await call('surfing_read_bili', { bvid })).text));
  const second = await call('surfing_read_video', { video: bvid, mode: 'subtitles', part: 2 });
  expect(second.text).toBe((await call('surfing_read_bili', { url: `https://www.bilibili.com/video/${bvid}/?p=2` })).text);
  expect(second.text).toContain('附录说明。');
});

test('B站语言版本链接与规范链接读到相同回执，回执给规范链接', async () => {
  const { call } = setup();
  const language = `https://www.bilibili.com/zh-Hans/video/${bvid}/?p=2`, canonical = `https://www.bilibili.com/video/${bvid}/?p=2`;
  const strip = (text: string) => text.replace(/续读 cursor: .*$/, '');
  const read = (await call('surfing_read_bili', { url: language })).text;
  expect(read).toBe((await call('surfing_read_bili', { url: canonical })).text);
  expect(strip((await call('surfing_read_video', { video: language, mode: 'subtitles' })).text)).toBe(strip(read));
  const overview = (await call('surfing_read_video', { video: language })).text;
  expect(overview).toContain(`链接：https://www.bilibili.com/video/${bvid}/`);
  expect(overview).not.toContain('zh-Hans');
});

test('评论按 sort 和 replyTo 读取，cursor 取得平台下一批', async () => {
  const { fixture, call } = setup();
  const first = await call('surfing_read_video', { video: bvid, mode: 'comments', sort: 'time' });
  expect(first.text).toContain('最新评论');
  expect(first.text).not.toContain('楼中楼预览');
  expect(first.text.match(/可读取：\n- 楼中楼（文字）：surfing_read_video，mode: comments，replyTo/g)).toHaveLength(1);
  expect(first.text).toMatch(/replyTo 填主评论 # 后的数字字符串\n续读 cursor: /);
  const replyTo = first.text.match(/置顶 .*?回复 #(\d+)：/)?.[1];
  expect(replyTo).toBe('9007199254740993');
  const next = await call('surfing_read_video', { video: bvid, mode: 'comments', sort: 'time', cursor: first.nextCursor });
  expect(next.text).toContain('后续评论。');
  expect(next.text).toContain('可读取：\n- 楼中楼（文字）');
  const thread = await call('surfing_read_video', { video: bvid, mode: 'comments', replyTo });
  expect(thread.text).toContain('#9007199254740993 的回复');
  expect(thread.text).toContain('楼中楼第1页。');
  expect(thread.text).not.toContain('replyTo');
  expect(fixture.commentRequests).toEqual([{ position: 0, sort: '2', root: null }, { position: 7, sort: '2', root: null },
    { position: 1, sort: 'thread', root: '9007199254740993' }]);
});

test.each(['hot', 'time'])('楼中楼忽略 sort=%s，续读时可省略或更换排序', async sort => {
  const { fixture, call } = setup();
  const args = { video: bvid, mode: 'comments', replyTo: '9007199254740993' };
  const first = await call('surfing_read_video', { ...args, sort });
  expect(first.text).toContain('楼中楼第1页。');
  expect(first.text).not.toMatch(/sort|热门评论|最新评论/);
  const next = { ...args, cursor: first.nextCursor };
  const second = await call('surfing_read_video', next);
  expect(second.text).toContain('楼中楼第2页。');
  fixture.offline = true;
  expect(await call('surfing_read_video', { ...next, sort: sort === 'hot' ? 'time' : 'hot' })).toEqual(second);
  expect((await call('surfing_read_video', { ...next, replyTo: '123' })).text).toContain('不匹配');
  expect(fixture.commentRequests).toEqual([1, 2].map(position => ({ position, sort: 'thread', root: args.replyTo })));
});

test('游标绑定目标、mode、part、主评论排序和 replyTo', async () => {
  const fixture = new VideoFixture(); fixture.description = '简介原文。'.repeat(400);
  const { call } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const first = await call('surfing_read_video', { video: bvid });
  const comments = await call('surfing_read_video', { video: bvid, mode: 'comments' });
  fixture.offline = true;
  for (const args of [{ video: 'BV1aa411a7ab' }, { video: bvid, mode: 'subtitles' }, { video: bvid, mode: 'subtitles', part: 2 }])
    expect((await call('surfing_read_video', { ...args, cursor: first.nextCursor })).text).toContain('不匹配');
  for (const args of [{ sort: 'time' }, { replyTo: '123' }])
    expect((await call('surfing_read_video', { video: bvid, mode: 'comments', ...args, cursor: comments.nextCursor })).text).toContain('不匹配');
  expect((await call('surfing_read_bili', { bvid, mode: 'comments', cursor: comments.nextCursor })).text).toContain('不匹配');
});

test.each([
  [{ video: `https://www.bilibili.com/video/${bvid}/?p=2`, mode: 'subtitles', part: 1 }, '不同分P'],
  [{ video: 'https://www.youtube.com/watch?v=YE7VzlLtp-4', mode: 'subtitles' }, 'YouTube支持的 mode：overview、comments。'],
  [{ video: 'https://www.youtube.com/watch?v=YE7VzlLtp-4', mode: 'comments', sort: 'hot' }, '评论截图不接受 sort；'],
  [{ video: 'https://clips.example/v/1', mode: 'comments', cursor: 'x' }, '无效或其他实例的网页引用或续读游标。'],
  [{ video: 'https://clips.example/v/1', cursor: '' }, '无效的网页引用或续读游标。'],
  [{ video: 'https://vm.tiktok.com/abc/', mode: 'comments', cursor: 'x' }, '无效或其他实例的网页引用或续读游标。'],
  [{ video: 'https://clips.example/v/1', mode: 'comments', part: 1, replyTo: '1' }, '评论截图不接受 part、replyTo；'],
  [{ video: 'https://www.tiktok.com/@user/video/7300000000000000001', mode: 'comments', sort: 'hot' }, 'TikTok的 comments 不接受 sort。'],
  [{ video: 'https://www.douyin.com/video/7300000000000000001', mode: 'comments', replyTo: '1' }, '抖音的 comments 不接受 replyTo。'],
  [{ video: bvid, part: 2 }, 'overview 不接受 part。'],
  [{ video: bvid, mode: 'subtitles', sort: 'hot' }, 'B站的 subtitles 只接受 part，不接受 sort。'],
  [{ video: bvid, mode: 'comments', part: 1 }, 'B站的 comments 只接受 sort、replyTo，不接受 part。'],
  [{ video: bvid, mode: 'comments', sort: 'unknown', replyTo: '123' }, 'sort 为 hot 或 time。'],
  [{ video: bvid, mode: 'info' }, 'mode 为 overview、subtitles、comments 或 frames。'],
  [{ video: 'https://www.youtube.com/watch?v=YE7VzlLtp-4', mode: 'frames' }, '此来源暂不支持看画面。'],
  [{ video: bvid, part: 0 }, 'part 是从 1 开始的分P序号。'],
  [{ video: `https://www.bilibili.com/video/${bvid}/?p=x` }, '分P编号无效。'],
])('参数错误 %j 不发请求', async (args, message) => {
  const { fixture, call } = setup();
  const result = await call('surfing_read_video', args);
  expect(result.failed).toBe(true);
  expect(result.text).toContain(message);
  expect(fixture.requests).toBe(0);
});

test('未登记链接读字幕时先取回落地页，落地页不是登记视频时报需要的链接', async () => {
  const fixture = new VideoFixture();
  fixture.pages['https://clips.example/v/1'] = '<title>片段</title>';
  const { call } = setup(fixture);
  const result = await call('surfing_read_video', { video: 'https://clips.example/v/1', mode: 'subtitles' });
  expect(result.failed).toBe(true);
  expect(result.text).toContain('subtitles 需要B站的视频链接或 ID。');
  expect(fixture.requests).toBe(1);
});

test.each([
  ['图文', '<meta property="og:type" content="article"><article><img>正文</article>', '标题'],
  ['带推荐视频的图文', '<article>正文</article><aside><video src="clip.mp4"></video></aside>', '标题'],
  ['未登记站点的视频', '<meta property="og:type" content="video.other">', '视频'],
  ['视频类型', '<meta property="og:type" content="VIDEO">', '视频'],
  ['游戏类型', '<meta property="og:type" content="videogame">', '标题'],
])('%s 的概览按页面元数据标注标题', async (_, html, label) => {
  const { fixture, call } = setup();
  const video = 'https://clips.example/post/1';
  fixture.pages[video] = '<meta property="og:title" content="旅行日记">' + html;
  const result = await call('surfing_read_video', { video });
  expect(result.text.split('\n')[0]).toBe(`${label}：旅行日记`);
  expect(result.text.includes('mode: frames')).toBe(label === '视频');
  expect(result.text).toContain('- 评论（截图）：surfing_read_video，mode: comments');
});

test('未登记链接的概览读取网页元数据，站点名用主机名', async () => {
  const fixture = new VideoFixture();
  fixture.pages['https://clips.example/v/1'] = '<meta property="og:title" content="片段"><meta property="og:video:duration" content="3725">';
  const { call } = setup(fixture);
  expect((await call('surfing_read_video', { video: 'https://clips.example/v/1' })).text)
    .toBe('视频：片段\nclips.example；时长：1:02:05\n链接：https://clips.example/v/1\n\n可读取：\n- 评论（截图）：surfing_read_video，mode: comments\n- 画面（尝试）：surfing_read_video，mode: frames\n- 页面截图：surfing_read_page，mode: visual');
});

test('YouTube 概览不列画面', async () => {
  const { fixture, call } = setup();
  const video = 'https://www.youtube.com/watch?v=YE7VzlLtp-4';
  fixture.pages[video] = '<meta property="og:title" content="短片">';
  const result = await call('surfing_read_video', { video });
  expect(result.text).toContain('视频：短片');
  expect(result.text).not.toContain('mode: frames');
});

test('surfing_read_page 用 url 读视频链接返回网页标题、pageRef 和相同概览，url 加 cursor 续读不请求', async () => {
  const fixture = new VideoFixture(); fixture.description = '简介原文。'.repeat(400);
  const { call } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const url = `https://www.bilibili.com/video/${bvid}/`;
  const strip = (text: string) => text.replace(/续读 cursor: .*$/, '').replace(/^pageRef: .*$/m, 'pageRef: -');
  const page = await call('surfing_read_page', { url });
  const overview = strip((await call('surfing_read_video', { video: url })).text);
  expect(strip(page.text).startsWith('网页：竞赛介绍\npageRef: -\n\n' + overview.slice(0, overview.indexOf('简介：') + 4))).toBe(true);
  expect(strip((await call('surfing_read_page', { url, mode: 'text' })).text)).toBe(strip(page.text));
  const requests = fixture.requests;
  const next = await call('surfing_read_page', { url, cursor: page.nextCursor });
  expect(next.failed).toBe(false); expect(next.text).toContain('分P（2）');
  expect(fixture.requests).toBe(requests);
});

test('surfing_read_page 打开编号链接或重定向到视频时返回概览，已取回的响应不重复请求', async () => {
  const fixture = new VideoFixture();
  const video = 'https://www.douyin.com/video/7300000000000000001';
  fixture.pages['https://example.org/list'] = `<article><h1>列表</h1><p>${'一段足够长的正文用于提取。'.repeat(20)}<a href="${video}">视频</a></p></article>`;
  fixture.pages[video] = '<meta property="og:title" content="短视频标题">';
  const { call } = setup(fixture);
  const list = await call('surfing_read_page', { url: 'https://example.org/list' });
  const linkId = /\[(L\d+)\]/.exec(list.text)![1];
  const opened = await call('surfing_read_page', { pageRef: list.pageRef, linkId });
  expect(opened.text).toContain('视频：短视频标题\n抖音\n链接：' + video);

  const get = fixture.get.bind(fixture);
  const seen: string[] = [];
  fixture.get = async (url, options) => {
    seen.push(url);
    if (url === 'https://short.example/v') return { ...await get(video, options), url: video };
    return get(url, options);
  };
  const redirected = await call('surfing_read_page', { url: 'https://short.example/v' });
  expect(redirected.text).toContain('视频：短视频标题');
  expect(seen).toEqual(['https://short.example/v']);
});

test('surfing_read_page 对未登记链接照常读网页，B站链接的非法 p 原样报错', async () => {
  const fixture = new VideoFixture();
  fixture.pages['https://clips.example/v/1'] = `<meta property="og:title" content="片段"><article><p>${'片段页面的正文内容。'.repeat(30)}</p></article>`;
  const { call } = setup(fixture);
  expect((await call('surfing_read_page', { url: 'https://clips.example/v/1' })).text).toMatch(/^网页：/);
  const failure = await call('surfing_read_page', { url: `https://www.bilibili.com/video/${bvid}/?p=x` });
  expect(failure.failed).toBe(true); expect(failure.text).toContain('分P编号无效。');
});

test('surfing_read_page 从直接链接、重定向和编号链接读到长概览，照回执的 pageRef 和 cursor 续读不请求', async () => {
  const fixture = new VideoFixture(); fixture.description = '简介原文。'.repeat(400);
  const video = `https://www.bilibili.com/video/${bvid}/`;
  fixture.pages['https://example.org/list'] = `<article><h1>列表</h1><p>${'一段足够长的正文用于提取。'.repeat(20)}<a href="${video}?spm=list">视频</a></p></article>`;
  fixture.pages[video] = '<title>视频页</title>';
  const get = fixture.get.bind(fixture);
  fixture.get = async (url, options) => url === 'https://share.example/v' ? { ...await get(video, options), url: video } : get(url, options);
  const { call } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const list = await call('surfing_read_page', { url: 'https://example.org/list' });
  const linkId = /\[(L\d+)\]/.exec(list.text)![1];
  for (const args of [{ url: video }, { url: 'https://share.example/v' }, { pageRef: list.pageRef, linkId }]) {
    fixture.offline = false;
    const first = await call('surfing_read_page', args);
    expect(first.failed).toBe(false);
    expect(first.text).toContain('视频：竞赛介绍');
    expect(first.nextCursor).toBeDefined();
    fixture.offline = true;
    const requests = fixture.requests;
    const next = await call('surfing_read_page', { pageRef: first.pageRef, cursor: first.nextCursor });
    expect(next.failed, JSON.stringify(args) + next.text).toBe(false);
    expect(next.text).toContain('简介原文。');
    expect(fixture.requests).toBe(requests);
  }
});

test.each(['auto', 'text'])('surfing_read_page 对视频链接以 %s 指定 page 2 时与普通网页一样报页码错误', async mode => {
  const { fixture, call } = setup();
  const result = await call('surfing_read_page', { url: `https://www.bilibili.com/video/${bvid}/`, mode, page: 2 });
  expect(result.failed).toBe(true);
  expect(result.text).toContain('网页按屏读取需使用 visual 模式。');
  expect(fixture.requests).toBe(0);
});

test('未登记的分享链接重定向到 TikTok 视频时，概览和评论按落地链接识别来源', async () => {
  const fixture = new VideoFixture();
  const id = '7300000000000000001', tiktok = `https://www.tiktok.com/@user/video/${id}`, share = 'https://share.example/t';
  const list = `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${id}&cursor=0&count=20`;
  fixture.pages[tiktok] = '<meta property="og:title" content="短视频标题">';
  fixture.pages[list] = JSON.stringify({ status_code: 0, comments: [{ text: '第一条', user: { nickname: '读者' } }], cursor: 0, has_more: 0 });
  const get = fixture.get.bind(fixture);
  const seen: string[] = [];
  fixture.get = async (url, options) => { seen.push(url); return url === share ? { ...await get(tiktok, options), url: tiktok } : get(url, options); };
  const { call } = setup(fixture);
  const overview = await call('surfing_read_video', { video: share });
  expect(overview.text).toContain(`视频：短视频标题\nTikTok\n链接：${tiktok}\n`);
  expect(overview.text).toContain('- 评论（文字）：surfing_read_video，mode: comments');
  expect(seen).toEqual([share, tiktok]);
  seen.length = 0;
  const comments = await call('surfing_read_video', { video: share, mode: 'comments' });
  expect(comments.text).toContain('读者：第一条');
  expect(seen).toEqual([share, list]);
});

test('未登记的分享链接重定向到 B站视频时，沿用原参数加 cursor 续读概览不请求', async () => {
  const fixture = new VideoFixture(); fixture.description = '简介原文。'.repeat(400);
  const video = `https://www.bilibili.com/video/${bvid}/`, share = 'https://share.example/b';
  fixture.pages[video] = '<title>视频页</title>';
  const get = fixture.get.bind(fixture);
  fixture.get = async (url, options) => url === share ? { ...await get(video, options), url: video } : get(url, options);
  const { call } = setup(fixture, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const first = await call('surfing_read_video', { video: share });
  expect(first.text).toContain(`B站；作者：作者；时长：2:00\n链接：${video}\n`);
  fixture.offline = true;
  const requests = fixture.requests;
  const next = await call('surfing_read_video', { video: share, cursor: first.nextCursor });
  expect(next.failed).toBe(false);
  expect(next.text).toContain('简介原文。');
  expect(fixture.requests).toBe(requests);
});

test('已登记短链落到非视频页时，评论与直接给落地链接一样走截图保底', async () => {
  const landed = 'https://www.bilibili.com/festival/clip';
  const shots: string[] = [];
  const context = { config: SURFING_DEFAULTS, open: () => async () => { throw new Error('browser must not start'); },
    screenshot: async (url: string) => { shots.push(url); return { kind: 'page', key: '', source: url, title: 'shot', scope: {}, units: [] } as Material; } };
  const operation = { get: async () => ({ status: 200, url: landed, headers: {}, body: Buffer.alloc(0) }) } as unknown as ReadOperation;
  for (const video of [landed, 'https://b23.tv/short']) {
    const material = await readVideo({ video, mode: 'comments' }, context).load(undefined, operation);
    expect(material.units[0]).toMatchObject({ kind: 'text' });
  }
  expect(shots).toEqual([landed, landed]);
});

/** Tool caller of a world whose requests and browser pages are answered by `op`; `surfing_read_page` by default. */
function browserWorld(op: ReturnType<typeof visualOperation>, configure?: (config: SurfingConfigSection) => void) {
  const cfg = structuredClone(SURFING_DEFAULTS);
  configure?.(cfg);
  const ctx = { id: 'surfing', cfg, timezone: 'UTC', botName: 'test', botDir: '.', packageDir: '.', dataDir: '.', repoRoot: '.',
    secret: () => '', storeSecret() {}, persist() {}, async restart() {} } as WorldContext<SurfingConfigSection>;
  const world = new SurfingWorld(ctx, { operation: () => op } as unknown as PublicClient);
  worlds.push(world);
  Reflect.set(world, 'pages', new PageReader(fixtureRenderer(op)));
  return async (args: Record<string, unknown>, name = 'surfing_read_page') => {
    const outcome = await world.tools().find(tool => tool.name === name)!.handler(args, { role: 'test', log: {} as never });
    return { ...receipt(typeof outcome === 'string' ? outcome : outcome.text), failed: typeof outcome !== 'string' && !!outcome.failed };
  };
}

test.each(['text', 'auto', 'visual', 'overview'])('未登记页面重载一次后可读取 %s', async mode => {
  const url = 'https://clips.example/note/42';
  const body = `<meta charset="utf-8"><main></main><script>
    if (!sessionStorage.ready) { sessionStorage.ready = 'yes'; location.reload(); }
    else {
      document.title = '重载后';
      document.head.insertAdjacentHTML('beforeend','<meta property="og:title" content="重载后">');
      document.querySelector('main').innerHTML = '<p>重载后的正文</p>';
    }</script>`;
  const op = visualOperation({ [url]: { type: 'text/html', body } });
  const call = browserWorld(op);
  const result = mode === 'overview' ? await call({ video: url }, 'surfing_read_video') : await call({ url, mode });
  expect(result.failed, result.text).toBe(false);
  expect(result.text).toContain(mode === 'visual' ? '网页截图：' : mode === 'overview' ? '重载后' : '重载后的正文');
  expect(result.text).not.toContain('实际网址：');
  expect(op.requests).toEqual([url, url, url]);
});

test('脚本跳转后每次翻屏、点击都重开入口，同站按钮可跳转，跨站按钮被拦截', async () => {
  const url = 'https://clips.example/start', landing = 'https://clips.example/article';
  const next = 'https://clips.example/next', away = 'https://elsewhere.example/outside';
  const op = visualOperation({
    [url]: { type: 'text/html', body: '<script>location.replace("/article")</script>' },
    [landing]: { type: 'text/html; charset=utf-8', body: `<button onclick="location.href='/next'">下一页</button>
      <button onclick="location.href='${away}'">站外</button><div style="height:250vh"></div>` },
    [next]: { type: 'text/html', body: '<title>Next</title>' },
  });
  const call = browserWorld(op);
  const first = await call({ url, mode: 'visual' });
  expect(first.text).toContain(`实际网址：${landing}\n[B1] 下一页\n[B2] 站外`);
  const pageRef = first.pageRef;
  const second = await call({ pageRef, page: 2 });
  expect(second.text).toContain('网页截图：第 2/');
  expect(second.text).toContain('实际网址：' + landing);
  const clicked = await call({ pageRef, buttonId: 'B1' });
  expect(clicked.text).toContain('网页：Next');
  expect(clicked.text).toContain('实际网址：' + next);
  const blocked = await call({ pageRef, buttonId: 'B2' });
  expect(blocked).toMatchObject({ failed: true, text: expect.stringContaining('跨站') });
  expect(op.requests).not.toContain(away);
  expect(op.requests.filter(input => input === url)).toHaveLength(8);
});

test('脚本跳转后正文和概览显示最终网址，原网址加 cursor 续读不请求', async () => {
  const url = 'https://clips.example/start', final = 'https://clips.example/article';
  const op = visualOperation({
    [url]: { type: 'text/html', body: '<script>location.replace("/article")</script>' },
    [final]: { type: 'text/html; charset=utf-8', body: `<meta property="og:title" content="文章"><main><p>${'正文'.repeat(3000)}</p></main>` },
  });
  const call = browserWorld(op, cfg => { cfg.reading.maxResponseEstimatedTokens = 1024; });
  const first = await call({ url });
  expect(first.content).toMatch(/^实际网址：https:\/\/clips\.example\/article\n正文/);
  expect(first.nextCursor).toBeTruthy();
  const before = op.requests.length;
  const more = await call({ url, cursor: first.nextCursor });
  expect(more.content).toContain('正文');
  expect(op.requests).toHaveLength(before);
  const overview = await call({ video: url }, 'surfing_read_video');
  expect(overview.text).toContain('链接：' + final);
});

test.each([
  ['背景音乐', 0, 0, ''],
  ['推荐视频', 640, 360, '；时长：1:03'],
])('渲染图文时%s不改变标题标注，只有画面有尺寸才取播放器时长', async (_, width, height, duration) => {
  const video = 'https://clips.example/post/2';
  const body = `<video src="${width ? 'clip.mp4' : 'music.mp3'}" preload="none"></video><script>
    Object.defineProperties(document.querySelector('video'), {
      duration: { value: 63 }, videoWidth: { value: ${width} }, videoHeight: { value: ${height} }
    });
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="旅行日记">');
  </script>`;
  const call = browserWorld(visualOperation({ [video]: { type: 'text/html; charset=utf-8', body } }));
  const result = await call({ video }, 'surfing_read_video');
  expect(result.text.split('\n').slice(0, 2)).toEqual(['标题：旅行日记', 'clips.example' + duration]);
});

test.each([
  ['HTTPS 默认端口', 'https://www.bilibili.com'],
  ['HTTPS 非默认端口', 'https://www.bilibili.com:8443'],
  ['HTTP', 'http://www.bilibili.com'],
])('已登记短链落到非视频页（%s）时，截图的 pageRef 翻屏和点按钮都在首次读取的网页上，短链改指别处也不变', async (_name, origin) => {
  const share = 'https://b23.tv/fixture';
  const landing = (name: string, base = origin) => `${base}/festival/${name}`;
  const html = (name: string) => `<title>Landing ${name}</title><button onclick="document.title = 'Action on ${name}'">展开</button><div style="height:250vh"></div>`;
  const pages: [string, string][] = ['A', 'B'].map(name => [landing(name), html(name)]);
  // The HTTPS pages of an HTTP landing differ, so a replay over HTTPS shows up in the titles.
  if (origin.startsWith('http:')) pages.push(...['A', 'B'].map((name): [string, string] => [landing(name, 'https://www.bilibili.com'), html('HTTPS ' + name)]));
  const op = visualOperation(Object.fromEntries(pages.map(([url, body]) => [url, { type: 'text/html; charset=utf-8', body }])));
  const get = op.get.bind(op);
  let destination = 'A';
  const shortLinks: string[] = [];
  op.get = async (url, options) => {
    if (url !== share) return get(url, options);
    shortLinks.push(url);
    return get(landing(destination), options);
  };
  const call = browserWorld(op);
  const first = await call({ video: share, mode: 'comments' }, 'surfing_read_video');
  expect(first.text).toContain('[B1] 展开');
  destination = 'B';
  const titles = [first, await call({ pageRef: first.pageRef, page: 2 }), await call({ pageRef: first.pageRef, buttonId: 'B1' })]
    .map(result => result.text.split('\n')[0]);
  expect(titles).toEqual(['网页：Landing A', '网页：Landing A', '网页：Action on A']);
  expect(shortLinks).toEqual([share]);
});

test.each([
  ['落地网址不带片段时沿用输入的片段', '', '网页：Comments'],
  ['落地网址带片段时用落地的片段', '#home', '网页：Home'],
])('已登记短链带片段落到非视频页，%s，首图和 pageRef 翻屏是同一视图', async (_name, landedHash, expected) => {
  const share = 'https://b23.tv/share', landing = 'https://www.bilibili.com:8443/festival/clip';
  const html = `<title>Starting</title><script>document.title = location.hash === '#comments' ? 'Comments' : 'Home';</script>
    <div style="height:240vh"></div>`;
  const op = visualOperation({ [landing]: { type: 'text/html; charset=utf-8', body: html } });
  const get = op.get.bind(op);
  const shortLinks: string[] = [];
  op.get = async (url, options) => {
    const plain = new URL(url);
    plain.hash = '';
    if (plain.href !== share) return { ...await get(plain.href, options), url };
    shortLinks.push(url);
    return { ...await get(landing, options), url: landing + landedHash };
  };
  const call = browserWorld(op);
  const first = await call({ video: share + '#comments', mode: 'comments' }, 'surfing_read_video');
  const titles = [first, await call({ pageRef: first.pageRef, page: 2 })].map(result => result.text.split('\n')[0]);
  expect(titles).toEqual([expected, expected]);
  expect(shortLinks).toHaveLength(1);
});

test('工具说明只让概览、字幕和文字评论加 cursor 续读；评论截图的文字用回执的 pageRef 和 cursor 续读', async () => {
  expect(videoToolDescription).toMatch(/。概览、字幕和文字评论沿用原参数加 cursor 续读。$/);
  const url = 'https://www.youtube.com/watch?v=YE7VzlLtp-4';
  const buttons = Array.from({ length: 75 }, (_, index) => `<button style="width:130px;height:22px">按钮${index}：${'阅读'.repeat(40)}</button>`).join('');
  const op = visualOperation({ [url]: { type: 'text/html; charset=utf-8', body: '<title>Clip</title>' + buttons } });
  const call = browserWorld(op, config => { config.reading.maxResponseEstimatedTokens = 1024; });
  const first = await call({ video: url, mode: 'comments' }, 'surfing_read_video');
  expect(first.nextCursor).toBeTruthy();
  const video = await call({ video: url, mode: 'comments', cursor: first.nextCursor }, 'surfing_read_video');
  expect(video).toMatchObject({ failed: true, text: expect.stringContaining('surfing_read_page 和回执中的 pageRef') });
  const requests = op.requests.length;
  const page = await call({ pageRef: first.pageRef, cursor: first.nextCursor });
  expect(page.failed).toBe(false);
  expect(op.requests.length).toBe(requests);
});

test('分享链接改指另一个视频后，评论下一批仍取首批的视频', async () => {
  const fixture = new VideoFixture();
  const [a, b] = ['7300000000000000001', '7300000000000000002'];
  const page = (id: string) => `https://www.tiktok.com/@user/video/${id}`, share = 'https://share.example/t';
  const list = (id: string, cursor: number) => `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${id}&cursor=${cursor}&count=20`;
  for (const id of [a, b]) for (const cursor of [0, 20])
    fixture.pages[list(id, cursor)] = JSON.stringify({ status_code: 0, comments: [{ text: `${id}-${cursor}`, user: { nickname: '读者' } }],
      cursor: 20, has_more: cursor === 0 ? 1 : 0 });
  let destination = a;
  const get = fixture.get.bind(fixture);
  const seen: string[] = [];
  fixture.get = async (url, options) => {
    seen.push(url);
    return url === share ? { url: page(destination), status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.alloc(0) } : get(url, options);
  };
  const { call } = setup(fixture);
  const first = await call('surfing_read_video', { video: share, mode: 'comments' });
  expect(first.text).toContain(`读者：${a}-0`);
  destination = b;
  seen.length = 0;
  const next = await call('surfing_read_video', { video: share, mode: 'comments', cursor: first.nextCursor });
  expect(next.text).toContain(`读者：${a}-20`);
  expect(seen).toEqual([list(a, 20)]);
});
