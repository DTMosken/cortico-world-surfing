import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { captureFrames } from '../src/frame-capture.ts';
import { boundedRange } from '../src/browser-network.ts';
import { SURFING_DEFAULTS } from '../src/config.ts';
import { PublicClient, type ReadOperation } from '../src/network.ts';
import { PageReader, Renderer } from '../src/page-reader.ts';
import { readVideo } from '../src/video-read.ts';

// 10 identical 160×90 JPEGs per color (Pillow quality 95), in the RGB order below, piped to
// ffmpeg -f image2pipe -framerate 10 -c:v mjpeg -i pipe:0 -c:v libvpx -g 10 -pix_fmt yuv420p color-steps.webm
const colors = ['100', '010', '001', '110', '101', '011'];
const movie = readFileSync(new URL('./fixtures/color-steps.webm', import.meta.url));
const video = '<video preload="none" controls loop src="/steps"></video>';
let server: Server, url: string, html: string, op: ReadOperation, renderer: Renderer;
let requests: string[], args: string[];
let media: Buffer;
let durationSec: number;

function operation(maxVisualDownloadBytes = 100000) {
  return new PublicClient(async () => [{ address: '127.0.0.1', family: 4 }]).operation({
    requestTimeoutMs: 20000, maxDownloadBytes: 1000, maxVisualDownloadBytes,
    proxyCompatibility: true, customProxyRanges: '127.0.0.0/8',
  });
}

beforeEach(async () => {
  requests = [];
  media = movie;
  durationSec = 6;
  html = video;
  server = createServer(async (req, res) => {
    requests.push([req.method, req.url, req.headers.range].filter(Boolean).join(' '));
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/away' }).end();
      return;
    }
    if (req.url === '/away') {
      res.writeHead(302, { location: `http://127.0.0.1:${new URL(url).port}/steps` }).end();
      return;
    }
    if (req.url !== '/steps') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
      return;
    }
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] ?? 0), end = Number(range?.[2] || media.length - 1);
    if (end >= media.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${media.length}` }).end();
      return;
    }
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${media.length}` }) });
    if (range) return res.end(media.subarray(start, end + 1));
    // Stream the full response so a client disconnect is observable before end().
    for (let offset = 0; offset < media.length; offset += 65536) {
      if (res.destroyed) return;
      res.write(media.subarray(offset, offset + 65536));
      await setImmediate();
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://clips.example:${(server.address() as { port: number }).port}/watch`;
  op = operation();
  renderer = new Renderer(async options => {
    args = options!.args!;
    return chromium.launch(options);
  });
});

afterEach(async () => {
  op.close();
  await renderer.stop();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function pixels(page: Page, png: Buffer) {
  return page.evaluate(async data => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))]));
    const { width, height } = img;
    const ctx = new OffscreenCanvas(width, height).getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const samples = [[1, 1], [1, height - 2], [width - 2, 1], [width - 2, height - 2], [width / 2, height / 2]];
    return { width, height, rgb: samples.map(([x, y]) =>
      Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3), v => Math.round(v / 255)).join('')) };
  }, png.toString('base64'));
}

function collect(targets: number[], budget = 15000, maxImageDimension = 640) {
  return renderer.collect(url, op, 1000, () => ({ media: true, async collect(page) {
    const result = await captureFrames(page, duration => {
      expect(duration).toBeCloseTo(durationSec);
      return targets;
    }, { deadlineMs: Date.now() + budget, maxImageDimension }, op.signal);
    const blank = await page.context().newPage();
    const decoded = await Promise.all(result.frames.map(f => pixels(blank, f.image)));
    return { ...result, decoded };
  } }));
}

test('真实 Range 视频逐秒取六帧，核对回调时间、四角和中心，禁用硬解和 POST', async () => {
  html += '<script>fetch("/write",{method:"POST"}).catch(()=>{})</script>';
  const targets = colors.map((_, i) => i + 0.53);
  const result = await collect(targets);
  expect(result).toMatchObject({ url, width: 160, height: 90, missed: [] });
  expect(result.frames.map(f => f.targetSec)).toEqual(targets);
  expect(result.frames.map(f => f.ptsSec)).toEqual(colors.map((_, i) => i + 0.5));
  expect(result.decoded).toEqual(colors.map(color => ({ width: 160, height: 90, rgb: Array(5).fill(color) })));
  expect(requests).toContain('GET /steps bytes=0-');
  expect(requests.some(r => r.startsWith('POST'))).toBe(false);
  expect(op.downloadedBytes).toBeGreaterThanOrEqual(movie.length);
  expect(args).toEqual(expect.arrayContaining(['--disable-gpu', '--disable-accelerated-video-decode', '--disable-gpu-compositing']));
});

// Fill the timeline with VP8 frames from color-steps.webm at its original 10 fps.
function useLargeMovie(clustersPerColor = 1000) {
  const framesPerCluster = 100;
  const clusterMs = framesPerCluster * 100;
  const count = clustersPerColor * colors.length;
  durationSec = count * clusterMs / 1000;

  let block = movie.indexOf(Buffer.from('1f43b675', 'hex')) + 9;
  const clusters = colors.map((_, i) => {
    // Each color in the source has ten SimpleBlocks with one-byte sizes.
    if (i > 0) {
      for (let j = 0; j < 10; j++) block += 2 + (movie[block + 1] & 127);
    }
    const key = movie.subarray(block, block + 2 + (movie[block + 1] & 127));
    const cluster = Buffer.concat([Buffer.from('1f43b6754000e78400000000', 'hex'), ...Array(framesPerCluster).fill(key)]);
    cluster.writeUInt16BE(0x4000 + cluster.length - 6, 4);
    for (let j = 0; j < framesPerCluster; j++) cluster.writeUInt16BE(j * 100, 12 + j * key.length + 3);
    return cluster;
  });

  const info = movie.subarray(0xd1, 0x157); // Info and Tracks
  const cue = Buffer.from('bb91b38400000000b789f78101f18400000000', 'hex');
  const cues = Buffer.alloc(8 + count * cue.length);
  cues.write('1c53bb6b', 'hex');
  cues.writeUInt32BE(0x10000000 + count * cue.length, 4);
  let pos = info.length + cues.length;
  media = Buffer.alloc(48 + pos + clustersPerColor * clusters.reduce((sum, c) => sum + c.length, 0));
  movie.copy(media, 0, 0, 48);
  const segment = media.subarray(48);
  media.writeUInt32BE(segment.length, 44);
  info.copy(segment);
  segment.writeDoubleBE(durationSec * 1000, 45);
  for (let i = 0; i < count; i++) {
    const cluster = clusters[Math.floor(i / clustersPerColor)];
    cue.writeUInt32BE(i * clusterMs, 4);
    cue.writeUInt32BE(pos, 15);
    cue.copy(cues, 8 + i * cue.length);
    cluster.writeUInt32BE(i * clusterMs, 8);
    cluster.copy(segment, pos);
    pos += cluster.length;
  }
  cues.copy(segment, info.length);
}

test('直接传大视频网址时提前关闭首个无 Range 响应，再按范围取六帧', async () => {
  useLargeMovie();
  expect(media.length).toBeGreaterThan(8 * 1024 * 1024);
  op.close();
  op = operation(16 * 1024 * 1024);
  let closedEarly = false;
  server.once('request', (_req, res) => {
    res.once('close', () => { closedEarly = !res.writableEnded; });
  });
  const reader = new PageReader(renderer);
  const video = new URL('/steps', url).href;
  const result = await readVideo({ video, mode: 'frames' }, {
    config: SURFING_DEFAULTS,
    open: (input, operation) => reader.open(input, operation, SURFING_DEFAULTS.reading.maxImageDimension),
    screenshot: async () => { throw new Error('unexpected screenshot'); },
  }).load(undefined, op);
  expect(requests[0]).toBe('GET /steps');
  expect(closedEarly).toBe(true);
  expect(requests.filter(r => r === 'GET /steps')).toHaveLength(1);
  expect(requests.some(r => /^GET \/steps bytes=[1-9]\d*-\d+$/.test(r))).toBe(true);
  expect(result.source).toBe(video);
  expect(result.header![1]).toContain('6/6 帧');
  expect(result.image?.mime).toBe('image/jpeg');
  expect(op.downloadedBytes).toBeLessThan(media.length / 3);
});

test('从大文件按 Range 取六帧，传输量显著小于文件大小', async () => {
  useLargeMovie();
  op.close();
  op = operation(16 * 1024 * 1024);
  const sockets: Socket[] = [];
  const connect = op.connect.bind(op);
  op.connect = async url => {
    const s = await connect(url);
    sockets.push(s);
    return s;
  };
  const times = colors.map((_, i) => i * durationSec / colors.length + 0.5);
  const targets = times.map(t => t + 0.03);
  const result = await collect(targets);
  expect(result.missed).toEqual([]);
  expect(result.frames.map(f => f.targetSec)).toEqual(targets);
  expect(result.frames.map(f => f.ptsSec)).toEqual(times);
  expect(result.decoded.map(f => f.rgb)).toEqual(colors.map(c => Array(5).fill(c)));
  expect(requests.some(r => /^GET \/steps bytes=[1-9]\d*-\d+$/.test(r))).toBe(true);
  expect(op.downloadedBytes).toBeGreaterThan(512 * 1024);
  expect(op.downloadedBytes).toBeLessThan(media.length / 3);
  expect(sockets.reduce((sum, s) => sum + s.bytesRead, 0)).toBeLessThan(media.length / 2);
});

test.each([2536, 8388608])('媒体请求起点 %i 已达到或超过上次总长时保留开放 Range', start => {
  expect(boundedRange({ Range: `bytes=${start}-` }, 2536)).toBeUndefined();
});

test('严格检查 Range 的服务端能返回短于一个分段的尾部帧', async () => {
  useLargeMovie(393); // The last cluster starts 437 bytes past the 20 MiB boundary.
  op.close();
  op = operation(16 * 1024 * 1024);
  const result = await collect([0.5, durationSec - 0.5]);
  expect(result.frames.map(f => f.ptsSec)).toEqual([0.5, durationSec - 0.5]);
  expect(requests).toContain(`GET /steps bytes=20971520-${media.length - 1}`);
});

test('媒体分段继续共用同一次视觉下载限额', async () => {
  useLargeMovie();
  op.close();
  op = operation(700000);
  await expect(collect([4.5])).rejects.toMatchObject({kind:'source_limit'});
  expect(requests.filter(r => r.startsWith('GET /steps'))).toHaveLength(2);
  expect(op.downloadedBytes).toBeGreaterThan(700000);
});

test('媒体在第二次重定向指向 IP 时拒绝访问', async () => {
  html = '<video src="/redirect"></video>';
  await expect(collect([1])).rejects.toMatchObject({kind:'address_denied'});
  expect(requests).toContain('GET /away bytes=0-');
  expect(requests.some(r => r.startsWith('GET /steps'))).toBe(false);
});

test('选择视口内最大可见视频，移除遮罩，按每次定位后实际位置和缩小的尺寸截图', async () => {
  html = `<div style="height:2000px"></div><div style="position:fixed;top:100px;transform:translateX(20px)">
    <video style="width:800px;height:400px;position:fixed;left:960px" src="/steps"></video>
    <video style="opacity:0;width:900px;position:absolute" src="/steps"></video>
    <video id="main" src="/steps" style="width:400px"></video></div>
    <div style="position:fixed;inset:0;background:black;z-index:99"></div>
    <script>
      scrollTo(0,300);
      for(const el of document.querySelectorAll("video:not(#main)")) el.onseeked=()=>el.remove();
      main.onseeked=()=>main.style.setProperty('left', Math.round(main.currentTime)*50+'px','important');
    </script>`;
  const result = await collect([1.25, 4.75], 15000, 80);
  expect(result.decoded).toEqual(['010','101'].map(c => ({ width: 80, height: 45, rgb: Array(5).fill(c) })));
});

test('可见视频延迟挂载地址时优先于已就绪的隐藏视频', async () => {
  html = `<video id="hiddenClip" style="opacity:0" src="data:video/webm;base64,${movie.toString('base64')}"></video>
    <video id="main"></video>
    <script>
      hiddenClip.onseeked=()=>hiddenClip.remove();
      setTimeout(()=>main.src='/steps', 300);
    </script>`;
  const result = await collect([1.5]);
  expect(requests).toContain('GET /steps bytes=0-');
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5]);
});

test('可见视频一直没有地址时仍可回退到隐藏视频', async () => {
  html = `<video></video><div style="opacity:0">${video}</div>`;
  const result = await collect([1.5], 5000);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5]);
});

test.each(['opacity:0', 'visibility:hidden'])('唯一视频的祖先设为 %s 时仍能取到目标画面', async style => {
  html = `<div style="${style}">${video}</div>`;
  const result = await collect([1.5, 4.5]);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5, 4.5]);
  expect(result.decoded.map(f => f.rgb)).toEqual(['010', '101'].map(color => Array(5).fill(color)));
});

test('同站重载并延迟挂载后可取片头单帧', async () => {
  html = `<body><script>if(!location.search) location.replace('?lang=1');
    else setTimeout(()=>document.body.innerHTML='${video}',100)</script>`;
  const result = await collect([0]);
  expect(result.url).toBe(url + '?lang=1');
  expect(result.decoded[0].rgb).toEqual(Array(5).fill('100'));
});

test('采集中同站重载后丢弃旧文档的帧，重新定位', async () => {
  html += `<script>if (!location.search) document.querySelector('video').onseeked=e=>{
    if(e.target.currentTime>2) location.replace('?again');
  }</script>`;
  const result = await collect([1.5, 2.5]);
  expect(result.url).toBe(url + '?again');
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5, 2.5]);
});

test('相邻时间点仅差 0.04 秒但跨过帧边界时取得两种画面', async () => {
  const result = await collect([0.98, 1.02]);
  expect(result.missed).toEqual([]);
  expect(result.frames.map(f => f.ptsSec)).toEqual([0.9, 1]);
  expect(result.decoded.map(f => f.rgb)).toEqual(['100', '010'].map(color => Array(5).fill(color)));
});

test('相邻时间点落在当前帧时不重复截图', async () => {
  const result = await collect([1.5, 1.51]);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5]);
  expect(result.missed).toEqual([{ targetSec: 1.51, reason: '未取得新画面' }]);
});

test.each([['Infinity', '直播暂不支持看画面。'], ['NaN', '未取得视频时长，无法定位。']])('时长 %s', async (duration, message) => {
  html += `<script>Object.defineProperty(document.querySelector("video"),"duration",{value:${duration}})</script>`;
  await expect(collect([1])).rejects.toMatchObject({ kind: 'content_unavailable', message });
});

function audioSource() {
  const wav = Buffer.alloc(8044, 128);
  Buffer.from('52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000', 'hex').copy(wav);
  return 'data:audio/wav;base64,' + wav.toString('base64');
}

test.each(['加载失败', '纯音频'])('可见视频%s时立即使用已就绪的隐藏视频', async kind => {
  const src = kind === '加载失败' ? '/broken' : audioSource();
  html = `<video src="${src}"></video><video style="opacity:0" src="/steps"></video>`;
  const result = await collect([1.5], 1300);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5]);
  expect(result.decoded[0].rgb).toEqual(Array(5).fill('010'));
});

test('纯音频 video 没有可播放画面', async () => {
  html = `<video src="${audioSource()}"></video>`;
  await expect(collect([0])).rejects.toMatchObject({ message: '未找到可播放的视频画面。' });
});

test('定位后仍有遮挡，不返回错误区域', async () => {
  html += `<script>document.querySelector('video').onseeked=()=>{
    const box=document.body.appendChild(document.createElement('div'));
    box.style.cssText='display:block!important;position:fixed;inset:0;z-index:2147483647';
  }</script>`;
  const result = await collect([2]);
  expect(result.frames).toEqual([]);
  expect(result.missed).toEqual([{ targetSec: 2, reason: '无法确认视频画面区域' }]);
});

test('播放元素被替换时停止采集', async () => {
  html += `<script>document.querySelector('video').onseeked=e=>e.target.remove()</script>`;
  await expect(collect([2])).rejects.toMatchObject({ message: '已离开原视频，无法继续取帧。' });
});

const dropFrame = `<script>
  const v=document.querySelector('video'), request=v.requestVideoFrameCallback.bind(v);
  v.requestVideoFrameCallback=cb=>request(function check(t,m){
    if(m.mediaTime>=2 && m.mediaTime<3) request(check); else cb(t,m);
  });
</script>`;

test('seeked 后没有新帧跳过该点，继续定位，不复用上一帧', async () => {
  html += dropFrame;
  const result = await collect([1.5, 2.5, 3.5]);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5, 3.5]);
  expect(result.missed).toEqual([{ targetSec: 2.5, reason: '未取得目标帧' }]);
});

test('收尾截止时保留已确认帧，列出当前和剩余时间点', async () => {
  html += dropFrame;
  const result = await collect([1.5, 2.5, 4.5], 3500);
  expect(result.frames.map(f => f.ptsSec)).toEqual([1.5]);
  expect(result.missed.map(f => f.targetSec)).toEqual([2.5, 4.5]);
});

test('收尾时没有已确认帧按超时报错', async () => {
  html += dropFrame;
  await expect(collect([2.5], 1200)).rejects.toMatchObject({ kind: 'timeout' });
});

test('媒体响应计入同一次视觉下载限额', async () => {
  op.close();
  op = operation(movie.length);
  await expect(collect([2])).rejects.toMatchObject({ kind: 'source_limit' });
  expect(op.downloadedBytes).toBeGreaterThan(movie.length);
});

test.each(['collect', 'text', 'capture'])('%s 没有媒体权限时阻止视频 GET', async mode => {
  html = '<video src="/steps" autoplay muted></video>';
  const hooks = { async collect(page: Page) {
    await page.waitForFunction(() => document.querySelector('video')?.error, undefined, {timeout: 3000});
  } };
  if (mode === 'collect') await renderer.collect(url, op, 640, () => hooks);
  else await renderer.render(url, op, 10000, undefined, undefined, mode === 'capture' ? async () => false : undefined,
    { ...hooks, media: true });
  expect(requests.some(r => r.includes('/steps'))).toBe(false);
  expect(args).not.toContain('--disable-accelerated-video-decode');
});
