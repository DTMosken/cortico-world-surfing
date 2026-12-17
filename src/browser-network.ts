import type { Browser } from 'playwright';
import { ReadError, validatePublicUrl, type ReadOperation } from './network.ts';

const mediaChunk = 512 * 1024;

export function boundedRange(headers: Record<string, string>, total: number) {
  const entries = Object.entries(headers).map(([name, value]) => ({ name, value }));
  const range = entries.find(h => h.name.toLowerCase() === 'range');
  const match = range?.value.match(/^bytes=(\d+)-$/i);
  if (!range || !match) return;
  const start = Number(match[1]);
  if (start >= total) return;
  range.value += Math.min(start + mediaChunk - 1, total - 1);
  return entries;
}

/** The browser belongs to one read; response interception includes nested and shared Workers. */
export async function attachBrowserNetwork(browser: Browser, operation: ReadOperation,
  onError: (error: ReadError) => void, checkDocumentRedirect?: (url: string) => void, media = false): Promise<void> {
  const session = await browser.newBrowserCDPSession();
  let closed = false;
  let failed = false;
  const mediaLengths = new Map<string, number>();
  browser.once('disconnected', () => { closed = true; });
  session.on('Fetch.requestPaused', event => {
    void (async () => {
      const requestId = event.requestId;
      const isMedia = event.resourceType === 'Media';
      if (!event.responseStatusCode && !event.responseErrorReason) {
        if (event.request.method !== 'GET' || (isMedia && !media)) {
          await session.send('Fetch.failRequest', {requestId, errorReason: 'BlockedByClient'});
          return;
        }
        // Playwright routes see only the first request of an HTTP redirect chain.
        if (event.resourceType === 'Document' && event.redirectedRequestId) checkDocumentRedirect?.(event.request.url);
        if (isMedia) validatePublicUrl(event.request.url);
        const total = isMedia ? mediaLengths.get(event.request.url) : undefined;
        const headers = total === undefined ? undefined : boundedRange(event.request.headers, total);
        await session.send('Fetch.continueRequest', { requestId, headers });
        return;
      }
      if (event.responseErrorReason || !event.responseStatusCode
        || [204, 205, 301, 302, 303, 304, 307, 308].includes(event.responseStatusCode)) {
        await session.send('Fetch.continueRequest', { requestId });
        return;
      }
      // Chromium starts with bytes=0-. A shorter 206 lets it request the next offset after a seek.
      const response = event.responseHeaders ?? [];
      const contentRange = response.find(h => h.name.toLowerCase() === 'content-range');
      const range = media && isMedia && event.responseStatusCode === 206
        && !response.some(h => h.name.toLowerCase() === 'content-encoding' && h.value.toLowerCase() !== 'identity')
        && contentRange?.value.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
      const limit = range && Number(range[2]) - Number(range[1]) >= mediaChunk ? mediaChunk : Infinity;
      if (range) mediaLengths.set(event.request.url, Number(range[3]));
      const { stream } = await session.send('Fetch.takeResponseBodyAsStream', { requestId });
      const chunks: Buffer[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await session.send('IO.read', { handle: stream, size: Math.min(65536, limit - bytes) });
          const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
          operation.accountBytes(chunk.length);
          chunks.push(chunk);
          bytes += chunk.length;
          if (part.eof || bytes === limit) break;
        }
      } finally { await session.send('IO.close', { handle: stream }).catch(() => {}); }
      if (range && contentRange && bytes === limit)
        contentRange.value = `bytes ${range[1]}-${Number(range[1]) + bytes - 1}/${range[3]}`;
      const headers = response.filter(header =>
        !['content-encoding', 'content-length', 'transfer-encoding'].includes(header.name.toLowerCase()));
      // Blob Workers inherit this policy; fetched Worker scripts receive it on their own response.
      headers.push({ name: 'Content-Security-Policy', value: 'connect-src http: https: data: blob:' });
      await session.send('Fetch.fulfillRequest', {
        requestId, responseCode: event.responseStatusCode,
        responseHeaders: headers, body: Buffer.concat(chunks).toString('base64'),
      });
    })().catch(async error => {
      if (closed || failed || operation.signal.aborted) return;
      if (error instanceof ReadError) {
        failed = true;
        onError(error);
      }
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => {});
    });
  });
  await session.send('Fetch.enable', { patterns: [{urlPattern: '*', requestStage: 'Request'}, {urlPattern: '*', requestStage: 'Response'}] });
}
