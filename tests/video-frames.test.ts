import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { WorldContext } from 'cortico/world.ts';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { SURFING_DEFAULTS, type SurfingConfigSection } from '../src/config.ts';
import { frameGrid } from '../src/frame-sheet.ts';
import { PublicClient, ReadError } from '../src/network.ts';
import { PageReader } from '../src/page-reader.ts';
import { readVideo, type VideoCallContext } from '../src/video-read.ts';
import { SurfingWorld } from '../src/world.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { visualOperation } from './visual-fixture.ts';

const video = 'https://clips.example/film', mode = 'frames';
const config = SURFING_DEFAULTS;
const open = vi.fn(() => { throw new Error('unexpected browser'); });
const context = { config, open, screenshot: async () => { throw new Error('unexpected screenshot'); } };

test('概览、字幕、评论均拒收取帧参数', () => {
  for (const name of ['startSec', 'endSec', 'count', 'timesSec'])
    for (const mode of [undefined, 'overview', 'subtitles', 'comments'])
      expect(() => readVideo({ video, mode, [name]: 1 }, context))
        .toThrowError('startSec、endSec、timesSec、count 仅用于 frames。');
});

test('frames 联网前拒绝参数冲突、无效秒数和帧数', () => {
  const reject = (args: Record<string, unknown>, message: string) =>
    expect(() => readVideo({ video, mode, ...args }, context)).toThrowError(expect.objectContaining({ kind: 'invalid_input', message }));
  for (const name of ['part', 'sort', 'replyTo', 'cursor', 'pageRef'])
    reject({ [name]: 'x' }, 'frames 不接受 part、sort、replyTo、cursor 或 pageRef。');
  for (const name of ['startSec', 'endSec', 'count'])
    reject({ [name]: 1, timesSec: [0] }, 'timesSec 不能与 startSec、endSec 或 count 同传。');
  for (const timesSec of [null, 2, [], [1,2,3,4,5,6,7,8,9], [-1], [NaN], [Infinity], [1,1], [2,1], ['0']])
    reject({ timesSec }, 'timesSec 请填 1–8 个严格递增的非负有限秒数。');
  for (const count of [0, -1, 9, 1.5, Infinity, NaN, '2', null]) reject({ count }, 'count 请填 1–8 的整数。');
  for (const args of [{ startSec: -1 }, { startSec: null }, { startSec: Infinity }, { endSec: NaN }, { endSec: '2' },
    { endSec: 0 }, { startSec: 2, endSec: 2 }, { startSec: 2, endSec: 1 }])
    reject(args, '起止秒数须为非负有限数，endSec 须大于 startSec。');
  reject({ video: 'invalid' }, '提供视频链接、分享短链或视频 ID。');
});

test('禁用画面的来源在打开浏览器前拒绝，直链不发请求', async () => {
  const watch = 'https://www.youtube.com/watch?v=YE7VzlLtp-4';
  for (const video of [watch, 'https://youtu.be/YE7VzlLtp-4', 'https://www.youtube.com/shorts/YE7VzlLtp-4'])
    expect(() => readVideo({ video, mode }, context)).toThrowError('此来源暂不支持看画面。');
  const op = visualOperation({});
  op.get = async () => ({ status: 200, url: watch, headers: {}, body: Buffer.alloc(0) });
  await expect(readVideo({ video, mode }, context).load(undefined, op)).rejects.toThrow('此来源暂不支持看画面。');
  expect(open).not.toHaveBeenCalled();
});

test('下载超额沿用错误类型，给出缩小范围的提示', async () => {
  const op = visualOperation({});
  op.get = async () => { throw new ReadError('source_limit', '单次读取的下载量已触及配置上限。'); };
  await expect(readVideo({ video, mode }, context).load(undefined, op)).rejects.toMatchObject({
    kind: 'source_limit', message: '单次读取的下载量已触及配置上限。可减少帧数或缩小范围。',
  });
});

const movie = readFileSync(new URL('./fixtures/color-steps.webm', import.meta.url));
const colors = ['100', '010', '001', '110', '101', '011'];

test('分享短链取画面保留分P和落地响应，回执省略时长的浮点尾数', async () => {
  const share = 'https://b23.tv/sample', url = 'https://www.bilibili.com/video/BV1Rh4y1v7Ya/?p=2';
  const html = `<video src="data:video/webm;base64,${movie.toString('base64')}"></video><script>
    Object.defineProperty(document.querySelector('video'), 'duration', {value: 5.739999999999999});
  </script>`;
  const op = visualOperation({ [url]: { type: 'text/html', body: html } });
  const get = op.get.bind(op);
  op.get = input => input === share ? get(url) : get(input);
  const reader = new PageReader(fixtureRenderer(op));
  const ctx: VideoCallContext = { ...context, open: (url, operation) => reader.open(url, operation, config.reading.maxImageDimension) };
  const result = await readVideo({ video: share, mode, timesSec: [2.5] }, ctx).load(undefined, op);
  expect(result.source).toBe(url);
  expect(result.header![1]).toContain('时长 5.74 秒');
  expect(op.requests.filter(r => r === url)).toHaveLength(2);
});

const requests: string[] = [];
const server = createServer((req, res) => {
  requests.push([req.method, req.url, req.headers.range].filter(Boolean).join(' '));
  if (req.url === '/steps') {
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || movie.length - 1), movie.length - 1);
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${movie.length}` }) }).end(movie.subarray(start, end + 1));
    return;
  }
  let html = '<video preload="none" src="/steps"></video>';
  if (req.url === '/blocked') html += `<script>document.querySelector('video').onseeked=()=>{
    const overlay=document.body.appendChild(document.createElement('div'));
    overlay.style.cssText='display:block!important;position:fixed;inset:0;z-index:2147483647';
  }</script>`;
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});

let origin: string, browser: Browser, probe: Page, world: SurfingWorld;
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://clips.example:${(server.address() as { port: number }).port}`;
  const cfg = structuredClone(config);
  cfg.network.proxyCompatibility = true;
  cfg.network.customProxyRanges = '127.0.0.0/8';
  world = new SurfingWorld({ cfg } as WorldContext<SurfingConfigSection>, new PublicClient(async () => [{ address: '127.0.0.1', family: 4 }]));
  browser = await chromium.launch({ chromiumSandbox: true });
  probe = await browser.newPage();
});

afterAll(async () => {
  await world?.stop();
  await browser?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function sample(args: Record<string, unknown>, path = '/watch') {
  requests.length = 0;
  const tool = world.tools().find(tool => tool.name === 'surfing_read_video')!;
  const result = await tool.handler({ video: origin + path, mode, ...args }, { role: 'test', log: {} as never });
  if (typeof result === 'string') throw new Error(result);
  return result;
}

async function checkSheet(args: Record<string, unknown>, targets: number[]) {
  const result = await sample(args);
  expect(result.failed, result.text).toBeFalsy();
  expect(result.text).not.toMatch(/pageRef|cursor/);
  expect(result.blobs).toHaveLength(1);
  const blob = result.blobs![0];
  if (!('bytes' in blob)) throw new Error('缺少画面字节');
  expect(blob).toMatchObject({ mime: 'image/jpeg', name: 'frames.jpg' });
  const pairs = Array.from(result.text.matchAll(/([\d.]+) → ([\d.]+)/g), m => [Number(m[1]), Number(m[2])]);
  expect(pairs.map(pair => pair[0])).toEqual(targets.map(t => Number(t.toFixed(3))));
  for (const [i, [target, pts]] of pairs.entries()) {
    expect(Math.abs(pts - target)).toBeLessThan(0.25);
    if (i) expect(pts).toBeGreaterThan(pairs[i - 1][1]);
  }
  const count = targets.length;
  const grid = frameGrid({ width: 160, height: 90 }, count, 1600);
  const decoded = await probe.evaluate(async ({ data, grid, count }) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))]));
    const { width, height } = img;
    const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const { columns, rows, cell, gap, bar } = grid;
    const pitch = cell.height + bar + gap;
    const rgb = Array.from({ length: count }, (_, i) => {
      const row = Math.floor(i / columns), n = Math.min(columns, count - row * columns);
      const x = width / 2 + (i % columns - (n - 1) / 2) * (cell.width + gap);
      const y = (height - rows * pitch + gap + cell.height) / 2 + row * pitch;
      return Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3), v => Math.round(v / 255)).join('');
    });
    return { width, height, rgb };
  }, { data: Buffer.from(blob.bytes).toString('base64'), grid, count });
  expect(decoded).toEqual({ width: count === 1 ? 160 : 350, height: count === 1 ? 90 : 320,
    rgb: targets.map(t => colors[Math.floor(t)]) });
  return result.text;
}

test.each([1,2,3,4,5,6,7,8])('工具从 Range 视频取 %i 帧，逐格核对颜色、尺寸和呈现时间', async count => {
  const targets = Array.from({ length: count }, (_, i) => (i + 0.5) * 6 / count);
  const text = await checkSheet(count === 6 ? {} : { count }, targets);
  expect(text).toContain(`取样范围 0–6 秒，时长 6 秒`);
  expect(text).toContain(`${count}/${count} 帧`);
  expect(requests.filter(r => r === 'GET /watch')).toHaveLength(2);
  expect(requests).toContain('GET /steps bytes=0-');
});

test('截到片尾后重算小数中点', async () => {
  const text = await checkSheet({ startSec: 3.5, endSec: 20, count: 2 }, [4.125, 5.375]);
  expect(text).toContain('取样范围 3.5–6 秒');
  expect(text).toContain('视频仅 6 秒，已取至片尾。');
});

test('指定时间点，跳过重复画面和越界点后按实际帧数出图', async () => {
  const text = await checkSheet({ timesSec: [1.5, 1.51, 6, 15] }, [1.5]);
  expect(text).toContain('单帧 1/4 帧');
  expect(text).toContain('未取到：1.51 秒（未取得新画面），6 秒（超出视频范围），15 秒（超出视频范围）');
  await checkSheet({ timesSec: [3.25] }, [3.25]);
  await checkSheet({ timesSec: [0, 0.5, 1.5, 2.5, 3.5, 4.5, 5.25, 5.75] }, [0, 0.5, 1.5, 2.5, 3.5, 4.5, 5.25, 5.75]);
});

test('起点到片尾、时间点全部越界和零帧均报错', async () => {
  expect(await sample({ startSec: 6 })).toMatchObject({ failed: true, text: '[tool failed] 起点已到片尾，视频时长为 6 秒。' });
  expect(await sample({ timesSec: [6, 13] })).toMatchObject({ failed: true,
    text: '[tool failed] 时间点 6 超出视频范围，请填 0 到 6 秒之间的值，不含 6。' });
  expect(await sample({ timesSec: [1] }, '/blocked')).toMatchObject({ failed: true,
    text: '[tool failed] 未取得视频画面。1 秒（无法确认视频画面区域）' });
});
