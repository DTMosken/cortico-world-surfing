import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import type { AddressInfo } from 'node:net';
import { PublicClient, validatePublicUrl, isPublicAddress, requestHeaders } from '../src/network.ts';

test('匿名请求过滤 Cookie 和认证头，保留允许的阅读头', () => {
  const headers = requestHeaders({headers:{Cookie:'private=fixture', Authorization:'Bearer fixture',
    Referer:'https://www.bilibili.com/', Accept:'application/json'}});
  expect(headers).not.toHaveProperty('cookie');
  expect(headers).not.toHaveProperty('authorization');
  expect(headers).toMatchObject({referer:'https://www.bilibili.com/',accept:'application/json'});
});

test('拒绝 IP、账号 URL 和本地域名的规范化变体', () => {
  for (const url of ['http://localhost/', 'http://x.localhost/', 'http://127.1/', 'http://2130706433/',
    'http://0x7f000001/', 'http://[::1]/', 'http://example.local/', 'https://user:password@example.org/'])
    expect(() => validatePublicUrl(url)).toThrow();
  expect(validatePublicUrl('https://example.org/a').hostname).toBe('example.org');
});

test('任一 DNS 结果为内网时拒绝整个目标', async () => {
  const operation = new PublicClient(async()=>[{address:'1.1.1.1',family:4},{address:'10.0.0.1',family:4}])
    .operation({requestTimeoutMs:1000,maxDownloadBytes:4096});
  try { await expect(operation.get('https://example.org/')).rejects.toMatchObject({kind:'address_denied'}); }
  finally { operation.close(); }
});

test('整个操作的时限覆盖未返回的 DNS 请求', async () => {
  const operation = new PublicClient(()=>new Promise(()=>{})).operation({requestTimeoutMs:30,maxDownloadBytes:4096});
  try { await expect(operation.get('https://example.org/')).rejects.toMatchObject({kind:'timeout'}); }
  finally { operation.close(); }
});

test('公网判断排除保留地址、映射地址与隧道地址', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.0.2.1', '100.64.0.1',
    '0.0.0.0', '198.18.0.1', '198.19.255.254', '240.0.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::'])
    expect(isPublicAddress(address), address).toBe(false);
  expect(isPublicAddress('1.1.1.1')).toBe(true);
  expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
});

test('对正在监听的本地服务也不建立连接', async () => {
  let connections = 0;
  const server = createServer((_req, res) => res.end('private'));
  server.on('connection', () => connections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    const operation = new PublicClient().operation({ requestTimeoutMs: 1000, maxDownloadBytes: 4096 });
    await expect(operation.get(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ kind: 'address_denied' });
    expect(connections).toBe(0);
    operation.close();
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

async function withPostServer(run: (url: string, seen: Array<{ method: string; path: string; type?: string; cookie?: string; body: string }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; type?: string; cookie?: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method!, path: request.url!, type: request.headers['content-type'], cookie: request.headers.cookie, body });
    if (request.url === '/moved') { response.writeHead(302, { location: '/next' }).end(); return; }
    response.end(request.url === '/large' ? 'x'.repeat(8192) : '[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://example.org:${(server.address() as AddressInfo).port}`, seen); } finally { server.close(); }
}
const local = { proxyCompatibility: true, customProxyRanges: '127.0.0.0/8', requestTimeoutMs: 3000, maxDownloadBytes: 4096 };
const loopback = () => new PublicClient(async () => [{ address: '127.0.0.1', family: 4 }]);
const anyHost = () => true;

test('首个 DNS 地址连接失败时连接其余已核验地址', () => withPostServer(async (url, seen) => {
  const operation = new PublicClient(async () => [
    { address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 },
  ]).operation(local);
  try {
    expect((await operation.get(`${url}/article`)).status).toBe(200);
    expect(seen.map(request => request.path)).toEqual(['/article']);
  } finally { operation.close(); }
}));

test('postJson 发送一次 JSON 请求体，不带 Cookie', () => withPostServer(async (url, seen) => {
  const response = await loopback().operation(local).postJson(`${url}/guess`, { text: 'yyds,好' }, anyHost);
  expect(response.status).toBe(200);
  expect(seen).toEqual([{ method: 'POST', path: '/guess', type: 'application/json', cookie: undefined, body: '{"text":"yyds,好"}' }]);
}));

test('postJson 遇到 302 原样返回，不跟随也不重发', () => withPostServer(async (url, seen) => {
  expect((await loopback().operation(local).postJson(`${url}/moved`, {}, anyHost)).status).toBe(302);
  expect(seen.map(request => request.path)).toEqual(['/moved']);
}));

test('postJson 复用站点范围、地址核验和下载上限', () => withPostServer(async (url, seen) => {
  await expect(loopback().operation(local).postJson(`${url}/guess`, {}, () => false)).rejects.toMatchObject({ kind: 'address_denied' });
  await expect(loopback().operation({ requestTimeoutMs: 3000, maxDownloadBytes: 4096 }).postJson(`${url}/guess`, {}, anyHost)).rejects.toMatchObject({ kind: 'address_denied' });
  await expect(loopback().operation(local).postJson('http://127.0.0.1/guess', {}, anyHost)).rejects.toMatchObject({ kind: 'address_denied' });
  expect(seen).toEqual([]);
  await expect(loopback().operation(local).postJson(`${url}/large`, {}, anyHost)).rejects.toMatchObject({ kind: 'source_limit' });
}));

test('切换截图上限后累计下载量改按截图上限检查；未配置截图上限时保持普通上限', () => {
  const client = new PublicClient(async () => []);
  const switched = client.operation({ requestTimeoutMs: 1000, maxDownloadBytes: 100, maxVisualDownloadBytes: 300 });
  switched.accountBytes(100);
  switched.useVisualLimit();
  switched.accountBytes(200);
  expect(() => switched.accountBytes(1)).toThrow(expect.objectContaining({ kind: 'source_limit' }));
  const plain = client.operation({ requestTimeoutMs: 1000, maxDownloadBytes: 100 });
  plain.useVisualLimit();
  expect(() => plain.accountBytes(101)).toThrow(expect.objectContaining({ kind: 'source_limit' }));
  const unswitched = client.operation({ requestTimeoutMs: 1000, maxDownloadBytes: 100, maxVisualDownloadBytes: 300 });
  expect(() => unswitched.accountBytes(101)).toThrow(expect.objectContaining({ kind: 'source_limit' }));
  for (const operation of [switched, plain, unswitched]) operation.close();
});

test('截图上限小于普通上限时，切换当下按截图上限检查已下载量', () => {
  const operation = new PublicClient(async () => []).operation({ requestTimeoutMs: 1000, maxDownloadBytes: 300, maxVisualDownloadBytes: 100 });
  operation.accountBytes(200);
  expect(() => operation.useVisualLimit()).toThrow(expect.objectContaining({ kind: 'source_limit' }));
  operation.close();
});
