import { afterAll, beforeAll, expect, test } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { frameGrid, frameSheet } from '../src/frame-sheet.ts';

let browser: Browser, probe: Page;
beforeAll(async () => {
  browser = await chromium.launch({ chromiumSandbox: true });
  probe = await (await browser.newContext()).newPage();
});
afterAll(async () => { await browser?.close(); });

async function solidFrames(width: number, height: number) {
  const urls = await probe.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    return Array.from({ length: 8 }, (_, i) => {
      ctx.fillStyle = `rgb(230, ${50 + 20 * i}, 30)`;
      ctx.fillRect(0, 0, width, height);
      return canvas.toDataURL().split(',')[1];
    });
  }, { width, height });
  return urls.map((data, i) => ({ image: Buffer.from(data, 'base64'), ptsSec: i + 0.125 }));
}

test.each([
  { width: 640, height: 360, sheet: [1310, 860], six: [425, 239], eight: [423, 238] },
  { width: 576, height: 1024, sheet: [750, 1420], six: [240, 426], eight: [236, 420] },
])('$width × $height 单张保留原图比例，2–8 帧共用四格外尺寸，逐格核对颜色和时间条', async source => {
  const { width, height, sheet, six, eight } = source;
  const samples = await solidFrames(width, height);
  const context = probe.context();
  for (let count = 1; count <= 8; count++) {
    const frames = samples.slice(0, count);
    const { grid, bytes } = await frameSheet(context, { width, height, frames }, 1600);
    expect(context.pages()).toEqual([probe]);
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
    if (count === 6 || count === 8) expect([grid.cell.width, grid.cell.height]).toEqual(count === 6 ? six : eight);
    const result = await probe.evaluate(async ({ data, grid, count }) => {
      const img = new Image();
      img.src = 'data:image/jpeg;base64,' + data;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
      const pixel = (x: number, y: number) => 4 * (y * img.width + x);
      const { columns, rows, cell, gap, bar } = grid;
      const pitch = cell.height + gap + bar;
      const cells = Array.from({ length: count }, (_, i) => {
        const row = Math.floor(i / columns), n = Math.min(columns, count - row * columns);
        const x = Math.round((img.width - n * (cell.width + gap) + gap) / 2) + i % columns * (cell.width + gap);
        const y = Math.round((img.height - rows * pitch + gap) / 2) + row * pitch;
        const cx = x + Math.floor(cell.width / 2), cy = y + Math.floor(cell.height / 2);
        const red = (x: number, y: number) => pixels[pixel(x, y)] - pixels[pixel(x, y) + 2] > 90;
        let w = 0, h = 0, ink = 0;
        while (x + w < img.width && red(x + w, cy)) w++;
        while (y + h < img.height && red(cx, y + h)) h++;
        for (let j = y + cell.height; j < y + cell.height + bar; j++)
          for (let k = x; k < x + cell.width; k++) if (pixels[pixel(k, j) + 2] > 180) ink++;
        return { w, h, ink, green: pixels[pixel(cx, cy) + 1] };
      });
      return { size: [img.width, img.height], cells };
    }, { data: bytes.toString('base64'), grid, count });
    expect(result.size).toEqual(count === 1 ? [width, height] : sheet);
    for (const [i, measured] of result.cells.entries()) {
      expect(Math.abs(measured.green - (50 + i * 20))).toBeLessThan(4);
      expect(Math.abs(measured.w - grid.cell.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(measured.h - grid.cell.height)).toBeLessThanOrEqual(1);
      expect(measured.ink > 0).toBe(count > 1);
    }
  }
});

test('最长边上限等比缩小单张和整张拼图，不放大小视频', () => {
  const large = { width: 1920, height: 1080 };
  expect(frameGrid(large, 1, 512)).toMatchObject({ width: 512, height: 288 });
  for (let n = 2; n <= 8; n++) expect(frameGrid(large, n, 512)).toMatchObject({ width: 512, height: 336 });
  const small = { width: 320, height: 176 };
  expect(frameGrid(small, 2, 1600)).toMatchObject({ width: 670, height: 492, cell: small });
});

test('竖屏单张不把视口内的截图放大到视频轨道尺寸', async () => {
  const [frame] = await solidFrames(270, 480);
  const { grid } = await frameSheet(probe.context(), { width: 1080, height: 1920, frames: [frame] }, 640);
  expect(grid).toMatchObject({ width: 270, height: 480 });
});
