import { expect, test } from 'vitest';
import { BiliClient, biliKey, parseSubtitleTracks, resolveSubtitleUrl } from '../src/bili.ts';
import { SURFING_DEFAULTS } from '../src/config.ts';
import { DownloadLimitError, type GetOptions } from '../src/network.ts';
import { PlatformFixture } from './platform-fixture.ts';

test('未登录 nav 仍能取得原生字幕并保留后文、分P与来源', async () => {
  const result = await new BiliClient().read({bvid:'BV1aa411a7aa'},new PlatformFixture(),30);
  expect(result.scope).toMatchObject({aid:100,cid:200,page:1,language:'ai-zh',isAi:true});
  expect(result.units.filter(x=>x.kind==='text').map(x=>x.text).join('')).toContain('末尾结论。');
  expect(result.units.filter(x=>x.kind==='part')).toHaveLength(2);
  expect(result.sentenceTimes).toEqual([{from:0,to:1},{from:31,to:32}]);
});

test('原生空轨道按配置最多尝试三次，最终仅报告本次未取得字幕', async () => {
  const fixture = new PlatformFixture(); fixture.emptyResponses = Infinity;
  const retries = { ...SURFING_DEFAULTS.bili, subtitleRetryDelayMs: 100 };
  await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30,retries))
    .rejects.toMatchObject({kind:'no_subtitle', message: '本次未取得 P1 字幕（已尝试3次）。'});
  expect(fixture.nativeRequests).toBe(retries.maxSubtitleRetries + 1);
  expect(fixture.nativeAtMs[1]-fixture.nativeAtMs[0]).toBeGreaterThanOrEqual(retries.subtitleRetryDelayMs);
  expect(fixture.nativeAtMs[2]-fixture.nativeAtMs[1]).toBeGreaterThanOrEqual(retries.subtitleRetryDelayMs * 2);
});

test('原生暂时空轨道可在一次重试后取得正文', async () => {
  const fixture = new PlatformFixture(); fixture.emptyResponses = 1;
  const result = await new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30,{ ...SURFING_DEFAULTS.bili, subtitleRetryDelayMs: 100 });
  expect(result.units.filter(x=>x.kind==='text').map(x=>x.text).join('')).toContain('开头。');
  expect(fixture.nativeRequests).toBe(2);
});

test('关闭空字幕重试时只请求一次', async () => {
  const fixture = new PlatformFixture(); fixture.emptyResponses = Infinity;
  await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30,{ ...SURFING_DEFAULTS.bili, maxSubtitleRetries: 0 }))
    .rejects.toMatchObject({kind:'no_subtitle'});
  expect(fixture.nativeRequests).toBe(1);
});

test('轨道存在但正文暂为空时也重试并保留后来取得的原句', async () => {
  const fixture = new PlatformFixture(); fixture.emptySubtitleBodies = 2;
  const result = await new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30,{ ...SURFING_DEFAULTS.bili, subtitleRetryDelayMs: 100 });
  expect(result.units.some(unit=>unit.kind==='text'&&unit.text.includes('末尾结论。'))).toBe(true);
  expect(fixture.nativeRequests).toBe(3); expect(fixture.subtitleRequests).toBe(3);
});

test('明确拒绝和协议错误都不进行空字幕重试', async () => {
  for (const status of [403,429]) {
    const fixture = new PlatformFixture(); fixture.nativeStatus = status;
    await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30)).rejects.toMatchObject({kind:'access_denied'});
    expect(fixture.nativeRequests).toBe(1);
  }
  const fixture = new PlatformFixture(); fixture.nativeJson = {code:0,data:{}};
  await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30)).rejects.toMatchObject({kind:'protocol_error'});
  expect(fixture.nativeRequests).toBe(1);
});

test('重试等待响应同一次读取的超时，不发起后续请求', async () => {
  const fixture = new PlatformFixture(); fixture.emptyResponses = Infinity;
  Object.defineProperty(fixture,'signal',{value:AbortSignal.timeout(40)});
  await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30)).rejects.toMatchObject({name:'AbortError'});
  expect(fixture.nativeRequests).toBe(1);
});

test.each([{bvid:'BV1aa411a7aa',cid:201},{aid:100,cid:201},{url:'https://www.bilibili.com/video/BV1aa411a7aa/?p=2'},{url:'https://b23.tv/short'}])('指定分P与短链均使用所选正文 %j', async input => {
  const fixture = new PlatformFixture(); fixture.manual = true;
  const result = await new BiliClient().read(input,fixture,30);
  expect(result.scope).toMatchObject({page:2,cid:201,isAi:false});
  expect(result.units.filter(x=>x.kind==='text').map(x=>x.text).join('')).toContain('附录说明。');
});

test.each([{bvid:'BV1aa411a7aa',aid:101},{cid:200},{url:'https://www.bilibili.com/read/cv1'},
  {bvid:'BV1aa411a7aa',cid:200,url:'https://www.bilibili.com/video/BV1aa411a7aa/?p=2'},
  {url:'https://www.bilibili.com/video/BV1aa411a7aa/?p=1&p=2'}])('拒绝身份冲突或不能定位视频的参数 %j', async input => {
  await expect(new BiliClient().read(input,new PlatformFixture(),30)).rejects.toMatchObject({kind:'invalid_input'});
});

test('协议变化与匿名拒绝采用不同状态', async () => {
  for (const [body,kind] of [[{code:0,data:{}},'protocol_error'],[{code:-101},'access_denied']] as const) {
    const fixture = new PlatformFixture(); fixture.nativeJson = body;
    await expect(new BiliClient().read({bvid:'BV1aa411a7aa'},fixture,30)).rejects.toMatchObject({kind});
  }
});

test('搜索返回可交给读取工具的身份，并解码标题', async () => {
  const fixture = new PlatformFixture(); const client = new BiliClient();
  const first = await client.search('竞赛',1,fixture);
  expect(first.nextBatch).toBe(2);
  expect(first.units[0]).toMatchObject({kind:'result',value:{bvid:'BV1aa411a7aa',title:'第1页 比赛 & 说明'}});
  const second = await client.search('竞赛',2,fixture);
  expect(second.nextBatch).toBeUndefined();
  expect(()=>biliKey({bvid:'BV1aa411a7aa'})).not.toThrow();
});

test.each([[0],[10,255],[10,1,31],[10,2,26,255]].map(bytes=>({bytes})))('损坏的 protobuf 不当作无字幕 %j', ({bytes}) => {
  expect(()=>parseSubtitleTracks(Uint8Array.from(bytes))).toThrowError(expect.objectContaining({kind:'protocol_error'}));
});

test('未知字段可跳过，轨道包含无效 UTF-8 时拒绝', () => {
  expect(parseSubtitleTracks(Uint8Array.from([8,0,10,2,8,0]))).toEqual([]);
  expect(()=>parseSubtitleTracks(Uint8Array.from([10,7,26,5,26,1,255,40,0]))).toThrow(/无效文本/);
});

test('字幕正文仅接受 HTTPS 的字幕 CDN，异常地址保留为协议错误', () => {
  expect(resolveSubtitleUrl('//aisubtitle.hdslb.com/a.json')).toBe('https://aisubtitle.hdslb.com/a.json');
  for (const url of ['http://aisubtitle.hdslb.com/a.json','https://other.example.org/a.json','https://user:pass@aisubtitle.hdslb.com/a.json',
    'https://subtitle.bilibili.com/unknown','https://aisubtitle.hdslb.com:8443/a.json'])
    expect(()=>resolveSubtitleUrl(url)).toThrow(/地址/);
});

test('存在轨道但缺正文地址时报告协议错误，不能误报空轨道', () => {
  expect(()=>parseSubtitleTracks(Uint8Array.from([10,9,26,7,26,5,97,105,45,122,104])))
    .toThrowError(expect.objectContaining({kind:'protocol_error'}));
});

const video = { bvid: 'BV1aa411a7aa' };
const body = (material: Awaited<ReturnType<BiliClient['readInfo']>>) => material.units
  .filter(unit => unit.kind === 'text').map(unit => unit.text).join('');

test('简介保留原始换行和分P目录，无字幕也可读取', async () => {
  const fixture = new PlatformFixture(); fixture.emptyResponses = Infinity;
  const material = await new BiliClient().readInfo({ url: 'https://b23.tv/short' }, fixture);
  expect(body(material)).toContain(fixture.description);
  expect(material.scope).toMatchObject({ bvid: video.bvid, aid: 100, author: '作者' });
  expect(material.units.filter(unit => unit.kind === 'part')).toHaveLength(2);
  expect(fixture.nativeRequests).toBe(0);
});

test('空简介明确说明为空', async () => {
  const fixture = new PlatformFixture(); fixture.description = '';
  expect(body(await new BiliClient().readInfo(video, fixture))).toContain('简介为空');
});

test('热门评论保留置顶、原文和可展开的精确 ID，不附带回复预览', async () => {
  const fixture = new PlatformFixture(); const client = new BiliClient();
  const first = await client.readComments(video, 0, fixture);
  expect(body(first)).toContain('置顶 读者 12赞 2回复 #9007199254740993：置顶原文。');
  expect(body(first).match(/置顶原文/g)).toHaveLength(1);
  expect(body(first)).toContain('读者 12赞 2回复 #200：评论原文。');
  expect(body(first)).not.toMatch(/楼中楼预览|2023-|rpid/);
  expect(first.nextBatch).toBe(7);
  const second = await client.readComments(video, first.nextBatch!, fixture);
  expect(body(second)).toContain('后续评论。');
  expect(second.nextBatch).toBeUndefined();
  expect(fixture.commentRequests.map(request => request.position)).toEqual([0, 7]);
});

test('零赞、无回复的主评论只保留作者和正文', async () => {
  const fixture = new PlatformFixture();
  fixture.commentsJson = {code: 0, data: {cursor: {is_end: true, mode: 3}, replies: [
    {rpid_str: '101', like: 0, rcount: 0, member: {uname: '读者'}, content: {message: '第一行\n\n第二行'}},
  ]}};
  const result = await new BiliClient().readComments(video, 0, fixture);
  expect(body(result).trim()).toBe('读者：第一行\n\n第二行');
});

test('最新评论显示北京时间日期，楼中楼只标主评和回复并使用独立分页', async () => {
  const fixture = new PlatformFixture(); const client = new BiliClient();
  const latest = await client.readComments({ ...video, sort: 'time' }, 0, fixture);
  expect(body(latest)).toContain('读者 2023-11-15 12赞 2回复 #200：评论原文。');
  const thread = { ...video, root: '9007199254740993' };
  const first = await client.readComments(thread, 1, fixture);
  expect(body(first)).toContain('主评 读者 12赞：置顶原文。');
  expect(body(first)).toContain('↳ 读者 12赞：楼中楼第1页。');
  expect(body(first)).not.toMatch(/#|2023-/);
  expect(first.nextBatch).toBe(2);
  const second = await client.readComments(thread, 2, fixture);
  expect(body(second)).not.toContain('置顶原文。');
  expect(second.nextBatch).toBeUndefined();
  expect(fixture.commentRequests).toEqual([
    { position: 0, sort: '2', root: null },
    { position: 1, sort: 'thread', root: thread.root },
    { position: 2, sort: 'thread', root: thread.root },
  ]);
});

test.each([
  [{ code: 12002 }, 'content_unavailable'],
  [{ code: -101 }, 'access_denied'],
  [{ code: 12006 }, 'not_found'],
  [{ code: 0, data: {} }, 'protocol_error'],
  [{ code: 0, data: { cursor: { next: 0, is_end: false, mode: 3 }, replies: [] } }, 'protocol_error'],
])('评论关闭、访问限制及协议变化不伪装成空评论 %j', async (response, kind) => {
  const fixture = new PlatformFixture(); fixture.commentsJson = response;
  await expect(new BiliClient().readComments(video, 0, fixture)).rejects.toMatchObject({ kind });
});

test('正常空结果不生成续读位置', async () => {
  const fixture = new PlatformFixture();
  fixture.commentsJson = { code: 0, data: { cursor: { next: 0, is_end: true, mode: 3 }, replies: null } };
  const result = await new BiliClient().readComments(video, 0, fixture);
  expect(result.units).toEqual([]); expect(result.nextBatch).toBeUndefined();
});

/** Fields of a `ketang` entry returned for「Python入门教程」on 2026-11-20. */
const ketang = { type: 'ketang', bvid: '', aid: 206242083, id: 206242083, title: '【咨询领福利】<em class="keyword">Python入门</em>+AI爬虫项目接单',
  arcurl: 'https://www.bilibili.com/cheese/play/ss206242083', author: '', duration: '' };

class MixedSearch extends PlatformFixture {
  constructor(private readonly entries: unknown[]) { super(); }
  override async get(url: string) {
    const response = await super.get(url);
    if (!new URL(url).pathname.endsWith('/search/type')) return response;
    const body = JSON.parse(response.body.toString());
    body.data.result = this.entries.map(entry => entry === 'video' ? body.data.result[0] : entry);
    return { ...response, body: Buffer.from(JSON.stringify(body)) };
  }
}

test('搜索跳过课堂等非视频条目，仍保留续页', async () => {
  const result = await new BiliClient().search('竞赛', 1, new MixedSearch([ketang, 'video']));
  expect(result.units).toHaveLength(1);
  expect(result.units[0]).toMatchObject({ kind: 'result', value: { bvid: 'BV1aa411a7aa' } });
  const only = await new BiliClient().search('竞赛', 1, new MixedSearch([ketang]));
  expect(only.units).toEqual([]); expect(only.nextBatch).toBe(2);
});

test('视频条目缺少 BV号时仍报告协议错误', async () => {
  await expect(new BiliClient().search('竞赛', 1, new MixedSearch([{ type: 'video', bvid: '', aid: 1, title: 't', author: 'a', duration: '1:00' }])))
    .rejects.toMatchObject({ kind: 'protocol_error' });
});

class RestrictedSearch extends PlatformFixture {
  constructor(readonly html: string, readonly status = 200) {
    super();
    this.searchJson = { code: 0, data: { v_voucher: 'verification' } };
  }
  override async get(url: string, options?: GetOptions) {
    const target = new URL(url);
    if (target.hostname !== 'search.bilibili.com') return super.get(url, options);
    if (!options?.allowHost?.(target.hostname) || options.allowHost('other.example.org')) throw new Error('unexpected host policy');
    if (target.searchParams.get('keyword') !== 'A&B + 比赛') throw new Error('unexpected query');
    return { url, status: this.status, headers: {}, body: Buffer.from(this.html) };
  }
}

function searchHtml(fields: string) {
  return `<script>window.__pinia=(function(){return {searchResponse:{searchAllResponse:{${fields}}}}}())</script>`;
}

test('搜索接口和签名信息明确要求验证时均可取得公开页的空结果', async () => {
  const html = searchHtml('page:1,numPages:0,numResults:0,result:[]');
  class BlockedNav extends RestrictedSearch {
    override async get(url: string, options?: GetOptions) {
      if (new URL(url).pathname.endsWith('/nav')) return { url, status: 412, headers: {}, body: Buffer.alloc(0) };
      return super.get(url, options);
    }
  }
  for (const fixture of [new RestrictedSearch(html), new BlockedNav(html)]) {
    const result = await new BiliClient().search('A&B + 比赛', 1, fixture);
    expect(result.units).toEqual([]);
    expect(result.nextBatch).toBeUndefined();
  }
});

test.each([
  [new RestrictedSearch('', 403), 'access_denied', 'HTTP 403'],
  [new RestrictedSearch('<html>验证</html>'), 'content_unavailable', '未提供搜索数据'],
  [new RestrictedSearch('<script>window.__pinia=(</script>'), 'protocol_error', '无法解析'],
  [new RestrictedSearch(searchHtml('page:2,numPages:3,result:[{result_type:"video",data:[]}]')), 'protocol_error', '页码'],
  [new RestrictedSearch(searchHtml('page:1,numPages:2,result:[{result_type:"unknown"}]')), 'protocol_error', '无法解析'],
] as const)('搜索接口要求验证且网页失败时保留具体原因 %#', async (fixture, kind, reason) => {
  await expect(new BiliClient().search('A&B + 比赛', 1, fixture)).rejects.toMatchObject({
    kind, message: expect.stringMatching(new RegExp('搜索接口要求验证.*' + reason)),
  });
});

test('公开页的视频字段只接受静态数据，不执行表达式', async () => {
  const html = searchHtml(`page:1,numPages:1,result:[{result_type:'video',data:[
    {type:'video',bvid:'BV1aa411a7aa',aid:100,title:('比'+'赛'),author:'作者',duration:'1:20'}
  ]}]`);
  await expect(new BiliClient().search('A&B + 比赛', 1, new RestrictedSearch(html)))
    .rejects.toMatchObject({ kind: 'protocol_error', message: expect.stringMatching(/搜索接口要求验证.*缺少文本字段/) });
});

test('公开搜索页下载超限时保留下载限制状态', async () => {
  class Limited extends RestrictedSearch {
    override async get(url: string, options?: GetOptions) {
      if (new URL(url).hostname === 'search.bilibili.com') throw new DownloadLimitError(true);
      return super.get(url, options);
    }
  }
  await expect(new BiliClient().search('A&B + 比赛', 1, new Limited(''))).rejects.toMatchObject({ kind: 'source_limit' });
});

test.each([
  [{ code: -400 }, 'access_denied'],
  [{ code: 0, data: {} }, 'protocol_error'],
] as const)('普通搜索错误不改用公开页，也不提示核对视频编号 %j', async (response, kind) => {
  const fixture = new RestrictedSearch(searchHtml('page:1,numPages:0,numResults:0,result:[]'));
  fixture.searchJson = response;
  await expect(new BiliClient().search('A&B + 比赛', 1, fixture)).rejects.toMatchObject({
    kind, message: expect.not.stringMatching(/验证|视频编号/),
  });
});
