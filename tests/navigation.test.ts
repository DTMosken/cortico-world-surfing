import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from 'vitest';
import { PublicClient } from '../src/network.ts';
import { Renderer } from '../src/page-reader.ts';
import { fixtureOperation, fixtureRenderer } from './browser-fixture.ts';

test.each(['同站', '跨站', '第三跳'])('按钮异步跳转：%s', async scenario => {
  const url = 'https://example.org/start';
  const op = fixtureOperation('<script>location.replace("/article")</script>');
  const get = op.get.bind(op);
  op.get = async input => {
    const response = await get(input);
    if (input.endsWith('/article')) {
      const to = scenario === '跨站' ? 'https://elsewhere.example/next' : '/next';
      response.body = Buffer.from(`<button onclick="setTimeout(()=>location.href='${to}',5)">跳转</button>`);
    }
    if (input.endsWith('/next')) response.body = Buffer.from(scenario === '第三跳'
      ? '<script>location.href="/third"</script>'
      : '<title>下一页</title><button>展开</button>');
    return response;
  };
  const renderer = fixtureRenderer(op);
  try {
    const result = renderer.render(url, op, 100000, await get(url), {
      mode: 'visual', page: 1, maxImageDimension: 800, afterClick: true,
      steps: [{page:1, button:{tag:'button', id:'', label:'跳转'}}],
    }, async () => true);
    if (scenario === '同站') {
      expect(await result).toMatchObject({url:'https://example.org/next', image:{title:'下一页', buttons:[{label:'展开'}]}});
    } else {
      await expect(result).rejects.toMatchObject({kind:'access_denied',
        message:expect.stringContaining(scenario === '跨站' ? '跨站' : '超过 2 次')});
      expect(op.requests).not.toContain('/third');
    }
  } finally { op.close(); await renderer.stop(); }
});

test.each(['跨站', '同站后 302 跨站', '第三次跳转', '同站重定向'])('%s 的实际文档请求', async scenario => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const host = req.headers.host!.split(':')[0];
    requests.push(host + req.url);
    const jump = (url: string) => res.writeHead(200, {'content-type':'text/html'}).end(`<script>location.href="${url}"</script>`);
    const redirect = (location: string) => res.writeHead(302, {location}).end();
    switch (req.url) {
      case '/start': return jump(scenario === '跨站' ? away : '/first');
      case '/first': return scenario === '第三次跳转' ? jump('/second') : redirect('/next');
      case '/next': return redirect(scenario === '同站后 302 跨站' ? away : '/second');
      case '/second': return jump('/last');
      default: res.writeHead(200, {'content-type':'text/html'}).end('<title>done</title>');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const origin = `http://clips.example:${port}`, away = `http://elsewhere.example:${port}/outside`;
  const op = new PublicClient(async () => [{address:'127.0.0.1', family:4}]).operation({
    requestTimeoutMs:10000, maxDownloadBytes:100000, proxyCompatibility:true, customProxyRanges:'127.0.0.0/8',
  });
  const renderer = new Renderer();
  try {
    const url = origin + '/start';
    const result = renderer.render(url, op, 100000, {url, status:200, headers:{}, body:Buffer.alloc(0)});
    if (scenario === '同站重定向') {
      expect((await result).url).toBe(origin + '/last');
      expect(requests).toEqual(['/start','/first','/next','/second','/last'].map(path => 'clips.example' + path));
    } else {
      const paths = scenario === '跨站' ? ['/start'] : ['/start','/first',scenario === '第三次跳转' ? '/second' : '/next'];
      await expect.soft(result).rejects.toMatchObject({kind:'access_denied',
        message:expect.stringContaining(scenario === '第三次跳转' ? '超过 2 次' : '跨站')});
      expect(requests).toEqual(paths.map(path => 'clips.example' + path));
    }
  } finally {
    op.close();
    await renderer.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
