import { expect, test } from 'vitest';
import type { GetOptions, ReadOperation } from '../src/network.ts';
import { matchVideo, resolveVideo, textSites, videoPage } from '../src/video.ts';

const tiktokId = '7300000000000000001', douyinId = '7400000000000000002';

/** Follows a single redirect and enforces allowHost on both hops. */
function redirecting(location: string) {
  const requests: string[] = [];
  const operation = {
    async get(url: string, options: GetOptions = {}) {
      requests.push(url);
      for (const host of [new URL(url).hostname, new URL(location).hostname])
        if (!options.allowHost!(host)) throw new Error('host not allowed: ' + host);
      return { url: location, status: 200, headers: {}, body: Buffer.from('page') };
    },
  } as unknown as ReadOperation;
  return { operation, requests };
}

const summary = (input: string) => {
  const target = matchVideo(input);
  return target && { site: target.source.site, id: target.id, url: target.url, page: target.page };
};

test.each([
  ['https://www.bilibili.com/video/BV1aa411a7aa/', 'B站', 'BV1aa411a7aa', 'https://www.bilibili.com/video/BV1aa411a7aa/', undefined],
  ['https://m.bilibili.com/video/av123?p=2', 'B站', 'av123', 'https://www.bilibili.com/video/av123/?p=2', 2],
  ['https://bilibili.com/video/BV1aa411a7aa', 'B站', 'BV1aa411a7aa', 'https://www.bilibili.com/video/BV1aa411a7aa/', undefined],
  ['BV1aa411a7aa', 'B站', 'BV1aa411a7aa', 'https://www.bilibili.com/video/BV1aa411a7aa/', undefined],
  ['av123', 'B站', 'av123', 'https://www.bilibili.com/video/av123/', undefined],
  ['http://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5', 'YouTube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined],
  ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5', 'YouTube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined],
  ['https://youtu.be/dQw4w9WgXcQ?si=x', 'YouTube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined],
  ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'YouTube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined],
  [`https://www.tiktok.com/@user/video/${tiktokId}/?lang=en`, 'TikTok', tiktokId, `https://www.tiktok.com/@user/video/${tiktokId}`, undefined],
  [`https://www.douyin.com/video/${douyinId}`, '抖音', douyinId, `https://www.douyin.com/video/${douyinId}`, undefined],
  [`https://www.douyin.com/jingxuan?modal_id=${douyinId}`, '抖音', douyinId, `https://www.douyin.com/video/${douyinId}`, undefined],
  [`https://m.douyin.com/share/video/${douyinId}/?region=CN`, '抖音', douyinId, `https://www.douyin.com/video/${douyinId}`, undefined],
  [`https://www.iesdouyin.com/share/video/${douyinId}/`, '抖音', douyinId, `https://www.douyin.com/video/${douyinId}`, undefined],
])('识别视频 %s', (input, site, id, url, page) => {
  expect(summary(input)).toEqual({ site, id, url, page });
});

test.each([
  'https://example.com/articles/1', 'https://www.bilibili.com/read/cv1', '123456', '7300000000000000001',
  'https://www.youtube.com/watch?v=short', 'https://www.douyin.com/user/self', 'BV1aa411a7a',
  'ftp://www.bilibili.com/video/BV1aa411a7aa/', 'https://user:pw@www.bilibili.com/video/BV1aa411a7aa/',
  'https://www.bilibili.com:8443/video/BV1aa411a7aa/', `https://www.douyin.com:444/video/${douyinId}`,
  'https://user@www.youtube.com/watch?v=dQw4w9WgXcQ', 'mailto:BV1aa411a7aa@example.com',
])('不识别 %s', input => {
  expect(matchVideo(input)).toBeUndefined();
});

test('B站无效分P按参数错误拒绝', () => {
  expect(() => matchVideo('https://www.bilibili.com/video/BV1aa411a7aa/?p=x')).toThrow(expect.objectContaining({ kind: 'invalid_input' }));
});

test('抖音弹窗和分享链接按规范视频链接读评论，文字评论站点由登记表算出', () => {
  for (const link of [`https://www.douyin.com/jingxuan?modal_id=${douyinId}`, `https://www.iesdouyin.com/share/video/${douyinId}/`])
    expect(matchVideo(link)).toMatchObject({ url: `https://www.douyin.com/video/${douyinId}`, source: { site: '抖音' } });
  expect(textSites('comments')).toEqual(expect.arrayContaining(['TikTok', '抖音']));
  expect(textSites('comments', 'sort')).not.toContain('TikTok');
});

test.each([
  ['https://b23.tv/short', 'https://www.bilibili.com/video/BV1aa411a7aa/?p=2', 'B站', 'BV1aa411a7aa'],
  ['https://v.douyin.com/abc/', `https://www.iesdouyin.com/share/video/${douyinId}/?region=CN`, '抖音', douyinId],
  ['https://vm.tiktok.com/abc/', `https://www.tiktok.com/@user/video/${tiktokId}?_r=1`, 'TikTok', tiktokId],
  ['https://vt.tiktok.com/abc/', `https://www.tiktok.com/@user/video/${tiktokId}`, 'TikTok', tiktokId],
])('短链 %s 跟随重定向后识别', async (input, location, site, id) => {
  const { operation, requests } = redirecting(location);
  const resolved = await resolveVideo(input, operation);
  expect(resolved.target).toMatchObject({ source: { site }, id });
  expect(resolved.response?.body.toString()).toBe('page');
  expect(requests).toEqual([input]);
});

test('短链指向非视频页时没有目标', async () => {
  const { operation } = redirecting('https://www.douyin.com/user/self');
  const resolved = await resolveVideo('https://v.douyin.com/abc/', operation);
  expect(resolved.target).toBeUndefined();
  expect(resolved.response?.url).toBe('https://www.douyin.com/user/self');
});

/** Follows a single redirect to any host; a request limited to some hosts fails. */
function following(location: string) {
  const requests: string[] = [];
  const operation = {
    async get(url: string, options: GetOptions = {}) {
      requests.push(url);
      if (options.allowHost) throw new Error('ordinary link limited to some hosts');
      return { url: location, status: 200, headers: {}, body: Buffer.from('page') };
    },
  } as unknown as ReadOperation;
  return { operation, requests };
}

test('直链、视频 ID 和非链接文字不发请求', async () => {
  const { operation, requests } = following('https://example.com/');
  expect((await resolveVideo('BV1aa411a7aa', operation)).target?.id).toBe('BV1aa411a7aa');
  expect((await resolveVideo(`https://www.douyin.com/video/${douyinId}`, operation)).target?.id).toBe(douyinId);
  expect(await resolveVideo('av123x', operation)).toEqual({});
  expect(requests).toEqual([]);
});

test.each([
  ['https://share.example/t', `https://www.tiktok.com/@user/video/${tiktokId}`, 'TikTok'],
  ['https://b23.tv:8080/short', 'https://www.bilibili.com/video/BV1aa411a7aa/', 'B站'],
  ['https://vt.tiktok.com:444/abc/', `https://www.tiktok.com/@user/video/${tiktokId}`, 'TikTok'],
  ['https://example.com/articles/1', 'https://example.com/landing', undefined],
])('普通链接 %s 请求一次，按落地链接识别来源', async (input, location, site) => {
  const { operation, requests } = following(location);
  const resolved = await resolveVideo(input, operation);
  expect(resolved.target?.source.site).toBe(site);
  expect(resolved.response?.url).toBe(location);
  expect(requests).toEqual([input]);
});

test.each([
  'ftp://b23.tv/short', 'https://user:pw@b23.tv/short', 'ftp://v.douyin.com/abc/', 'https://user@vm.tiktok.com/abc/',
])('非公开 HTTP(S) 链接 %s 不发请求即被拒绝', async input => {
  const { operation, requests } = following('https://www.bilibili.com/video/BV1aa411a7aa/');
  await expect(resolveVideo(input, operation)).rejects.toMatchObject({ kind: expect.stringMatching(/address_denied|invalid_input/) });
  expect(requests).toEqual([]);
});

test('http 短链按 https 请求', async () => {
  const { operation, requests } = redirecting('https://www.bilibili.com/video/BV1aa411a7aa/');
  expect((await resolveVideo('http://b23.tv/short', operation)).target?.id).toBe('BV1aa411a7aa');
  expect(requests).toEqual(['https://b23.tv/short']);
});

test('B站语言版本的视频页按同一视频识别', () => {
  expect(matchVideo('https://www.bilibili.com/zh-Hans/video/BV1aa411a7aa/?p=3')).toMatchObject(
    { source: { site: 'B站' }, id: 'BV1aa411a7aa', page: 3, url: 'https://www.bilibili.com/video/BV1aa411a7aa/?p=3' });
});

test.each([
  ['https://vm.tiktok.com/abc/', `https://www.tiktok.com:444/@user/video/${tiktokId}`],
  ['https://b23.tv/short', 'https://www.bilibili.com:8443/video/BV1aa411a7aa/'],
  ['https://v.douyin.com/abc/', `http://www.iesdouyin.com:443/share/video/${douyinId}/`],
])('短链 %s 落地到非默认端口 %s 时与直接给链接一样不识别', async (input, location) => {
  const { operation } = redirecting(location);
  expect(matchVideo(location)).toBeUndefined();
  expect((await resolveVideo(input, operation)).target).toBeUndefined();
});

test('站点页面钩子与链接识别遵守同一个默认端口条件', () => {
  const operation = {} as ReadOperation;
  const path = '/video/1234567890123456789';
  expect(videoPage(new URL('https://www.douyin.com' + path), operation)?.collect).toBeTypeOf('function');
  expect(videoPage(new URL('https://www.douyin.com:8443' + path), operation)).toBeUndefined();
  expect(videoPage(new URL('http://www.douyin.com:443' + path), operation)).toBeUndefined();
});
