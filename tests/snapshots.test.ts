import { expect, test } from 'vitest';
import { SnapshotCache, estimateTokens, type Material } from '../src/snapshots.ts';
import { SURFING_DEFAULTS } from '../src/config.ts';
import { extractHtml } from '../src/page.ts';
import { receipt } from './platform-fixture.ts';

test('完整回执受限且改变预算续读不丢字、不破坏 Unicode', () => {
  const config = structuredClone(SURFING_DEFAULTS);
  const original = ('字幕🌌与文字段落。'.repeat(1100)) + '\n\n最后的结论。';
  const material: Material = { kind: 'page', key: 'page:article', source: 'https://example.org/article',
    title: '长文', scope: { kind: 'web-page' }, units: [{ kind: 'text', text: original }] };
  const cache = new SnapshotCache();
  let cursor: string | undefined = cache.put(material, config);
  let restored = '';
  let count = 0;
  while (cursor) {
    config.reading.maxResponseEstimatedTokens = count++ === 0 ? 1024 : 2048;
    const result = cache.read(cursor, material.key, config);
    expect(estimateTokens(result.text)).toBeLessThanOrEqual(config.reading.maxResponseEstimatedTokens);
    const page = receipt(result.text);
    expect(result.sourceTruncated).toBe(false);
    expect(page.content).not.toContain('\ufffd');
    restored += page.content;
    cursor = page.nextCursor;
  }
  expect(count).toBeGreaterThan(2);
  expect(restored).toBe(original);
});

function material(units: Material['units'], key = 'page:fixture'): Material {
  return { kind: 'page', key, source: 'https://example.org/article', title: '材料', scope: { kind: 'web-page' }, units };
}

test('B站评论整条移到下一页，最后一条刚好放得下时不预留游标', () => {
  const config = structuredClone(SURFING_DEFAULTS);
  const first = '甲：' + '一'.repeat(1100) + '\n\n';
  const second = '乙：开头\n\n' + '二'.repeat(1700);
  const header = '视频评论：示例';
  config.reading.maxResponseEstimatedTokens = estimateTokens(header + '\n\n' + second);
  const source: Material = { ...material([{kind:'text', text:first}, {kind:'text', text:second}]),
    kind:'bili-comments', header:[header] };
  const cache = new SnapshotCache();
  const one = cache.read(cache.put(source, config), source.key, config);
  expect(receipt(one.text).content).toBe(first);
  const two = cache.read(one.nextCursor!, source.key, config);
  expect(two.text).toBe(header + '\n\n' + second);
  expect(two.hasMore).toBe(false);
});

test('楼中楼提示只跟随本页可展开的主评论，提示本身也受分页预算约束', () => {
  const config = structuredClone(SURFING_DEFAULTS);
  const first = '甲：' + '一'.repeat(1000) + '\n\n';
  const second = '乙 2回复 #200：' + '二'.repeat(800);
  const header = '视频评论：示例';
  config.reading.maxResponseEstimatedTokens = estimateTokens(header + '\n\n' + first + second);
  const source: Material = { ...material([{kind:'text', text:first}, {kind:'text', text:second, hasReplies:true}]),
    kind:'bili-comments', header:[header] };
  const cache = new SnapshotCache();
  const one = cache.read(cache.put(source, config), source.key, config);
  expect(one.text).not.toMatch(/replyTo|#200/);
  const two = cache.read(one.nextCursor!, source.key, config);
  expect(receipt(two.text).content).toBe(second);
  expect(two.text).toContain('replyTo');
  expect(two.hasMore).toBe(false);
  expect(estimateTokens(two.text)).toBeLessThanOrEqual(config.reading.maxResponseEstimatedTokens);
});

test('空搜索结果说明未找到视频，不输出空字段或链接', () => {
  const config = structuredClone(SURFING_DEFAULTS);
  const source = { ...material([], 'search:词'), kind: 'search' as const, scope: { query: '词', page: 1 } };
  const cache = new SnapshotCache(); const page = cache.read(cache.put(source, config), source.key, config);
  expect(page.text).toContain('未找到匹配的视频');
  expect(page.text).not.toMatch(/https:\/\/|hasMore|estimatedTokens|results|nextCursor|续读 cursor/);
});

test('搜索记录不会切坏；提高预算后可继续取回', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxResponseEstimatedTokens = 1024;
  const title = 'x'.repeat(7000);
  const cache = new SnapshotCache();
  const cursor = cache.put(material([{ kind: 'result', value: { title, bvid: 'BV1aa411a7aa', author: '作者', duration: '1:30' } }]), cfg);
  const limited = cache.read(cursor, 'page:fixture', cfg);
  expect(limited.failed).toBe(true);
  expect(limited.text).toMatch(/^\[tool failed\]/);
  expect(limited.hasMore).toBe(true);
  cfg.reading.maxResponseEstimatedTokens = 3000;
  const complete = cache.read(limited.nextCursor!, 'page:fixture', cfg);
  expect(complete.text).toContain(title);
  expect(complete.hasMore).toBe(false);
});

test('源截断与分页分开，调整源上限不会改变旧快照', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxSourceChars = 12;
  const cache = new SnapshotCache();
  const source = '文字🌌。'.repeat(20);
  const cursor = cache.put(material([{ kind: 'text', text: source }]), cfg);
  cfg.reading.maxSourceChars = 300000;
  const page = cache.read(cursor, 'page:fixture', cfg);
  expect(receipt(page.text).content).toBe([...source].slice(0,12).join(''));
  expect(page.hasMore).toBe(false);
  expect(page.sourceTruncated).toBe(true);
  expect(page.text).toContain('剩余内容未保留');
});

test('拒绝跨目标、篡改、过期与其他实例的游标', () => {
  const cfg = structuredClone(SURFING_DEFAULTS);
  let now = 0;
  const cache = new SnapshotCache(() => now);
  const cursor = cache.put(material([{ kind: 'text', text: '正文。' }]), cfg);
  expect(() => cache.read(cursor, 'page:other', cfg)).toThrow(/不匹配/);
  expect(() => cache.read(cursor.slice(0,-1)+'!', 'page:fixture', cfg)).toThrow(/游标/);
  expect(() => new SnapshotCache().read(cursor, 'page:fixture', cfg)).toThrow(/游标/);
  now = cfg.cache.ttlMs + 1;
  expect(() => cache.read(cursor, 'page:fixture', cfg)).toThrow(/到期/);
});

test('相同预算重读一致，不重复输出时间范围与计数', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxResponseEstimatedTokens = 1024;
  const cache = new SnapshotCache();
  const cursor = cache.put(material(Array.from({length:30},(_,index)=>({ kind: 'text', text: '句段。'.repeat(100),
    startSec:index*30+0.12345, endSec:index*30+29.12345 }))), cfg);
  const first = cache.read(cursor, 'page:fixture', cfg).text;
  expect(cache.read(cursor, 'page:fixture', cfg).text).toBe(first);
  expect(first).not.toMatch(/timeRange|estimatedTokens|materialEstimatedTokens|fromUnit|nextCursor|https:\/\//);
  expect(estimateTokens(first)).toBeLessThanOrEqual(cfg.reading.maxResponseEstimatedTokens);
});

test('容量不足淘汰最久未读的快照', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.cache.maxBytes = 5000;
  const cache = new SnapshotCache();
  const first = cache.put(material([{kind:'text',text:'a'.repeat(2000)}],'one'), cfg);
  const second = cache.put(material([{kind:'text',text:'b'.repeat(2000)}],'two'), cfg);
  cache.read(first,'one',cfg);
  cache.put(material([{kind:'text',text:'c'.repeat(2000)}],'three'), cfg);
  expect(() => cache.read(second,'two',cfg)).toThrow(/释放/);
  expect(receipt(cache.read(first,'one',cfg).text).content).toBe('a'.repeat(2000));
});

test('远端搜索页由游标指向，重读使用同一份已取得的下一页', () => {
  const cfg = structuredClone(SURFING_DEFAULTS);
  const cache = new SnapshotCache();
  const first = cache.put({...material([{kind:'result',value:{title:'甲',url:'https://example.org/a'}}],'search:词'),kind:'search',nextBatch:2},cfg);
  const result = cache.read(first,'search:词',cfg);
  expect(result.hasMore).toBe(true);
  expect(cache.nextBatch(result.nextCursor!,'search:词',cfg)).toEqual({position:2,cursor:undefined,source:'https://example.org/article'});
  const second = cache.put({...material([{kind:'result',value:{title:'乙',url:'https://example.org/b'}}],'search:词'),kind:'search'},cfg);
  cache.rememberNextBatch(result.nextCursor!,second);
  expect(cache.nextBatch(result.nextCursor!,'search:词',cfg)?.cursor).toBe(second);
});

test.each([1024,2048,4096,32768])('预算 %i 包含长标题和混合 Unicode', cap => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxResponseEstimatedTokens = cap;
  const source = material([{kind:'text',text:'🌌文字\"\\\n\t'.repeat(10000)}]);
  source.title = '标题'.repeat(3000);
  const cache = new SnapshotCache(); let cursor: string|undefined = cache.put(source,cfg);
  let restored = '';
  while(cursor) {
    const page = cache.read(cursor,source.key,cfg);
    expect(estimateTokens(page.text)).toBeLessThanOrEqual(cap);
    const parsed = receipt(page.text); restored += parsed.content; cursor = page.nextCursor;
  }
  expect(restored).toBe(source.units[0].kind==='text' ? source.units[0].text : '');
});

test('渲染失败只声明已取得静态文本', () => {
  const cfg = structuredClone(SURFING_DEFAULTS);
  const source = material([{kind:'text',text:'正文。'}]);
  source.sourceTruncated = true; source.truncationReason = 'rendering_unavailable'; source.scope.renderingReason = '浏览器不可用';
  const cache = new SnapshotCache();
  const result = cache.read(cache.put(source,cfg),source.key,cfg);
  expect(result.sourceTruncated).toBe(true);
  expect(result.text).toContain('仅取得静态网页文本');
  expect(result.text).toContain('浏览器不可用');
});

test('搜索词身份不裁切，其他显示字段裁切时明确列出', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); const source = material([{kind:'text',text:'原文。'}]);
  source.title = '长标题'.repeat(200); source.scope = {kind:'video-search',query:'查询'.repeat(100),part:'分P标题'.repeat(100)};
  source.kind = 'search';
  const cache = new SnapshotCache(); const result = cache.read(cache.put(source,cfg),source.key,cfg);
  expect(result.text).toContain(source.scope.query);
  expect(result.text).toContain('标题信息已截短');
});

test('编号跨分页保持完整与稳定，pageRef 可续读并解析实际目标', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxResponseEstimatedTokens = 1024;
  const source = extractHtml(`<main><p>${Array.from({ length: 500 }, (_, i) => `正文🌌 <a href="/next/${i}">章节${i}</a> `).join('')}</p></main>`, 'https://example.org/article');
  const cache = new SnapshotCache(); const first = cache.put(source, cfg);
  let cursor: string | undefined = first, pageRef: string | undefined;
  let restored = ''; let pages = 0;
  while (cursor) {
    const page = cache.read(cursor, source.key, cfg);
    const parsed = receipt(page.text); pageRef ??= parsed.pageRef;
    expect(parsed.pageRef).toBe(pageRef);
    expect(estimateTokens(page.text)).toBeLessThanOrEqual(cfg.reading.maxResponseEstimatedTokens);
    expect(parsed.content).not.toMatch(/\[L\d*$|^\d+\]/);
    for (const match of parsed.content.matchAll(/\[(L\d+)\]/g)) {
      expect(cache.link(pageRef!, match[1], cfg)).toBe(source.links![match[1]]);
    }
    const position = cache.pageCursor(pageRef!, cursor, cfg);
    expect(cache.read(position.cursor, position.key, cfg).text).toBe(page.text);
    restored += parsed.content; cursor = parsed.nextCursor; pages++;
  }
  expect(pages).toBeGreaterThan(2);
  expect(restored).toBe(source.units.filter(x => x.kind === 'text').map(x => x.text).join(''));
  expect(cache.pageCursor(pageRef!, undefined, cfg).cursor).toBe(first);
  expect(restored).not.toContain('https://');
});

test('网页引用不能配另一份快照的 cursor，链接随快照到期或清空', () => {
  const cfg = structuredClone(SURFING_DEFAULTS); let now = 0;
  const cache = new SnapshotCache(() => now);
  const source = extractHtml('<main><p><a href="next">下一页</a></p></main>', 'https://example.org/article');
  const first = cache.put(source, cfg), second = cache.put(source, cfg);
  expect(() => cache.pageCursor(first, second, cfg)).toThrow(/不匹配/);
  expect(() => cache.link(first, 'L99', cfg)).toThrow(/没有此链接编号/);
  expect(() => cache.link(first.slice(0,-1) + '!', 'L1', cfg)).toThrow(/无效/);
  expect(() => new SnapshotCache().link(first, 'L1', cfg)).toThrow(/其他实例/);
  now = cfg.cache.ttlMs + 1;
  expect(() => cache.link(first, 'L1', cfg)).toThrow(/到期/);
  const fresh = cache.put(source, cfg); cache.clear();
  expect(() => cache.link(fresh, 'L1', cfg)).toThrow(/释放/);
});

test('链接地址计入材料与缓存上限，截断不会留下半个编号或丢失地址的标记', () => {
  const source = extractHtml('<main><p>甲<a href="next">乙</a>丙。</p></main>', 'https://example.org/article');
  const cfg = structuredClone(SURFING_DEFAULTS); cfg.reading.maxSourceChars = 8;
  const cache = new SnapshotCache(); const ref = cache.put(source, cfg);
  const limited = cache.read(ref, source.key, cfg);
  expect(limited.sourceTruncated).toBe(true);
  expect(receipt(limited.text).content).not.toMatch(/\[L|丙/);
  expect(() => cache.link(ref, 'L1', cfg)).toThrow(/没有此链接编号/);
  cfg.reading.maxSourceChars = 300000;
  const complete = cache.read(cache.put(source, cfg), source.key, cfg);
  expect(complete.sourceTruncated).toBe(false); expect(complete.text).toContain('[L1]');
  cfg.cache.maxBytes = 500;
  const large = extractHtml(`<main><p><a href="https://example.org/${'x'.repeat(1000)}">文章</a></p></main>`, 'https://example.org/article');
  expect(() => cache.put(large, cfg)).toThrow(/缓存上限/);
});

test('材料自带表头时每页都用它代替按 kind 生成的表头；空表头只输出正文', () => {
  const config = structuredClone(SURFING_DEFAULTS); config.reading.maxResponseEstimatedTokens = 1024;
  const cache = new SnapshotCache();
  const long = { ...material([{ kind: 'text', text: '正文段落。'.repeat(600) }], 'video:x'), kind: 'video' as const, header: ['自带第一行', '自带第二行'] };
  let page = cache.read(cache.put(long, config), long.key, config);
  expect(page.text.startsWith('自带第一行\n自带第二行\n\n正文段落。')).toBe(true);
  expect(page.text).not.toContain('网页：'); expect(page.text).not.toContain('pageRef');
  page = cache.read(page.nextCursor!, long.key, config);
  expect(page.text.startsWith('自带第一行\n自带第二行\n\n')).toBe(true);
  const bare = { ...long, header: [], units: [{ kind: 'text' as const, text: '只有正文。' }] };
  expect(cache.read(cache.put(bare, config), bare.key, config).text).toBe('只有正文。');
});
