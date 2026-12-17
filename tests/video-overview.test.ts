import { expect, test } from 'vitest';
import type { PublicResponse } from '../src/network.ts';
import { matchVideo, type OpenVideo, type VideoOverview } from '../src/video.ts';
import { overviewFromHtml, readOverview } from '../src/video-overview.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { PlatformFixture } from './platform-fixture.ts';
import { visualOperation } from './visual-fixture.ts';

const url = 'https://clips.example/v/42';
const limit = 8 * 1024 * 1024;
const html = (head: string, body = '') => `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const noBrowser: OpenVideo<VideoOverview> = async () => { throw new Error('browser must not start'); };
const jsonLd = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

test('静态 JSON-LD 和 Open Graph 齐全时不启动浏览器，按顺序取字段', async () => {
  const page = html(jsonLd({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' },
    { '@type': 'VideoObject', name: '结构化标题', author: [{ '@type': 'Person', name: '作者甲' }], duration: 'PT1H2M3S' }] })
    + '<meta property="og:title" content="社交标题"><meta property="og:description" content="社交简介">'
    + '<meta name="description" content="页面简介"><title>站点 - 标题</title>');
  const op = visualOperation({ [url]: { type: 'text/html; charset=utf-8', body: page } });
  expect(await readOverview(url, op, noBrowser, limit)).toEqual({ isVideo: true, title: '结构化标题', author: '作者甲', durationSec: 3723, description: '社交简介' });
  expect(op.requests).toEqual([url]);
  expect(op.visualFrom).toBeUndefined();
});

test('取不到的字段省略：只有 og:title 时没有时长和作者', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('<meta property="og:title" content="只有标题">') } });
  expect(await readOverview(url, op, noBrowser, limit)).toStrictEqual({ title: '只有标题' });
});

test('微数据只取 VideoObject 自身的属性，<video> 时长排在最后', () => {
  const page = html('<title>标题 - 站点</title>', `<div itemscope itemtype="http://schema.org/VideoObject">
    <meta itemprop="name" content="微数据标题"><meta itemprop="duration" content="PT9M57S">
    <span itemprop="author" itemscope itemtype="http://schema.org/Person"><link itemprop="name" content="频道"></span></div>
    <div itemscope itemtype="http://schema.org/BreadcrumbList"><meta itemprop="name" content="面包屑"></div>`);
  expect(overviewFromHtml(page, 12.5)).toEqual({ overview: { isVideo: true, title: '微数据标题', author: '频道', durationSec: 597 }, titled: false });
  expect(overviewFromHtml(html('<title>标题</title>'), 12.5).overview).toEqual({ title: '标题', durationSec: 12.5 });
});

test('无效的视频时长和无所属项的时长不作为视频证据', () => {
  const page = html('<meta property="og:video:duration" content="0"><meta property="video:duration" content="unknown">'
    + '<meta itemprop="duration" content="PT2M">');
  expect(overviewFromHtml(page).overview).toStrictEqual({ durationSec: 120 });
});

test('从两种视频时长元数据中取首个有效值', () => {
  const page = html('<meta property="og:video:duration" content="-1"><meta property="video:duration" content="42">');
  expect(overviewFromHtml(page).overview).toEqual({ isVideo: true, durationSec: 42 });
});

test('B站来源走元数据接口，带每个分P的时长', async () => {
  const fixture = new PlatformFixture();
  const bili = 'https://www.bilibili.com/video/BV1aa411a7aa/?p=2';
  expect(await readOverview(bili, fixture, noBrowser, limit, { target: matchVideo(bili) })).toEqual({
    title: '竞赛介绍', author: '作者', durationSec: 120, description: '简介第一行。\n简介第二行。',
    parts: [{ page: 1, title: '介绍', durationSec: 90 }, { page: 2, title: '附录', durationSec: 30 }],
  });
  expect(fixture.visualFrom).toBeUndefined();
  expect(fixture.requests).toBe(2);
});

test('短链已取回的页面直接使用，不再请求', async () => {
  const op = visualOperation({});
  const document: PublicResponse = { url, status: 200, headers: { 'content-type': 'text/html' },
    body: Buffer.from(html('<meta property="og:title" content="短链落地页">')) };
  expect(await readOverview('https://short.example/abc', op, noBrowser, limit, { response: document })).toEqual({ title: '短链落地页' });
  expect(op.requests).toEqual([]);
});

function rendering(op: ReturnType<typeof visualOperation>) {
  const renderer = fixtureRenderer(op);
  const open: OpenVideo<VideoOverview> = (hooks, document) => renderer.collect(url, op, 800, hooks, document);
  return { renderer, open };
}

test('空壳页用已取回的入口渲染，元数据出现即返回，渲染前已切换截图上限', async () => {
  const shell = html('', `<script>setTimeout(() => {
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="渲染后的标题"><meta property="og:video:duration" content="61">');
  }, 300)</script>`);
  const op = visualOperation({ [url]: { type: 'text/html', body: shell } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit)).toEqual({ isVideo: true, title: '渲染后的标题', durationSec: 61 });
    expect(op.visualFrom).toBe(1);
  } finally { await renderer.stop(); }
});

test('静态页只有 <title> 时仍渲染，取渲染后的标题', async () => {
  const page = html('<title>站点通用标题</title>', `<script>
    document.head.insertAdjacentHTML('beforeend', ${JSON.stringify(jsonLd({ '@type': 'VideoObject', name: '视频标题' })).replaceAll('</', '<\\/')});
  </script>`);
  const op = visualOperation({ [url]: { type: 'text/html', body: page } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit)).toEqual({ isVideo: true, title: '视频标题' });
  } finally { await renderer.stop(); }
});

test('渲染后始终没有结构化标题时，在 load 后等待一段时间再取 <title> 和 description', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('', `<script>document.title = '脚本写入的标题';
    addEventListener('load', () => setTimeout(() => document.head.insertAdjacentHTML('beforeend', '<meta name="description" content="load 后写入的简介">'), 100));
  </script>`) } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 600)).toEqual({ title: '脚本写入的标题', description: 'load 后写入的简介' });
  } finally { await renderer.stop(); }
});

test('宽限到期时 <title> 仍为空，继续等到脚本写入标题', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('<title></title>',
    `<script>addEventListener('load', () => setTimeout(() => document.title = '晚写入的标题', 1200));</script>`) } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 300, 5000)).toEqual({ title: '晚写入的标题' });
  } finally { await renderer.stop(); }
});

test('只有作者或面包屑的微数据名称时不算有标题，继续等到晚写入的标题', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('', `<div itemscope itemtype="http://schema.org/VideoObject">
    <span itemprop="author" itemscope itemtype="http://schema.org/Person"><meta itemprop="name" content="作者"></span></div>
    <div itemscope itemtype="http://schema.org/BreadcrumbList"><meta itemprop="name" content="面包屑"></div>
    <script>addEventListener('load', () => setTimeout(() => document.title = '晚写入的标题', 1200));</script>`) } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 300, 5000)).toEqual({ isVideo: true, title: '晚写入的标题', author: '作者' });
  } finally { await renderer.stop(); }
});

test('同一项的微数据名称先空后有值时，等待和提取都取第一个有值的名称', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('<meta itemprop="name" content=""><meta itemprop="name" content="微数据标题">') } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 300, 5000)).toEqual({ title: '微数据标题' });
  } finally { await renderer.stop(); }
});

test('标题一直为空时，追加等待到期后按当时内容返回', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('<meta name="description" content="只有简介">',
    `<script>addEventListener('load', () => setTimeout(() => document.querySelector('meta[name="description"]').content = '追加等待中写入的简介', 1000));</script>`) } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 300, 1500)).toEqual({ description: '追加等待中写入的简介' });
  } finally { await renderer.stop(); }
});

test('抖音概览在原址重载后取得标题', async () => {
  const douyin = 'https://www.douyin.com/video/1234567890123456789';
  const page = html('', `<script>if (!sessionStorage.ready) { sessionStorage.ready = 'yes'; location.reload(); }
    else document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="刷新后的标题">');</script>`);
  const op = visualOperation({ [douyin]: { type: 'text/html', body: page } });
  const renderer = fixtureRenderer(op);
  try {
    const document = await op.get(douyin);
    expect(await readOverview(douyin, op, (hooks, entry) => renderer.collect(douyin, op, 800, hooks, entry), limit, { response: document }))
      .toEqual({ title: '刷新后的标题' });
    expect(op.visualFrom).toBe(1);
  } finally { await renderer.stop(); }
});

test('结构化标题在 load 前出现时，等到 load 后再取', async () => {
  const page = html('<meta property="og:description" content="静态简介">', `<script>
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="加载前">');
    addEventListener('load', () => document.querySelector('meta[property="og:title"]').content = '加载后');
  </script><script async src="/slow.js"></script>`);
  const op = visualOperation({ [url]: { type: 'text/html', body: page }, 'https://clips.example/slow.js': { type: 'text/javascript', body: '' } });
  const get = op.get.bind(op);
  op.get = async (input, options) => {
    if (input.endsWith('/slow.js')) await new Promise(resolve => setTimeout(resolve, 1500));
    return get(input, options);
  };
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit)).toEqual({ title: '加载后', description: '静态简介' });
  } finally { await renderer.stop(); }
});

test('load 后延迟刷新时，宽限从新文档的 load 起算，等到晚到的标题', async () => {
  const douyin = 'https://www.douyin.com/video/1234567890123456789';
  const page = html('<title>站点通用标题</title>', `<script>
    if (!sessionStorage.ready) addEventListener('load', () => setTimeout(() => { sessionStorage.ready = 'yes'; location.reload(); }, 300));
    else addEventListener('load', () => setTimeout(() =>
      document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="刷新后的标题">'), 300));
  </script><script async src="/slow.js"></script>`);
  const op = visualOperation({ [douyin]: { type: 'text/html', body: page }, 'https://www.douyin.com/slow.js': { type: 'text/javascript', body: '' } });
  const get = op.get.bind(op);
  let slowRequests = 0;
  op.get = async (input, options) => {
    if (input.endsWith('/slow.js') && ++slowRequests > 1) await new Promise(resolve => setTimeout(resolve, 1500));
    return get(input, options);
  };
  const renderer = fixtureRenderer(op);
  try {
    const document = await op.get(douyin);
    expect(await readOverview(douyin, op, (hooks, entry) => renderer.collect(douyin, op, 800, hooks, entry), limit, { response: document }, 1000))
      .toEqual({ title: '刷新后的标题' });
  } finally { await renderer.stop(); }
});

test('load 后 replaceState 不重新计时，宽限到期照常返回', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: html('<title>页面标题</title>',
    `<script>addEventListener('load', () => {
      setTimeout(() => history.replaceState(null, '', '/v/42?from=load'), 100);
      setTimeout(() => document.title = '重新计时才会读到的标题', 2500);
    });</script>`) } });
  const { renderer, open } = rendering(op);
  try {
    expect(await readOverview(url, op, open, limit, undefined, 600)).toEqual({ title: '页面标题', renderedUrl: url + '?from=load' });
  } finally { await renderer.stop(); }
});

test('页面里出现结构化标题之前不解析整页，只解析一次', async () => {
  const shell = html('<script type="application/ld+json">{"@type":"WebPage","name":"不是视频"}</script>', `<script>setTimeout(() => {
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="晚到的标题">');
  }, 1600)</script>`);
  const op = visualOperation({ [url]: { type: 'text/html', body: shell } });
  const renderer = fixtureRenderer(op);
  let parses = 0;
  const open: OpenVideo<VideoOverview> = (hooks, document) => renderer.collect(url, op, 800, target => {
    const found = hooks(target);
    return { ...found, collect: page => {
      const content = page.content.bind(page);
      page.content = () => { parses++; return content(); };
      return found.collect(page);
    } };
  }, document);
  try {
    expect(await readOverview(url, op, open, limit)).toEqual({ title: '晚到的标题' });
    expect(parses).toBe(1);
  } finally { await renderer.stop(); }
});

test('带端口的 B站链接不是登记来源，按普通网页读取', async () => {
  const bili = 'https://www.bilibili.com:8443/video/BV1aa411a7aa/';
  const op = visualOperation({ [bili]: { type: 'text/html', body: html('<meta property="og:title" content="普通网页">') } });
  expect(matchVideo(bili)).toBeUndefined();
  expect(await readOverview(bili, op, noBrowser, limit, {})).toEqual({ title: '普通网页' });
  expect(op.requests).toEqual([bili]);
});

test('渲染后的 HTML 超出单次读取上限时在解析前拒绝', async () => {
  const shell = html('', `<script>document.head.insertAdjacentHTML('beforeend', '<meta property="og:title" content="渲染后的标题">');
    document.body.insertAdjacentHTML('beforeend', '<p>' + 'x'.repeat(4000) + '</p>');</script>`);
  const op = visualOperation({ [url]: { type: 'text/html', body: shell } });
  const { renderer, open } = rendering(op);
  try {
    await expect(readOverview(url, op, open, 2000)).rejects.toMatchObject({ kind: 'source_limit' });
  } finally { await renderer.stop(); }
});

test('通用渲染概览在 B站视频页跳到语言版本后取标题和网址', async () => {
  const bili = 'https://www.bilibili.com/video/BV1aa411a7aa/', language = 'https://www.bilibili.com/zh-Hans/video/BV1aa411a7aa/';
  const op = visualOperation({
    [bili]: { type: 'text/html', body: html('', `<script>location.href = ${JSON.stringify(language)};</script>`) },
    [language]: { type: 'text/html', body: html('<meta property="og:title" content="语言版本的标题">') },
  });
  const renderer = fixtureRenderer(op);
  try {
    expect(await readOverview(bili, op, (hooks, entry) => renderer.collect(bili, op, 800, hooks, entry), limit, {}))
      .toEqual({ title: '语言版本的标题', renderedUrl: language });
  } finally { await renderer.stop(); }
});
