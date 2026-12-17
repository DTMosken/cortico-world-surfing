import type { BrowserContext } from 'playwright';

interface Size { width: number; height: number }
interface FrameSheet extends Size {
  frames: { ptsSec: number; image: Buffer }[];
}

function fit(width: number, height: number, maxWidth: number, maxHeight = maxWidth): Size {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The canvas keeps the four-frame dimensions for every grid. Ties favour fewer empty cells. */
export function frameGrid({ width, height }: Size, count: number, maxDimension: number) {
  if (count === 1) {
    const size = fit(width, height, maxDimension);
    return { ...size, cell: size, columns: 1, rows: 1, gap: 0, bar: 0 };
  }
  const base = fit(width, height, 640);
  const sheet = fit(2 * base.width + 30, 2 * base.height + 140, maxDimension);
  const scale = Math.min(1, Math.max(sheet.width, sheet.height) / 1000);
  const gap = Math.round(10 * scale), bar = Math.round(34 * scale);
  const grids = Array.from({ length: count }, (_, index) => {
    const columns = index + 1;
    const rows = Math.ceil(count / columns);
    const cell = fit(width, height, Math.floor((sheet.width - (columns + 1) * gap) / columns),
      Math.floor((sheet.height - (rows + 1) * gap) / rows) - bar);
    return { cell, columns, rows };
  });
  grids.sort((a, b) => b.cell.width * b.cell.height - a.cell.width * a.cell.height || a.columns * a.rows - b.columns * b.rows);
  return { ...sheet, ...grids[0], gap, bar };
}

/** Only the blank page receives the screenshot bytes. */
export async function frameSheet(context: BrowserContext, capture: FrameSheet, maxDimension: number) {
  // Portrait videos can be taller than the viewport. Keep single frames at the captured PNG's IHDR size.
  const png = capture.frames[0].image;
  const size = capture.frames.length === 1 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : capture;
  const grid = frameGrid(size, capture.frames.length, maxDimension);
  const frames = capture.frames.map(({ image, ptsSec }) => ({ data: image.toString('base64'), label: ptsSec.toFixed(3) }));
  const page = await context.newPage();
  try {
    const jpeg = await page.evaluate(async ({ grid, frames }) => {
      const { width, height, cell, columns, rows, gap, bar } = grid;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#111824';
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#e4efff';
      ctx.font = `bold ${Math.round(bar * 0.6)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const pitch = cell.height + bar + gap;
      const top = Math.round((height - rows * pitch + gap) / 2);
      for (const [i, frame] of frames.entries()) {
        const row = Math.floor(i / columns), n = Math.min(columns, frames.length - row * columns);
        const left = Math.round((width - n * (cell.width + gap) + gap) / 2);
        const x = left + i % columns * (cell.width + gap), y = top + row * pitch;
        const bytes = Uint8Array.from(atob(frame.data), c => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes]));
        ctx.drawImage(bitmap, x, y, cell.width, cell.height);
        bitmap.close();
        if (bar) ctx.fillText(frame.label, x + cell.width / 2, y + cell.height + bar / 2, cell.width);
      }
      return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
    }, { grid, frames });
    return { bytes: Buffer.from(jpeg, 'base64'), grid };
  } finally {
    await page.close();
  }
}
