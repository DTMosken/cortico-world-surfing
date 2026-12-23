import {readFileSync} from 'node:fs';
import {expect, test} from 'vitest';
import {SURFING_DEFAULTS} from '../src/config.ts';
import {SnapshotCache} from '../src/snapshots.ts';
import type {PublicResponse, ReadOperation} from '../src/network.ts';
import {fixtureRenderer} from './browser-fixture.ts';
import {visualOperation} from './visual-fixture.ts';
import {douyinVideo, parseCommentBatch, tiktokVideo} from '../src/short-video-comments.ts';
import type {CollectHooks} from '../src/page-reader.ts';
import {matchVideo, type OpenVideo, type VideoOverview, type VideoReadContext} from '../src/video.ts';
import {readOverview} from '../src/video-overview.ts';

const url = 'https://www.douyin.com/video/1234567890123456789';
const list = 'https://www-hj.douyin.com/aweme/v1/web/comment/list/?aweme_id=1234567890123456789&cursor=';
/** Reads the douyin comments of `url` with a fixture browser. */
async function readDouyin(op: ReadOperation) {
  const renderer = fixtureRenderer(op);
  const context: VideoReadContext = {operation:op, config:SURFING_DEFAULTS, open:(hooks, document) => renderer.collect(url, op, 800, hooks, document)};
  try { return await douyinVideo.texts!.comments!.read(matchVideo(url)!, {}, undefined, context); }
  finally { await renderer.stop(); }
}
const batch = (text: string, cursor: number, more: number) => JSON.stringify({
  status_code:0, comments:[{text,user:{nickname:'读者'}}], cursor, has_more:more
});

test('抖音原址刷新后读取第一页，续读按页面实际返回的游标滚动加载', async () => {
  const html = `<meta charset="utf-8"><div data-e2e="comment-list"></div><script>
    if(!sessionStorage.ready){sessionStorage.ready='yes';location.reload()}else{
      const list=document.querySelector('div');
      fetch('${list}0').then(r=>r.json()).then(j=>{
        list.style.paddingTop='150vh';
        list.innerHTML='<p data-e2e="comment-item">首条评论</p>';
        new IntersectionObserver(([e],o)=>{if(e.isIntersecting){o.disconnect();fetch('${list}'+j.cursor)}}).observe(list.firstChild);
      });
    }
  </script>`;
  const op = visualOperation({[url]:{type:'text/html',body:html},
    [list+'0']:{type:'application/json',body:batch('首条评论',5,1)},
    [list+'5']:{type:'application/json',body:batch('第二批评论',10,0)}});
  const get = op.get.bind(op);
  op.get = async input => {
    const reply = await get(input);
    if (input.startsWith(list)) reply.headers['access-control-allow-origin'] = 'https://www.douyin.com';
    return reply;
  };
  const result = await readDouyin(op);
  const cache = new SnapshotCache();
  const first = cache.read(cache.put(result, SURFING_DEFAULTS), result.key, SURFING_DEFAULTS);
  expect(first.text).toContain('读者：首条评论');
  expect(first.text).not.toContain('第二批评论');
  const last = cache.read(first.nextCursor!, result.key, SURFING_DEFAULTS);
  expect(last.text).toBe('视频评论：抖音\n\n读者：第二批评论');
  expect(last.hasMore).toBe(false);
  expect(result.nextBatch).toBeUndefined();
});

test('空 HTTP 响应不表示评论读完，分页标记不能停留在当前批次', () => {
  expect(()=>parseCommentBatch(Buffer.alloc(0),0)).toThrow('空响应');
  expect(()=>parseCommentBatch(Buffer.from(batch('评论',5,1)),5)).toThrow('分页');
});

test('同一次匿名访问按评论 ID 合并跨批重复项，保留不同用户的同文评论', () => {
  const seen = new Set<string>();
  const item = (cid: string) => ({cid,text:'同意',user:{nickname:'读者'}});
  const response = (ids: string[]) => Buffer.from(JSON.stringify({status_code:0,has_more:0,comments:ids.map(item)}));
  expect(parseCommentBatch(response(['1']),0,seen).lines).toEqual(['读者：同意']);
  expect(parseCommentBatch(response(['1','2']),5,seen).lines).toEqual(['读者：同意']);
});

test('无文字评论不占用去重 ID，保留表情与正文中的空行', () => {
  const comments = [{cid:'1',text:''},{cid:'2',text:' \n '},{cid:'1',text:'🌌\n\n继续'}];
  const response = Buffer.from(JSON.stringify({status_code:0,has_more:0,comments}));
  expect(parseCommentBatch(response,0,new Set()).lines).toEqual(['用户：🌌\n\n继续']);
});

test('采集评论时同站跳到其他视频，结束等待原视频的评论', async () => {
  const other = 'https://www.douyin.com/video/1234567890123456780';
  const op = visualOperation({[url]:{type:'text/html',body:`<script>location.href='${other}'</script>`},
    [other]:{type:'text/html',body:'<title>其他视频</title>'}}, AbortSignal.timeout(5000));
  await expect(readDouyin(op)).rejects.toThrow('已离开原视频');
  expect(op.requests).toContain(other);
});

test('抖音入口连续第三次刷新被拒绝', async () => {
  const op = visualOperation({[url]:{type:'text/html',body:'<script>location.reload()</script>'}});
  await expect(readDouyin(op)).rejects.toThrow('超过 2 次');
  expect(op.requests.filter(input => input === url)).toHaveLength(4);
});

test('抖音评论读取只忽略本站的相关推荐请求', async () => {
  let hooks: CollectHooks<unknown> | undefined;
  const operation = visualOperation({});
  await douyinVideo.texts!.comments!.read(matchVideo(url)!, {}, undefined, {operation, config:SURFING_DEFAULTS,
    open: async <T>(found: (target: URL) => CollectHooks<T>) => { hooks = found(new URL(url)) as CollectHooks<unknown>; return {batches:[]} as T; }});
  const ignored = (input: string) => hooks!.ignore!(new URL(input));
  expect(ignored('https://www.douyin.com/aweme/v1/web/aweme/related/?aweme_id=1')).toBe(true);
  expect(ignored('https://www-hj.douyin.com/aweme/v1/web/aweme/related/')).toBe(true);
  expect(ignored('https://www.douyin.com/aweme/v1/web/comment/list/')).toBe(false);
  expect(ignored('https://example.org/aweme/v1/web/aweme/related/')).toBe(false);
});

const tiktokId = '7300000000000000001';
const tiktokUrl = `https://www.tiktok.com/@user/video/${tiktokId}`;
test.each([[tiktokUrl, '转发的评论'], [`https://www.tiktok.com/@user/video/7300000000000000002`, '评论请求被拦截']] as const)(
  'TikTok 评论请求只在原视频页转发：%s', async (shown, title) => {
    const html = `<meta charset="utf-8"><script>
      history.replaceState(null, '', '${shown}');
      fetch('/api/comment/list/?aweme_id=${tiktokId}&cursor=0').then(r => r.json())
        .then(j => document.title = j.comments[0].text, () => document.title = '评论请求被拦截');
    </script>`;
    const list = `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${tiktokId}&cursor=0&count=20`;
    const op = visualOperation({[tiktokUrl]:{type:'text/html',body:html}, [list]:{type:'application/json',body:batch('转发的评论',0,0)}});
    const renderer = fixtureRenderer(op);
    try {
      const result = await renderer.render(tiktokUrl, op, 100000, undefined, {mode:'visual',page:1,maxImageDimension:800},
        async () => true, tiktokVideo.page!(new URL(tiktokUrl), op));
      expect(result.image?.title).toBe(title);
      expect(op.requests.includes(list)).toBe(title === '转发的评论');
    } finally { await renderer.stop(); }
  });

const overviewUrl = 'https://www.tiktok.com/@example_user/video/7000000000000000001';
const tiktokData = readFileSync(new URL('./fixtures/tiktok-video-data.json', import.meta.url), 'utf8');
const tiktokPage = (data: string) => `<!DOCTYPE html><html lang="en"><head><title>TikTok - Make Your Day</title></head><body>`
  + `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${data}</script></body></html>`;
/** The fixture data with `edit` applied to its item. */
function tiktokItem(edit: (item: Record<string, any>) => void): string {
  const data = JSON.parse(tiktokData);
  edit(data.__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct);
  return JSON.stringify(data);
}
/** Reads the TikTok overview of `body`; `opened` holds the documents passed to the browser opener. */
async function readTiktokOverview(body: string) {
  const op = visualOperation({[overviewUrl]: {type:'text/html; charset=utf-8', body}});
  const headers: (Record<string, string> | undefined)[] = [];
  const get = op.get;
  op.get = (url, options) => { headers.push(options?.headers); return get(url, options); };
  const opened: (PublicResponse | undefined)[] = [];
  const open: OpenVideo<VideoOverview> = async (_hooks, document) => { opened.push(document); return {title:'渲染读取'}; };
  const overview = await readOverview(overviewUrl, op, open, 8 * 1024 * 1024, {target: matchVideo(overviewUrl)});
  return {overview, op, headers, opened};
}

test('TikTok 概览从页面内嵌数据取文案、作者和时长，只请求一次，不开浏览器', async () => {
  const {overview, op, headers, opened} = await readTiktokOverview(tiktokPage(tiktokData));
  expect(overview).toEqual({title:'Example caption 😍 #foryoupage', author:'Example Author', durationSec:10});
  expect(op.requests).toEqual([overviewUrl]);
  expect(headers[0]?.['user-agent']).toMatch(/Firefox/);
  expect(op.visualFrom).toBeUndefined();
  expect(opened).toEqual([]);
});

test('TikTok 无文案的视频不写标题，仍取作者和时长', async () => {
  const {overview, opened} = await readTiktokOverview(tiktokPage(tiktokItem(item => { item.desc = ''; })));
  expect(overview).toEqual({author:'Example Author', durationSec:10});
  expect(opened).toEqual([]);
});

test.each([
  ['WAF 挑战页', '<!DOCTYPE html><html><body>Please wait...<p id="wci" class="_wafchallengeid"></p></body></html>'],
  ['内嵌数据不是 JSON', tiktokPage('{')],
  ['内嵌数据是另一个视频', tiktokPage(tiktokItem(item => { item.id = '7000000000000000002'; }))],
  ['内嵌数据没有文案字段', tiktokPage(tiktokItem(item => { delete item.desc; }))],
  ['文案、作者和时长都为空', tiktokPage(tiktokItem(item => { item.desc = ' '; item.author.nickname = ''; item.video.duration = 0; }))],
])('TikTok %s时把已取回的同一份文档交给通用读取', async (_case, body) => {
  const {overview, op, opened} = await readTiktokOverview(body);
  expect(overview).toEqual({title:'渲染读取'});
  expect(op.requests).toEqual([overviewUrl]);
  expect(opened).toHaveLength(1);
  expect(opened[0]?.url).toBe(overviewUrl);
  expect(opened[0]?.body.toString('utf8')).toBe(body);
});
