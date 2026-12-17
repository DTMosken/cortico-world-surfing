import { expect, test } from 'vitest';
import { SURFING_DEFAULTS } from '../src/config.ts';
import { ReadError, type ReadOperation } from '../src/network.ts';
import { PageReader, type PageHooks } from '../src/page-reader.ts';
import type { VideoSource } from '../src/video.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { visualOperation } from './visual-fixture.ts';

const origin = 'https://clips.example';
const watch = origin + '/v/42';
const backend = origin + '/backend/comments';
const visual = { mode: 'visual' as const, page: 1, maxImageDimension: 800 };

function clip(url: URL) {
  const id = url.origin === origin ? /^\/v\/(\d+)$/.exec(url.pathname)?.[1] : undefined;
  if (id) return { id, url: `${origin}/v/${id}` };
}
function hooks(operation: ReadOperation): PageHooks {
  return { forward: request => new URL(request.url()).pathname === '/api/comments' ? async route => {
    const reply = await operation.get(backend);
    await route.fulfill({ status: 200, contentType: 'application/json', body: reply.body });
  } : undefined };
}
/** A site that is not registered in `video.ts`. */
const clips: VideoSource = {
  site: 'Clips',
  match: clip,
  texts: { comments: { options: [], read: async (target, _options, _position, { operation, open }) => {
    const text = await open(() => ({ ...hooks(operation), collect: page => page.locator('#comment').textContent({ timeout: 0 }) }));
    return { kind: 'video', key: target.url, source: target.url, title: 'Clips', scope: {}, units: [{ kind: 'text', text: text ?? '' }] };
  } } },
};

const html = `<meta charset="utf-8"><script>
  fetch('/api/comments').then(r => r.json()).then(j => {
    const p = document.createElement('p'); p.id = 'comment'; p.textContent = j.text; document.body.append(p);
  });
</script>`;

test('新来源用请求转发和采集过程读取评论，渲染器无需改动', async () => {
  const op = visualOperation({ [watch]: { type: 'text/html', body: html },
    [backend]: { type: 'application/json', body: JSON.stringify({ text: '转发得到的评论' }) } });
  const renderer = fixtureRenderer(op);
  try {
    const result = await clips.texts!.comments!.read({ ...clip(new URL(watch))!, source: clips }, {}, undefined,
      { operation: op, config: SURFING_DEFAULTS, open: (found, document) => renderer.collect(watch, op, 800, found, document) });
    expect(result.units).toEqual([{ kind: 'text', text: '转发得到的评论' }]);
    expect(op.requests).toContain(backend);
    expect(op.requests.some(url => url.includes('/api/'))).toBe(false);
  } finally { await renderer.stop(); }
});

test('转发请求超出下载上限时整次读取失败，不返回截图', async () => {
  const op = visualOperation({ [watch]: { type: 'text/html', body: html } });
  const renderer = fixtureRenderer(op);
  const limited: PageHooks = { forward: request => new URL(request.url()).pathname === '/api/comments'
    ? async () => { throw new ReadError('source_limit', '超出单次下载上限。'); } : undefined };
  try {
    await expect(renderer.render(watch, op, 100000, undefined, visual, async () => true, limited))
      .rejects.toMatchObject({ kind: 'source_limit' });
  } finally { await renderer.stop(); }
});

test('弹出窗口的文档请求被拦截，主页面照常截图', async () => {
  const url = 'https://example.org/start';
  const op = visualOperation({ [url]: { type: 'text/html', body: `<meta charset="utf-8"><title>主页面</title><script>window.open('/popup')</script>` },
    'https://example.org/popup': { type: 'text/html', body: '<title>弹出页</title>' } });
  const renderer = fixtureRenderer(op);
  try {
    const result = await renderer.render(url, op, 100000, undefined, visual, async () => true);
    expect(result.image?.title).toBe('主页面');
    expect(op.requests).not.toContain('https://example.org/popup');
  } finally { await renderer.stop(); }
});

test('子框架发出的转发请求被拦截，不调用转发', async () => {
  const page = `<meta charset="utf-8"><title>等待</title><iframe srcdoc="<script>
    fetch('/api/comments').then(() => parent.document.title = '子框架取得评论', () => parent.document.title = '子框架请求被拦截');
  </script>"></iframe>`;
  const op = visualOperation({ [watch]: { type: 'text/html', body: page } });
  const renderer = fixtureRenderer(op);
  let forwarded = 0;
  const counted: PageHooks = { forward: request => new URL(request.url()).pathname === '/api/comments' ? async route => {
    forwarded++;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  } : undefined };
  try {
    const result = await renderer.collect(watch, op, 800, () => ({ ...counted,
      collect: async p => { await p.waitForFunction(() => document.title !== '等待', undefined, { timeout: 0 }); return p.title(); } }));
    expect(result).toBe('子框架请求被拦截');
    expect(forwarded).toBe(0);
  } finally { await renderer.stop(); }
});

const biliEntry = 'https://www.bilibili.com/video/BV1aa411a7aa/';
const biliLanguage = 'https://www.bilibili.com/zh-Hans/video/BV1aa411a7aa/';
const canvas = '<canvas></canvas><script>const c=document.querySelector("canvas").getContext("2d");c.fillStyle="green";c.fillRect(0,0,300,150)</script>';
const jumpTo = (next: string) => `<script>if (location.href !== ${JSON.stringify(next)}) location.href = ${JSON.stringify(next)};</script>${canvas}`;

test('B站视频页跳到同一视频的语言版本后照常截图', async () => {
  const op = visualOperation({ [biliEntry]: { type: 'text/html', body: jumpTo(biliLanguage) }, [biliLanguage]: { type: 'text/html', body: canvas } });
  const reader = new PageReader(fixtureRenderer(op));
  try {
    const material = await reader.read(biliEntry, op, 8 * 1024 * 1024, visual);
    expect(material.source).toBe(biliLanguage);
    expect(material.image?.mime).toBe('image/png');
  } finally { await reader.stop(); }
});

test('B站视频页跳到同站其他视频时截图注明实际网址', async () => {
  const other = 'https://www.bilibili.com/zh-Hans/video/BV1aa411a7ab/';
  const op = visualOperation({ [biliEntry]: { type: 'text/html', body: jumpTo(other) }, [other]: { type: 'text/html', body: canvas } });
  const reader = new PageReader(fixtureRenderer(op));
  try {
    const result = await reader.read(biliEntry, op, 8 * 1024 * 1024, visual);
    expect(result.units[0]).toEqual({ kind: 'text', text: `实际网址：${other}\n` });
    expect(op.requests).toContain(other);
  } finally { await reader.stop(); }
});

test('同站子域可在两次额度内往返，二级公共后缀不影响判断', async () => {
  const watch = 'https://a.example.co.uk/v/42';
  const first = 'https://b.example.co.uk/v/43', second = 'https://a.example.co.uk/v/44';
  const op = visualOperation({ [watch]: { type: 'text/html', body: jumpTo(first) },
    [first]: { type: 'text/html', body: jumpTo(second) }, [second]: { type: 'text/html', body: canvas } });
  const renderer = fixtureRenderer(op);
  try {
    expect((await renderer.render(watch, op, 100000, undefined, visual, async () => true)).url).toBe(second);
    expect(op.requests).toContain(first);
    expect(op.requests).toContain(second);
  } finally { await renderer.stop(); }
});

test.each([
  [watch, 'https://elsewhere.example/v/42'],
  ['https://a.github.io/', 'https://b.github.io/'],
  ['https://a.co.uk/', 'https://b.co.uk/'],
  ['https://co.uk/', 'https://org.uk/'],
])('跨站跳转 %s → %s 被拒绝', async (watch, away) => {
  const op = visualOperation({ [watch]: { type: 'text/html', body: jumpTo(away) }, [away]: { type: 'text/html', body: canvas } });
  const renderer = fixtureRenderer(op);
  try {
    await expect(renderer.render(watch, op, 100000, undefined, visual, async () => true))
      .rejects.toMatchObject({ kind: 'access_denied', message: expect.stringContaining('跨站') });
    expect(op.requests).not.toContain(away);
  } finally { await renderer.stop(); }
});

test('先刷新再跳转共用两次额度', async () => {
  const next = origin + '/v/43';
  const reloadThenJump = `<script>if (!sessionStorage.ready) { sessionStorage.ready = 'yes'; location.reload(); }
    else location.href = ${JSON.stringify(next)};</script>`;
  const op = visualOperation({ [watch]: { type: 'text/html', body: reloadThenJump }, [next]: { type: 'text/html', body: canvas } });
  const renderer = fixtureRenderer(op);
  try {
    expect((await renderer.render(watch, op, 100000, undefined, visual, async () => true)).url).toBe(next);
    expect(op.requests).toEqual([watch, watch, watch, next]);
  } finally { await renderer.stop(); }
});
