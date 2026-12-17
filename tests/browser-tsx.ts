// Run through the same loader as Cortico. Vitest transforms TypeScript before Playwright sees it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { captureFrames } from '../src/frame-capture.ts';
import { frameSheet } from '../src/frame-sheet.ts';
import { captureScreen } from '../src/visual-page.ts';
import { renderPdf } from '../src/pdf-reader.ts';
import { readOverview } from '../src/video-overview.ts';
import { PageReader } from '../src/page-reader.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { pdfFixture, visualOperation } from './visual-fixture.ts';

const url = 'https://clips.example/film';
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true, chromiumSandbox: true }); });
after(async () => { await browser?.close(); });

test('tsx 下选择主视频、定位两帧并拼图', async t => {
  const movie = readFileSync(new URL('./fixtures/color-steps.webm', import.meta.url));
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: `<video muted src="data:video/webm;base64,${movie.toString('base64')}"></video>` }));
  await page.goto(url);
  const capture = await captureFrames(page, () => [0.5, 2.5],
    { maxImageDimension: 800, deadlineMs: Date.now() + 20000 }, t.signal);
  assert.deepEqual(capture.frames.map(frame => frame.targetSec), [0.5, 2.5]);
  const sheet = await frameSheet(context, capture, 800);
  assert.equal(sheet.bytes.readUInt16BE(0), 0xffd8);
});

test('tsx 下检查遮挡层、识别并点击按钮、翻屏截图', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<button onclick="document.title=this.innerText">More</button><main style="height:200vh"></main>');
  const first = await captureScreen(page, 1, [], false);
  assert.equal(first.buttons[0].label, 'More');
  const next = await captureScreen(page, 2, [{ page: 1, button: first.buttons[0] }], false);
  assert.equal(next.title, 'More');
  assert.ok(next.y > 0 && next.bytes.length > 0);
});

test('tsx 下读取动态视频标题', async () => {
  const op = visualOperation({ [url]: { type: 'text/html', body: '<script>document.title="Film"</script>' } });
  const reader = new PageReader(fixtureRenderer(op));
  try {
    const overview = await readOverview(url, op, reader.open(url, op, 800), 10000, {}, 0, 0);
    assert.equal(overview.title, 'Film');
  } finally { await reader.stop(); }
});

test('tsx 下提取 PDF 文字和图像', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await renderPdf(context, pdfFixture(), 1, 800, true);
  assert.match(page.text, /Page One/);
  assert.ok(page.image?.length);
});
