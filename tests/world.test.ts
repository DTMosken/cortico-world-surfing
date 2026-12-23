import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { WakeBus } from 'cortico/core/bus.ts';
import { CORE_DEFAULTS } from 'cortico/core/config.ts';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import { unknownMeters, type ResponseClient } from 'cortico/core/generation.ts';
import { MainLoop } from 'cortico/core/loop.ts';
import { INTERRUPTED_WHILE_RUNNING } from 'cortico/core/markers.ts';
import { SessionLog } from 'cortico/core/session.ts';
import { CoreState } from 'cortico/core/state.ts';
import type { Persona, SessionDecl } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { createResponse } from 'cortico/protocol/open-responses/index.ts';
import { itemText, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { WorldContext } from 'cortico/world.ts';
import { SURFING } from '../src/definition.ts';
import { SurfingWorld } from '../src/world.ts';
import { PageReader } from '../src/page-reader.ts';
import { SURFING_CONFIG_GROUPS, SURFING_DEFAULTS, type SurfingConfigSection } from '../src/config.ts';
import { estimateTokens } from '../src/snapshots.ts';
import { PublicClient, validatePublicUrl, waitWithSignal, type NetworkLimits } from '../src/network.ts';
import { PlatformFixture, receipt } from './platform-fixture.ts';
import { pdfFixture, png, visualOperation } from './visual-fixture.ts';
import { fixtureRenderer } from './browser-fixture.ts';

class FixtureClient extends PublicClient {
  constructor(readonly fixture: PlatformFixture) { super(); }
  override operation(limits: NetworkLimits, parent?: AbortSignal) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(limits.requestTimeoutMs),...(parent?[parent]:[])]);
    return {signal,downloadedBytes:0,close:()=>controller.abort(),useVisualLimit:()=>this.fixture.useVisualLimit(),connect:()=>this.fixture.connect(),accountBytes:(bytes:number)=>this.fixture.accountBytes(bytes),postJson:(url:string,payload:unknown,allowHost:(hostname:string)=>boolean)=>waitWithSignal(this.fixture.postJson(url,payload,allowHost),signal),get:(url:string,options?:import('../src/network.ts').GetOptions)=>waitWithSignal(this.fixture.get(url,options),signal)};
  }
}
function result(outcome: Awaited<ReturnType<ReturnType<SurfingWorld['tools']>[number]['handler']>>) {
  return { ...receipt(typeof outcome==='string'?outcome:outcome.text), failed: typeof outcome !== 'string' && !!outcome.failed };
}

function context(): WorldContext<SurfingConfigSection> {
  return { id: 'surfing', cfg: structuredClone(SURFING_DEFAULTS), timezone: 'UTC', botName: 'test',
    botDir: '.', packageDir: '.', dataDir: '.', repoRoot: '.', secret() { throw new Error('anonymous world must not read credentials'); },
    storeSecret() { throw new Error('credentials must not be stored'); }, persist() {}, async restart() {} };
}

test('短视频评论沿用参数加 cursor 取得下一批，重读同一游标复用回执', async () => {
  const video = '1234567890123456789';
  const data = (text: string, more: number) => ({type:'application/json',body:JSON.stringify({
    status_code:0, comments:[{text}], has_more:more, cursor:20,
  })});
  const list = 'https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=' + video;
  const op = visualOperation({[list+'&cursor=0&count=20']:data('第一批',1),[list+'&cursor=20&count=20']:data('第二批',0)});
  class Client extends PublicClient { override operation() { return op; } }
  const world = new SurfingWorld(context(),new Client());
  const tool = world.tools().find(x => x.name === 'surfing_read_video')!;
  const read = async (args:Record<string,unknown>) => result(await tool.handler(args,{role:'test',log:{} as never}));
  try {
    const target = {video:'https://www.tiktok.com/@example/video/'+video, mode:'comments'};
    const first = await read(target);
    expect(first.text.startsWith('视频评论：TikTok\n\n用户：第一批')).toBe(true);
    expect(first.text).not.toContain('https://');
    const args = {...target,cursor:first.nextCursor};
    const second = await read(args);
    expect(second.text).toContain('第二批');
    expect(second.nextCursor).toBeUndefined();
    expect(await read(args)).toEqual(second);
    expect(op.requests).toHaveLength(2);
  } finally { await world.stop(); }
});

test('TikTok 全空批次可以续读，同批长评论按完整条目分页', async () => {
  const id = '1234567890123456789';
  const list = 'https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=' + id;
  const first = '甲'.repeat(1100);
  const last = '乙\n\n' + '🌌丙'.repeat(700);
  const data = (texts: string[], more: number) => ({type:'application/json',body:JSON.stringify({
    status_code:0, comments:texts.map(text => ({text})), has_more:more, cursor:20,
  })});
  const op = visualOperation({[list+'&cursor=0&count=20']:data(['', '  '],1),
    [list+'&cursor=20&count=20']:data([first,'',last],0)});
  class Client extends PublicClient { override operation() { return op; } }
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const world = new SurfingWorld(ctx,new Client());
  const tool = world.tools().find(x => x.name === 'surfing_read_video')!;
  const read = async (cursor?:string) => result(await tool.handler({
    video:'https://www.tiktok.com/@example/video/'+id, mode:'comments', cursor,
  },{role:'test',log:{} as never}));
  try {
    const empty = await read();
    expect(empty.content).toBe('本页没有文字评论。');
    const one = await read(empty.nextCursor);
    expect(one.content.trim()).toBe('用户：'+first);
    const two = await read(one.nextCursor);
    expect(two.content).toBe('用户：'+last);
    expect(two.nextCursor).toBeUndefined();
    expect(op.requests).toHaveLength(2);
  } finally { await world.stop(); }
});

test('截图带 mode visual 点击时按引用执行按钮操作', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<button onclick="this.textContent=\'Done\'">Start</button>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://example.org:${(server.address() as AddressInfo).port}/buttons`;
  const ctx = context();
  ctx.cfg.network.proxyCompatibility = true;
  ctx.cfg.network.customProxyRanges = '127.0.0.0/8';
  const world = new SurfingWorld(ctx, new PublicClient(async () => [{ address: '127.0.0.1', family: 4 }]));
  const tool = world.tools()[0];
  const call = { role: 'test', log: {} as never };
  try {
    const first = result(await tool.handler({ url, mode: 'visual' }, call));
    const clicked = await tool.handler({ pageRef: first.pageRef, buttonId: 'B1', mode: 'visual' }, call);
    expect(clicked).toMatchObject({ text: expect.stringContaining('[B1] Done'), blobs: [expect.objectContaining({ mime: 'image/png' })] });
  } finally { await world.stop(); server.close(); }
});

test('视觉工具回执携带图片，PDF pageRef 翻页复用原件且不改变旧回执', async () => {
  const url = 'https://example.org/document.pdf';
  const operation = visualOperation({ [url]: { type: 'application/pdf', body: pdfFixture() },
    'https://example.org/image.png': { type: 'image/png', body: png } });
  class VisualClient extends PublicClient { override operation() { return operation; } }
  const world = new SurfingWorld(context(), new VisualClient());
  const tool = world.tools()[0];
  const call = { role: 'test', log: {} as never };
  const invoke = async (args: Record<string, unknown>) => {
    const out = await tool.handler(args, call);
    if (typeof out === 'string') throw new Error('Expected image outcome');
    expect(out.failed).toBeUndefined();
    return out;
  };
  try {
    const first = await invoke({ url });
    const ref = receipt(first.text).pageRef!;
    expect(first.blobs?.[0]).toMatchObject({ mime: 'image/png' });
    const second = await invoke({ pageRef: ref, page: 2 });
    expect(second.text).toContain('第 2/2 页');
    expect(second.blobs).toHaveLength(1);
    expect(operation.requests).toEqual([url]);
    expect((await invoke({ pageRef: ref })).blobs).toEqual(first.blobs);
    const image = await invoke({ url: 'https://example.org/image.png' });
    expect(Buffer.from((image.blobs![0] as { bytes: Uint8Array }).bytes)).toEqual(png);
    const invalid = await tool.handler({ pageRef: ref, cursor: ref, page: 2 }, call);
    expect(invalid).toMatchObject({ failed: true });
  } finally { await world.stop(); }
});

test('按钮打开的固定对话框留在截图里，关闭键列入按钮清单，用 pageRef 和 buttonId 点击后关闭', async () => {
  const url = 'https://example.org/dialog';
  const html = `<meta charset="utf-8"><title>首页</title><style>body{margin:0}
    .mask{position:fixed;inset:0;background:rgba(0,0,0,.5)} .box{position:absolute;left:200px;top:150px;width:400px;height:300px;background:#fff}</style>
    <button onclick="document.querySelector('.mask').hidden = false; document.title = '对话框'">打开对话框</button>
    <div class="mask" hidden><div class="box"><button aria-label="关闭" onclick="this.closest('.mask').remove(); document.title = '已关闭'">x</button></div></div>`;
  const operation = visualOperation({ [url]: { type: 'text/html', body: html } });
  class VisualClient extends PublicClient { override operation() { return operation; } }
  const world = new SurfingWorld(context(), new VisualClient());
  Reflect.set(world, 'pages', new PageReader(fixtureRenderer(operation)));
  const tool = world.tools()[0];
  const call = { role: 'test', log: {} as never };
  const invoke = async (args: Record<string, unknown>) => {
    const out = await tool.handler(args, call);
    if (typeof out === 'string') throw new Error('Expected image outcome');
    expect(out.failed, out.text).toBeUndefined();
    expect(out.blobs).toHaveLength(1);
    return out;
  };
  try {
    const first = await invoke({ url, mode: 'visual' });
    expect(first.text).toContain('[B1] 打开对话框');
    const opened = await invoke({ pageRef: receipt(first.text).pageRef, buttonId: 'B1' });
    expect(opened.text).toContain('网页：对话框');
    expect(opened.text).toContain('[B1] 关闭');
    expect(opened.text).not.toContain('打开对话框');
    const closed = await invoke({ pageRef: receipt(opened.text).pageRef, buttonId: 'B1' });
    expect(closed.text).toContain('网页：已关闭');
    expect(closed.text).toContain('[B1] 打开对话框');
    expect(closed.text).not.toContain('[B1] 关闭');
  } finally { await world.stop(); }
});

test('独立 World 无需凭证即可提供工具和可调配置', () => {
  const world = new SurfingWorld(context());
  expect(world.tools().map(x=>x.name)).toEqual(['surfing_read_page','surfing_read_bili','surfing_search_bili','surfing_search_all','surfing_read_video']);
  const fields = SURFING_CONFIG_GROUPS.flatMap(group => Object.keys(group.schema.properties));
  expect(fields).toContain('worlds.surfing.reading.maxResponseEstimatedTokens');
  expect(fields).toContain('worlds.surfing.bili.maxSubtitleRetries');
  expect(fields).toContain('worlds.surfing.bili.subtitleRetryDelayMs');
  expect(fields.some(field => /login|cookie|apiKey|summaryModel/i.test(field))).toBe(false);
  expect(world.webUi().config).toBeUndefined();
  expect(world.webUi().panels).toEqual([{ id: 'config', title: '配置' }]);
  expect(world.webUi().invoke).toBeTypeOf('function');
  const first = SURFING.defaults(), second = SURFING.defaults();
  first.reading.maxResponseEstimatedTokens = 1024;
  expect(second.reading.maxResponseEstimatedTokens).toBe(SURFING_DEFAULTS.reading.maxResponseEstimatedTokens);
});

test('已有配置缺少新增重试配置时补默认值，保留原阅读配置', () => {
  const ctx = context(); const bili = ctx.cfg.bili as Partial<SurfingConfigSection['bili']>;
  delete bili.maxSubtitleRetries; delete bili.subtitleRetryDelayMs;
  ctx.cfg.reading.maxResponseEstimatedTokens = 2048;
  new SurfingWorld(ctx);
  expect(ctx.cfg.bili).toEqual(SURFING_DEFAULTS.bili);
  expect(ctx.cfg.reading.maxResponseEstimatedTokens).toBe(2048);
});

test('错误回执也受完整返回上限约束', async () => {
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const world = new SurfingWorld(ctx);
  const tool = world.tools()[0];
  const outcome = await tool.handler({ url: 'http://localhost/' }, { role: 'test', log: {} as never });
  const result = typeof outcome === 'string' ? { text: outcome } : outcome;
  expect(result.failed).toBe(true);
  expect(result.text).toMatch(/^\[tool failed\] .*公开域名/);
  expect(result.text).not.toMatch(/hasMore|sourceTruncated|estimatedTokens|null|\{.*status/);
  expect(estimateTokens(result.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
});

test('World 热调返回量后沿原位置续读，续读不访问平台', async () => {
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const fixture = new PlatformFixture(); fixture.subtitleTail = '原文🌌'.repeat(2000);
  const world = new SurfingWorld(ctx,new FixtureClient(fixture));
  const tool = world.tools()[1]; const call = {role:'test',log:{} as never};
  let receipt = result(await tool.handler({bvid:'BV1aa411a7aa'},call));
  let content = receipt.content; expect(receipt.nextCursor).toBeTruthy();
  expect(estimateTokens(receipt.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
  fixture.offline = true;
  ctx.cfg.reading.maxResponseEstimatedTokens = 2048; ctx.cfg.bili.subtitleGroupSec = 1;
  while(receipt.nextCursor) {
    receipt = result(await tool.handler({bvid:'BV1aa411a7aa',cursor:receipt.nextCursor},call));
    expect(receipt.failed).toBe(false);
    expect(estimateTokens(receipt.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
    content += receipt.content;
  }
  const original = '[00:00–00:01] 开头。\n\n[00:31–00:32] '+fixture.subtitleTail+'\n\n';
  expect(content.slice(0, original.length)).toBe(original);
  expect(content).toContain('cid: 201');
  expect(receipt.text).not.toContain('https://');
  await world.stop();
});

test('搜索仅在跨远端页时请求平台，重放边界游标返回相同材料', async () => {
  const fixture = new PlatformFixture(); const world = new SurfingWorld(context(),new FixtureClient(fixture));
  const tool = world.tools()[2]; const call = {role:'test',log:{} as never};
  const first = result(await tool.handler({query:'竞赛'},call));
  const second = result(await tool.handler({query:'竞赛',cursor:first.nextCursor},call));
  expect(first.content).toContain('第1页'); expect(second.content).toContain('第2页');
  expect(second.nextCursor).toBeUndefined();
  expect(second.text).not.toContain('https://');
  fixture.offline = true;
  const replay = result(await tool.handler({query:'竞赛',cursor:first.nextCursor},call));
  expect(replay).toEqual(second); expect(fixture.searchPages).toEqual([1,2]);
  await world.stop();
});

test('同词搜索各自沿用首批来源，网页翻页不重试接口，重放游标复用快照', async () => {
  class SearchFixture extends PlatformFixture {
    pages: number[] = [];
    override async get(url: string) {
      const target = new URL(url);
      if (target.hostname !== 'search.bilibili.com') return super.get(url);
      const page = Number(target.searchParams.get('page'));
      this.pages.push(page);
      const html = `<script>window.__pinia=(function(a,b,c,d){return {searchResponse:{searchAllResponse:{
        page:a,numPages:2,result:[{result_type:"bili_user",data:[{}]},{result_type:b,data:[
          {type:"ketang",bvid:""},{type:b,aid:123,bvid:c,title:"网页第${page}页 <em>比赛</em> &amp; 说明",author:d,duration:"1:20"}
        ]}]}}}}(${page},"video","BV1aa411a7aa","作者"))</script>`;
      return { url, status: 200, headers: {}, body: Buffer.from(html) };
    }
  }
  const fixture = new SearchFixture();
  const world = new SurfingWorld(context(), new FixtureClient(fixture));
  const query = '竞赛';
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    result(await world.tools().find(tool => tool.name === name)!.handler({ query, ...args }, { role: 'test', log: {} as never }));
  try {
    fixture.searchJson = { code: 0, data: { v_voucher: 'verification' } };
    const web = await call('surfing_search_bili');
    expect(web.content).toContain('网页第1页 比赛 & 说明\nBV: BV1aa411a7aa；UP主：作者；时长：1:20');
    expect(web.nextCursor).toBeDefined();
    const all = await call('surfing_search_all', { sources: ['bili'] });
    expect(all.content).toContain('网页第1页 比赛 & 说明｜作者｜1:20｜BV1aa411a7aa');
    fixture.searchJson = undefined;
    const api = await call('surfing_search_bili');
    expect(api.content).toContain('第1页 比赛 & 说明');
    const args = { cursor: web.nextCursor };
    const second = await call('surfing_search_bili', args);
    expect(second.content).toContain('网页第2页');
    expect(second.nextCursor).toBeUndefined();
    expect(await call('surfing_search_bili', args)).toEqual(second);
    fixture.searchJson = { code: -352 };
    const blocked = await call('surfing_search_bili', { cursor: api.nextCursor });
    expect(blocked.failed).toBe(true);
    expect(blocked.text).toContain('重新搜索');
    expect(fixture.searchPages).toEqual([1, 1, 1, 2]);
    expect(fixture.pages).toEqual([1, 1, 2]);
  } finally { await world.stop(); }
});

test('视频信息返回 -400 时，概览、网页和简介都提示核对视频编号和原页', async () => {
  const fixture = new PlatformFixture();
  fixture.viewJson = { code: -400, message: '请求错误' };
  const world = new SurfingWorld(context(), new FixtureClient(fixture));
  const video = 'BV1aa411a7aa';
  try {
    for (const [name, args, id] of [
      ['surfing_read_video', { video, mode: 'overview' }, video],
      ['surfing_read_page', { url: 'https://www.bilibili.com/video/' + video, mode: 'text' }, video],
      ['surfing_read_bili', { aid: 100, mode: 'info' }, 'av100'],
    ] as const) {
      const tool = world.tools().find(item => item.name === name)!;
      const error = result(await tool.handler(args, { role: 'test', log: {} as never }));
      expect(error.failed).toBe(true);
      expect(error.text).toContain('-400');
      expect(error.text).toContain(`核对视频编号 ${id}`);
      expect(error.text).toContain('原视频页');
    }
  } finally { await world.stop(); }
});

test('长简介在预算内从缓存续读，无字幕也能完整恢复原文', async () => {
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const fixture = new PlatformFixture(); fixture.description = '简介原文🌌\n'.repeat(1500); fixture.emptyResponses = Infinity;
  const world = new SurfingWorld(ctx, new FixtureClient(fixture));
  const tool = world.tools().find(tool => tool.name === 'surfing_read_bili')!;
  const call = { role: 'test', log: {} as never }; const args = { bvid: 'BV1aa411a7aa', mode: 'info' };
  try {
    let page = result(await tool.handler({ ...args, cid: 999 }, call)); let content = page.content;
    expect(page.failed).toBe(false); expect(page.nextCursor).toBeTruthy();
    fixture.offline = true;
    while (page.nextCursor) {
      expect(estimateTokens(page.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
      page = result(await tool.handler({ ...args, cursor: page.nextCursor }, call));
      expect(page.failed).toBe(false); content += page.content;
    }
    expect(content.startsWith(fixture.description + '\n\n')).toBe(true);
    expect(content).toContain('cid: 201'); expect(fixture.nativeRequests).toBe(0);
  } finally { await world.stop(); }
});

test('长评论先读完缓存原文，再取得平台下一批；重放边界不重复请求', async () => {
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const fixture = new PlatformFixture(); fixture.commentBody = '评论正文🌌\n'.repeat(1200);
  const world = new SurfingWorld(ctx, new FixtureClient(fixture));
  const tool = world.tools().find(tool => tool.name === 'surfing_read_bili')!;
  const args = { bvid: 'BV1aa411a7aa', mode: 'comments' }; const call = { role: 'test', log: {} as never };
  try {
    let page = result(await tool.handler(args, call)); let firstBatch = page.content;
    expect(firstBatch).toContain('置顶原文。');
    expect(firstBatch).not.toContain('#200：');
    let boundary: string | undefined;
    while (page.nextCursor) {
      expect(page.failed).toBe(false);
      expect(estimateTokens(page.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
      const cursor = page.nextCursor;
      page = result(await tool.handler({ ...args, cid: 999, cursor }, call));
      if (fixture.commentRequests.length > 1) { boundary = cursor; break; }
      firstBatch += page.content;
    }
    expect(firstBatch).toContain(fixture.commentBody); expect(firstBatch).not.toContain('楼中楼预览');
    expect(page.content).toContain('后续评论。'); expect(page.nextCursor).toBeUndefined();
    expect(fixture.commentRequests.map(request => request.position)).toEqual([0, 7]);
    fixture.offline = true;
    expect(result(await tool.handler({ ...args, cursor: boundary }, call))).toEqual(page);
  } finally { await world.stop(); }
});

test('评论边界并发续读只取得一份后续材料', async () => {
  const fixture = new PlatformFixture(); const world = new SurfingWorld(context(), new FixtureClient(fixture));
  const tool = world.tools().find(tool => tool.name === 'surfing_read_bili')!;
  const args = { bvid: 'BV1aa411a7aa', mode: 'comments' }; const call = { role: 'test', log: {} as never };
  try {
    const first = result(await tool.handler(args, call));
    const [left, right] = (await Promise.all([tool.handler({ ...args, cursor: first.nextCursor }, call),
      tool.handler({ ...args, cursor: first.nextCursor }, call)])).map(result);
    expect(left).toEqual(right); expect(left.content).toContain('后续评论。');
    expect(fixture.commentRequests.map(request => request.position)).toEqual([0, 7]);
  } finally { await world.stop(); }
});

test('评论游标绑定视频、排序、根评论和工具；非法参数不发请求', async () => {
  const fixture = new PlatformFixture(); const world = new SurfingWorld(context(), new FixtureClient(fixture));
  const comments = world.tools().find(tool => tool.name === 'surfing_read_bili')!;
  const args = { bvid: 'BV1aa411a7aa', mode: 'comments' }; const call = { role: 'test', log: {} as never };
  try {
    const first = result(await comments.handler(args, call)); const requests = fixture.requests;
    for (const changed of [{ ...args, bvid: 'BV1aa411a7ab' }, { ...args, sort: 'time' }, { ...args, root: '123' }]) {
      const failure = result(await comments.handler({ ...changed, cursor: first.nextCursor }, call));
      expect(failure.failed).toBe(true); expect(failure.text).toContain('不匹配');
    }
    expect(result(await comments.handler({ ...args, mode: 'info', cursor: first.nextCursor }, call)).failed).toBe(true);
    expect(result(await comments.handler({ bvid: args.bvid, cursor: first.nextCursor }, call)).failed).toBe(true);
    for (const changed of [{ root: 123 }, { root: '../bad' }, { sort: 'unknown' }, { root: '123', sort: 'unknown' },
      { mode: 'unknown' }, { mode: 'info', sort: 'hot' }, { mode: undefined, root: '123' }])
      expect(result(await comments.handler({ ...args, ...changed }, call)).failed).toBe(true);
    expect(fixture.requests).toBe(requests);
  } finally { await world.stop(); }
});

test('楼中楼带排序读取，续读时可省略排序', async () => {
  const fixture = new PlatformFixture();
  const world = new SurfingWorld(context(), new FixtureClient(fixture));
  const tool = world.tools().find(tool => tool.name === 'surfing_read_bili')!;
  const args = { bvid: 'BV1aa411a7aa', mode: 'comments', root: '123' };
  const call = { role: 'test', log: {} as never };
  try {
    const first = result(await tool.handler({ ...args, sort: 'time' }, call));
    expect(first.content).toContain('楼中楼第1页。');
    expect(first.nextCursor).toBeDefined();
    const second = result(await tool.handler({ ...args, cursor: first.nextCursor }, call));
    expect(second.content).toContain('楼中楼第2页。');
    expect(fixture.commentRequests).toEqual([
      { position: 1, sort: 'thread', root: args.root },
      { position: 2, sort: 'thread', root: args.root },
    ]);
  } finally { await world.stop(); }
});

test('同一搜索边界并发续读只获取一份下一页快照', async () => {
  class RacingFixture extends PlatformFixture {
    generation = 0;
    override async get(url: string) {
      const target = new URL(url);
      if (!target.pathname.endsWith('/search/type') || target.searchParams.get('page')!=='2') return super.get(url);
      const generation = ++this.generation; await new Promise(resolve=>setTimeout(resolve,20));
      const response = await super.get(url); const body = JSON.parse(response.body.toString());
      body.data.result[0].title = '第2页第'+generation+'次快照';
      return {...response,body:Buffer.from(JSON.stringify(body))};
    }
  }
  const fixture = new RacingFixture(); const world = new SurfingWorld(context(),new FixtureClient(fixture));
  const tool = world.tools()[2]; const call = {role:'test',log:{} as never};
  const first = result(await tool.handler({query:'竞赛'},call)); const args = {query:'竞赛',cursor:first.nextCursor};
  const [left,right] = (await Promise.all([tool.handler(args,call),tool.handler(args,call)])).map(result);
  expect(left).toEqual(right); expect(left.content).toContain('第1次快照');
  expect(fixture.searchPages).toEqual([1,2]);
  expect(result(await tool.handler(args,call))).toEqual(left);
  await world.stop();
});

test('取消首个搜索等待者后，其他调用可在自己的时限内继续', async () => {
  class SlowFixture extends PlatformFixture {
    override async get(url:string) {
      if (new URL(url).searchParams.get('page')==='2') await new Promise(resolve=>setTimeout(resolve,40));
      return super.get(url);
    }
  }
  const fixture = new SlowFixture(); const world = new SurfingWorld(context(),new FixtureClient(fixture));
  const tool = world.tools()[2]; const call = {role:'test',log:{} as never};
  const page = result(await tool.handler({query:'竞赛'},call)); const args={query:'竞赛',cursor:page.nextCursor};
  const controller = new AbortController();
  const first = tool.handler(args,{...call,signal:controller.signal}); const second = tool.handler(args,call);
  setTimeout(()=>controller.abort(),5);
  const [cancelled,complete] = (await Promise.all([first,second])).map(result);
  expect(cancelled.failed).toBe(true); expect(complete.failed).toBe(false);
  expect(complete.content).toContain('第2页');
  expect(result(await tool.handler(args,call))).toEqual(complete);
  await world.stop();
});

test.each([
  { name: 'surfing_read_page', args: { url: 'https://example.org/article' } },
  { name: 'surfing_read_bili', args: { bvid: 'BV1aa411a7aa' } },
  { name: 'surfing_search_bili', args: { query: '竞赛' } },
  { name: 'surfing_read_bili', args: { bvid: 'BV1aa411a7aa', mode: 'info' } },
  { name: 'surfing_read_bili', args: { bvid: 'BV1aa411a7aa', mode: 'comments' } },
  { name: 'surfing_search_all', args: { query: '竞赛' } },
])('interrupt 取消 $name 的在途读取，回执之后投递新事件', async ({ name, args }) => {
  let waiting = false;
  class WaitingFixture extends PlatformFixture {
    override get(): ReturnType<PlatformFixture['get']> {
      waiting = true;
      return new Promise(() => {});
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'surfing-interrupt-'));
  const world = new SurfingWorld(context(), new FixtureClient(new WaitingFixture()));
  const cfg = { ...structuredClone(CORE_DEFAULTS), timezone: 'UTC' };
  const bus = new WakeBus(cfg.batching);
  const session = new SessionLog(dir);
  const store = new JsonlEventStore({ dataDir: dir, run: 'r-20260101-000000-0001' });
  const decl: SessionDecl = {
    id: 'main', label: 'main', persistent: true, receivesEvents: true,
    eventDelivery: 'user', rounds: () => ({ soft: 3, hard: 4 }), tools: () => world.tools(),
  };
  const persona: Persona = {
    memoryDir: dir,
    blobs: { put: () => { throw new Error('No attachments in this test'); }, get: () => null, list: () => [] },
    attach() {}, systemSegments: async () => [], declareSessions: () => [decl],
  };
  let requested = false;
  let resumed: readonly ContextRecord[] | undefined;
  const origin = { instance: 'test', module: 'test', model: 'test', compatibilityDomain: 'test' };
  const llm: ResponseClient = {
    async respond(request, options) {
      const response = createResponse(requested ? 'resumed' : 'reading', request);
      response.status = 'completed';
      if (!requested) {
        requested = true;
        response.output = [{
          type: 'function_call', id: 'fc_read', call_id: 'read', name,
          arguments: JSON.stringify(args), status: 'completed',
        }];
      } else {
        resumed = options?.context;
      }
      return {
        response, origin,
        attempts: [{
          id: response.id, generationId: response.id, ordinal: 0, origin,
          startedAt: new Date().toISOString(), elapsedMs: 0, requestId: null, responseId: response.id,
          outcome: 'completed', status: 200, serviceTier: null, meters: unknownMeters(), charges: [],
        }],
      };
    },
  };
  const loop = new MainLoop({
    cfg, llm, persona, decl, bus, session, store, state: new CoreState(dir), log: nullLogger(),
    spec: () => ({ model: 'test', thinking: false }),
    context: { hardTokens: () => null, estimateTokens: () => 0, contextOverflow: () => false },
    blobs: { intern: () => undefined }, worlds: { all: () => [world], visible: () => [world] },
    onWorldFailed: (_world, detail) => { throw new Error(`Unexpected World failure: ${detail}`); },
  });
  bus.setPreemptHandler(trigger => {
    if (trigger === 'interrupt') loop.interruptCurrentRound();
    else loop.abortCurrentRound();
  });
  const event = (text: string) => store.append({
    type: 'test.message', source: 'test', origin: 'external', ts: new Date().toISOString(), text,
  });
  const running = loop.run();
  try {
    bus.push({ event: event('开始读取') }, { trigger: 'flush' });
    await vi.waitFor(() => expect(waiting).toBe(true));
    bus.push({ event: event('停止读取') }, { trigger: 'interrupt' });
    await vi.waitFor(() => expect(resumed).toBeDefined());
    const receiptIndex = resumed!.findIndex(entry => entry.item.type === 'function_call_output'
      && entry.item.call_id === 'read');
    expect(receiptIndex).toBeGreaterThanOrEqual(0);
    expect(itemText(resumed![receiptIndex].item)).toContain(INTERRUPTED_WHILE_RUNNING);
    const eventIndex = resumed!.findIndex(entry => itemText(entry.item).includes('停止读取'));
    expect(eventIndex).toBeGreaterThan(receiptIndex);
  } finally {
    loop.stop();
    await running;
    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

class PageFixtureClient extends PublicClient {
  requests: string[] = [];
  offline = false;
  constructor(private readonly html: Record<string, string>) { super(async () => [{ address: '127.0.0.1', family: 4 }]); }
  override operation(limits: NetworkLimits, parent?: AbortSignal) {
    const guarded = super.operation(limits, parent);
    return { signal: guarded.signal, downloadedBytes: 0, close: () => guarded.close(), connect: guarded.connect.bind(guarded), accountBytes: guarded.accountBytes.bind(guarded), useVisualLimit: guarded.useVisualLimit.bind(guarded), postJson: guarded.postJson.bind(guarded), get: async (input: string) => {
      const url = validatePublicUrl(input);
      if (url.hostname !== 'example.org') return guarded.get(input);
      this.requests.push(url.pathname);
      if (this.offline) throw new Error('fixture offline');
      return { url: url.href, status: this.html[url.pathname] ? 200 : 404, headers: { 'content-type': 'text/html' },
        body: Buffer.from(this.html[url.pathname] ?? '') };
    } };
  }
}

test('主agent按正文编号打开目标页，目标 pageRef 续读不再请求网络', async () => {
  const ctx = context(); ctx.cfg.reading.maxResponseEstimatedTokens = 1024;
  const client = new PageFixtureClient({
    '/article': '<title>文章</title><nav><a href="/menu">菜单</a></nav><main><p>详情参见<a href="/guide#install">安装指南</a>。</p></main>',
    '/guide': `<title>指南</title><main><h2 id="install">安装</h2><p>${'正文🌌'.repeat(2000)}<a href="/last">末尾资料</a></p><h2>其他章节</h2><p>未选中。</p></main>`,
    '/last': '<main><p>最后一页。</p></main>',
  });
  const world = new SurfingWorld(ctx, client); const call = { role: 'test', log: {} as never };
  const read = world.tools().find(x => x.name === 'surfing_read_page')!;
  try {
    const first = result(await read.handler({ url: 'https://example.org/article' }, call));
    expect(first.failed).toBe(false); expect(first.content).toContain('安装指南 [L1]');
    expect(first.text).not.toMatch(/菜单|https?:\/\//);
    let target = result(await read.handler({ pageRef: first.pageRef, linkId: 'L1' }, call));
    expect(target.failed).toBe(false); expect(target.pageRef).not.toBe(first.pageRef);
    expect(target.nextCursor).toBeTruthy(); expect(target.text).toContain('章节：install');
    let restored = target.content; const targetRef = target.pageRef;
    client.offline = true;
    ctx.cfg.reading.maxResponseEstimatedTokens = 2048;
    while (target.nextCursor) {
      const args = { pageRef: targetRef, cursor: target.nextCursor };
      target = result(await read.handler(args, call));
      expect(result(await read.handler({ ...args, mode: 'visual' }, call))).toEqual(target);
      expect(target.failed).toBe(false); expect(target.pageRef).toBe(targetRef);
      expect(estimateTokens(target.text)).toBeLessThanOrEqual(ctx.cfg.reading.maxResponseEstimatedTokens);
      restored += target.content;
    }
    expect(restored).toBe('## 安装\n\n' + '正文🌌'.repeat(2000) + '末尾资料 [L1]\n\n');
    expect(restored).not.toContain('未选中');
    expect(client.requests).toEqual(['/article', '/guide']);
    const mismatch = result(await read.handler({ pageRef: first.pageRef, cursor: targetRef }, call));
    expect(mismatch.failed).toBe(true); expect(mismatch.text).toContain('不匹配');
    client.offline = false;
    const last = result(await read.handler({ pageRef: targetRef, linkId: 'L1' }, call));
    expect(last.failed).toBe(false); expect(last.content).toContain('最后一页。');
  } finally { await world.stop(); }
});

test('打开编号链接继续拒绝解析到内网的域名，无效编号不发出请求', async () => {
  const client = new PageFixtureClient({ '/article': '<main><p><a href="https://inside.example.net/">相关资料</a><a href="http://127.0.0.1/">本机</a></p></main>' });
  const world = new SurfingWorld(context(), client); const call = { role: 'test', log: {} as never };
  const read = world.tools().find(x => x.name === 'surfing_read_page')!;
  try {
    const page = result(await read.handler({ url: 'https://example.org/article' }, call));
    expect(page.content).toContain('相关资料 [L1]'); expect(page.content).not.toContain('[L2]');
    const blocked = result(await read.handler({ pageRef: page.pageRef, linkId: 'L1' }, call));
    expect(blocked.failed).toBe(true); expect(blocked.text).toContain('公网地址');
    const missing = result(await read.handler({ pageRef: page.pageRef, linkId: 'L99' }, call));
    expect(missing.failed).toBe(true); expect(missing.text).toContain('没有此链接编号');
    expect(client.requests).toEqual(['/article']);
  } finally { await world.stop(); }
});

test('统一网页入口拒绝打开链接与续读参数混用，不请求目标页', async () => {
  const client = new PageFixtureClient({ '/article': '<main><p><a href="/next">下一页</a></p></main>' });
  const world = new SurfingWorld(context(), client); const call = { role: 'test', log: {} as never };
  const read = world.tools().find(x => x.name === 'surfing_read_page')!;
  try {
    const page = result(await read.handler({ url: 'https://example.org/article' }, call));
    for (const args of [
      { pageRef: page.pageRef, linkId: 'L1', cursor: page.pageRef },
      { url: 'https://example.org/article', linkId: 'L1' },
      { url: 'https://example.org/article', pageRef: page.pageRef },
      { pageRef: page.pageRef, linkId: 1 },
    ]) {
      const invalid = result(await read.handler(args, call));
      expect(invalid.failed).toBe(true); expect(invalid.text).toMatch(/^\[tool failed\]/);
    }
    expect(client.requests).toEqual(['/article']);
    const replay = result(await read.handler({ pageRef: page.pageRef }, call));
    expect(replay).toEqual(page);
  } finally { await world.stop(); }
});

test('有文字评论读取器时读取失败照实报错，不改用截图', async () => {
  class Failing extends PublicClient { override operation() {
    const op = visualOperation({});
    op.get = async url => ({ url, status: 403, headers: {}, body: Buffer.alloc(0) });
    return op;
  } }
  const failing = new SurfingWorld(context(), new Failing());
  const video = failing.tools().find(x => x.name === 'surfing_read_video')!;
  try {
    const failure = result(await video.handler({ video: 'https://www.tiktok.com/@user/video/7300000000000000001', mode: 'comments' },
      { role: 'test', log: {} as never }));
    expect(failure.failed).toBe(true); expect(failure.text).toBe('[tool failed] TikTok 未提供公开评论。');
    expect(failure.text).not.toContain('pageRef');
  } finally { await failing.stop(); }
});
