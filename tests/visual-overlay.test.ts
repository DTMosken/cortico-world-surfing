import { afterAll, beforeAll, expect, test } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import type { WorldContext } from 'cortico/world.ts';
import { SURFING_DEFAULTS, type SurfingConfigSection } from '../src/config.ts';
import { PublicClient } from '../src/network.ts';
import { PageReader } from '../src/page-reader.ts';
import { captureScreen } from '../src/visual-page.ts';
import { SurfingWorld } from '../src/world.ts';
import { fixtureRenderer } from './browser-fixture.ts';
import { visualOperation } from './visual-fixture.ts';
import { receipt } from './platform-fixture.ts';

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch({ chromiumSandbox: true });
  page = await browser.newPage({ viewport: { width: 800, height: 600 } });
});
afterAll(async () => { await browser.close(); });

const base = `<meta charset="utf-8"><style>
  body{margin:0} section,aside{position:fixed;inset:0;background:rgba(0,0,0,.5)}
  aside{background:transparent}</style><button>正文</button>`;
const password = '登录<input type="password">';
const login = '<section>扫码登录 验证码登录 同意用户协议和隐私政策</section>';
const note = '<section role="dialog"><img width="300" height="400">笔记 登录后评论<button>分享</button></section>';
const pair = '<section></section><aside>登录 使用手机号或扫码登录 我已阅读并同意《用户协议》和《隐私政策》</aside>';
const capture = () => captureScreen(page, 1, [], false, true);

test('双帧绘制等待不受页面默认超时限制', async () => {
  const isolated = await browser.newPage();
  try {
    await isolated.setContent('<title>Ready</title>');
    isolated.setDefaultTimeout(1);
    expect((await captureScreen(isolated, 1, [], false)).title).toBe('Ready');
  } finally { await isolated.close(); }
});

test.each([
  ['A11', '<a href="#main" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">跳至正文</a>'],
  ['A12', '<div style="height:0;overflow:hidden"><span>已折叠的系统公告</span></div>'],
])('%s 隐藏的辅助文字不能让独立登录页被当作遮挡层', async (_, extra) => {
  await page.setContent(extra + '<main style="position:fixed;inset:0;background:#0007">' + password + '</main>');
  const image = await capture();
  expect(image.removed).toEqual([]);
  expect(image.overlays).toEqual([]);
  expect(await page.locator('main').count()).toBe(1);
});

test('repro1 带隐藏跳转链接的独立登录页不报移除或待定', async () => {
  const { read, world } = fixture(`<meta charset=utf-8>
    <a href="#main" style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">Skip to main content</a>
    <main style="position:fixed;inset:0;background:#0007"><form>欢迎登录${password}<button>登录</button>用户协议</form></main>`);
  try {
    const first = await read({url, mode:'visual'});
    expect(first.blobs).toHaveLength(1);
    expect(first.text).not.toMatch(/已移除遮挡层|\[O1\]/);
  } finally { await world.stop(); }
});

const modal = '<section style="pointer-events:auto;z-index:10">' + password + '</section>';
test.each([
  ['B2', '<main>首屏正文</main><div style="height:250vh"></div>', 'main'],
  ['B3', '<div style="height:100%;background:linear-gradient(#222,#555)"></div>', 'div'],
  ['B4', '<my-feed></my-feed>', 'my-feed'],
  ['B5', '<div style="height:120vh"></div><main>第二屏正文</main>', 'main'],
  ['B6', '<textarea placeholder="编辑正文"></textarea>', 'textarea'],
  ['B11', '<div hidden>目录抽屉内容</div>', 'div'],
])('%s 只移除登录框，外壳中的其他内容保留', async (id, content, selector) => {
  const style = id === 'B11' ? 'pointer-events:none' : 'overflow:auto';
  await page.setContent(base + `<aside style="${style}">${content}${modal}</aside>`);
  if (id === 'B2') await page.locator('aside').evaluate(el => { el.scrollTop = 900; });
  if (id === 'B4') await page.locator('my-feed').evaluate(el => { el.attachShadow({mode:'open'}).innerHTML = '<main>正文</main>'; });
  const screen = await capture();
  expect(screen.removed).toHaveLength(1);
  expect(await page.locator('section').count()).toBe(0);
  expect(await page.locator('aside > ' + selector).count()).toBe(1);
});

test('repro2 允许点击穿透的外壳保留隐藏抽屉，点击下方按钮能打开目录', async () => {
  const { read, world } = fixture(base.replace('<button>正文', `<button onclick="document.querySelector('nav').hidden=false;document.title='DRAWER_OPENED'">打开目录`) +
    '<aside style="pointer-events:none"><nav hidden style="pointer-events:auto">目录抽屉内容<button>关闭目录</button></nav>' + modal + '</aside>');
  try {
    const first = await read({url, mode:'visual'});
    expect(first.text).toContain('[B1] 打开目录');
    const opened = await read({pageRef:first.pageRef, buttonId:'B1'});
    expect(opened.text).toContain('DRAWER_OPENED');
    expect(opened.text).toContain('关闭目录');
  } finally { await world.stop(); }
});

const app = base + '<style>body{overflow:hidden}aside{overflow:auto}</style><aside>';
test('repro3 登录框下方首屏空白，第二屏仍能读到正文', async () => {
  const { read, world } = fixture(app + '<div style="height:105vh"></div><article><button>第二屏正文</button></article>' + modal + '</aside>');
  try {
    const first = await read({url, mode:'visual'});
    expect(first.text).toContain('已移除遮挡层');
    const second = await read({pageRef:first.pageRef, page:2});
    expect(second.text).toContain('[B1] 第二屏正文');
  } finally { await world.stop(); }
});

test('repro4 内部滚动到第二屏才出现登录框，保留第一屏正文和滚动容器', async () => {
  await page.setContent(app + `<article>第一屏完整正文</article><div style="height:180vh"></div></aside>
    <script>document.querySelector('aside').addEventListener('scroll', function () {
      this.insertAdjacentHTML('beforeend', '${modal}');
    }, {once:true})</script>`);
  const second = await captureScreen(page, 2, [], false, true);
  expect(second.removed).toHaveLength(1);
  expect(await page.locator('aside article').allInnerTexts()).toEqual(['第一屏完整正文']);
});

const card = '<div tabindex="0"></div><section></section><div style="position:relative;background:white">' +
  password + '</div><div tabindex="0"></div>';
test('外壳只有焦点哨兵、幕和登录卡片时整体移除，露出正文按钮', async () => {
  await page.setContent(base + '<aside>' + card + '</aside>');
  const screen = await capture();
  expect(screen.removed).toHaveLength(1);
  expect(await page.locator('aside').count()).toBe(0);
  expect(screen.buttons.map(b => b.label)).toEqual(['正文']);
});

test('保留隐藏抽屉时，默认外壳仍挡住正文按钮，不能按 B1 点击', async () => {
  const html = base + '<aside><nav hidden>目录抽屉内容</nav>' + card + '</aside>';
  await page.setContent(html);
  const screen = await capture();
  expect(screen.removed).toHaveLength(1);
  expect(await page.locator('aside nav').allTextContents()).toEqual(['目录抽屉内容']);
  expect(await page.locator('section,input').count()).toBe(0);
  expect(screen.buttons).toEqual([]);
  const { read, world } = fixture(html);
  try {
    const first = await read({url, mode:'visual'});
    expect(first.text).not.toContain('[B1]');
    const click = await read({pageRef:first.pageRef, buttonId:'B1'});
    expect(click.failed).toBe(true);
    expect(click.text).toContain('截图中没有该按钮编号');
  } finally { await world.stop(); }
});

test('C2 每次换 id 重插同样的登录框，三轮后只列待定', async () => {
  await page.setContent(base + modal + `<script>
    new MutationObserver(records => {
      const removed = records[0].removedNodes[0];
      if (removed) {
        const next = removed.cloneNode(true);
        next.id = 'modal-' + (Number(removed.id.split('-')[1] || 0) + 1);
        document.body.append(next);
      }
    }).observe(document.body, {childList:true});
  </script>`);
  const screen = await capture();
  expect(screen.overlays.map(o => o.id)).toEqual(['modal-3']);
  expect(screen.removed).toEqual([]);
});

test.each([
  ['1.2', 'position:fixed;background:white', password],
  ['1.3', 'position:fixed;background:#0007', '<form>欢迎登录' + password + '同意用户协议</form>'],
  ['1.4', 'position:absolute;background:rgba(255,255,255,.9)', 'Sign in<input type="password">'],
  ['1.38', 'position:fixed;background:white', '<header>登录</header><main>工作台</main>'],
  ['1.39', 'position:fixed;background:rgba(248,250,252,.98)', '<button>登录</button>登录后同步设置<footer>用户协议 隐私政策</footer>'],
])('%s 全屏页面下没有独立内容，原页保留且不编号', async (_, style, content) => {
  await page.setContent(`<body style="background:linear-gradient(black,blue)"><main style="inset:0;${style}">${content}</main>`);
  const image = await capture();
  expect(image.removed).toEqual([]);
  expect(image.overlays).toEqual([]);
  expect(await page.locator('main').count()).toBeGreaterThan(0);
});

test('1.35 白底面板的整体 opacity 不构成半透明幕', async () => {
  await page.setContent(base + '<section style="opacity:.99;background:white">' + password + '</section>');
  expect((await capture()).removed).toEqual([]);
});

test.each([
  ['2.4', '<aside style="z-index:2">' + password + '</aside><section style="z-index:1"></section>'],
  ['2.5', '<section style="z-index:1"></section><aside style="z-index:2">' + password + '</aside>'],
  ['2.6', '<aside><section></section><div style="position:relative;width:300px;background:white">' + password + '</div></aside>'],
  ['2.8', '<section><div style="position:absolute;inset:10%;background:#fffe">' + password + '</div></section>'],
  ['透明外壳', '<aside><section>' + password + '</section></aside>'],
  ['透明外壳包住两个全屏兄弟', '<aside><section></section><aside>' + password + '</aside></aside>'],
])('%s 将幕与登录面板作为一组移除', async (_, html) => {
  await page.setContent(base + html);
  const image = await capture();
  expect(image.removed).toHaveLength(1);
  expect(image.overlays).toEqual([]);
  expect(await page.locator('section,aside').count()).toBe(0);
  expect(image.buttons.map(b => b.label)).toEqual(['正文']);
});

test('固定的应用根容器还含独立正文时，只移除里面的模态框', async () => {
  await page.setContent(base + '<aside><main>保留正文</main><section>' + password + '</section></aside>');
  const image = await capture();
  expect(image.removed).toHaveLength(1);
  expect(image.overlays).toEqual([]);
  expect(await page.locator('aside').innerText()).toBe('保留正文');
});

test('固定根容器同时包含正文、幕和小面板时，不能把正文一并移除', async () => {
  await page.setContent(base + '<aside><main>保留正文</main><section></section><div style="position:relative">' +
    password + '</div></aside>');
  await capture();
  expect(await page.locator('main').allInnerTexts()).toEqual(['保留正文']);
});

test.each([
  ['1.18', 'Your privacy choices: Accept cookies or Sign in with a subscription<input type="checkbox">'],
  ['1.19', 'Cookie Consent & Privacy Sign in now <button>Sign in</button>'],
  ['1.20', 'Scroll to review cookie settings <button>Got it</button>'],
  ['consent', 'Consent required. Scroll down <button>Got it</button>'],
  ['1.34', '普通弹窗<span style="position:absolute;overflow:hidden;width:1px;height:1px;clip:rect(0,0,0,0)">' + password + '</span>'],
  ['极小的密码框', '登录<span style="position:absolute;overflow:hidden;height:2px"><input type=password></span>'],
])('%s 同意墙或隐藏证据不能触发移除', async (_, html) => {
  await page.setContent(base + '<section>' + html + '</section>');
  const screen = await capture();
  expect(screen.removed).toEqual([]);
  expect(screen.overlays).toHaveLength(1);
  expect(screen.overlays[0].evidence).not.toContain('密码框');
});

test.each([
  ['1.12', '<canvas width="400" height="300"></canvas>'],
  ['SVG', '<svg width="400" height="300"></svg>'],
  ['1.29', '<iframe width="400" height="300" srcdoc="正文"></iframe>'],
  ['1.27', '<script>document.querySelector("section").attachShadow({mode:"open"}).innerHTML="<img width=400 height=300><slot></slot>"</script>'],
])('%s 大媒体或不可见的内部内容不自动移除', async (_, media) => {
  await page.setContent(base + '<section><span>' + password + '</span>' + media + '</section>');
  expect((await capture()).removed).toEqual([]);
  expect(await page.locator('section').count()).toBe(1);
});

test.each([
  ['1.23', '會員登入<input type=password>'],
  ['2.2', '扫码登录 验证码登录 用户协议<div style="opacity:0;height:1px;overflow:hidden">' + '+86 中国 '.repeat(80) + '</div>'],
])('%s 识别繁体登入或带隐藏区号的登录层', async (_, html) => {
  await page.setContent(base + '<section>' + html + '</section>');
  expect((await capture()).removed).toHaveLength(1);
});

test.each(['width:400px;height:300px','width:100vw;height:100vh;max-width:none;max-height:none;background:transparent'])(
  '1.36/1.37 原生模态框的幕覆盖全屏 %s', async style => {
    await page.setContent(base + `<style>dialog::backdrop{background:#0008}</style><dialog style="${style}">${password}</dialog>`);
    await page.evaluate(() => document.querySelector('dialog')!.showModal());
    const screen = await capture();
    expect(screen.removed).toHaveLength(1);
    expect(screen.buttons.map(b => b.label)).toEqual(['正文']);
  });

test('3.2 重插三轮后停止，待定且不能声称已移除', async () => {
  await page.setContent(base + login + `<script>
    const copy = document.querySelector('section').cloneNode(true);
    new MutationObserver(() => {
      if (!document.querySelector('section')) {
        document.title = String(+document.title + 1);
        document.body.append(copy.cloneNode(true));
      }
    }).observe(document.body, {childList:true});
  </script>`);
  const screen = await capture();
  expect(screen.removed).toEqual([]);
  expect(screen.overlays).toHaveLength(1);
  expect(screen.title).toBe('3');
});

test('3.4 空幕持续更新倒计时也能返回待定', async () => {
  const isolated = await browser.newPage();
  try {
    await isolated.setContent(base + '<section></section><script>setTimeout(()=>setInterval(()=>document.querySelector("section").innerText=String(Date.now()),150),50)</script>');
    const image = await Promise.race([
      captureScreen(isolated, 1, [], false, true),
      isolated.waitForTimeout(3500).then(() => null),
    ]);
    expect(image?.overlays).toHaveLength(1);
  } finally { await isolated.close(); }
});

test.each([true, false])('4.1 第二屏待定层上方的登录框在首图出现=%s，回放先清理再复认', async first => {
  const body = (auto: boolean) => base + `<div style="height:120vh"></div><button>第二屏按钮</button><div style="height:150vh"></div>
    <section hidden>第二屏待定提示<button>关</button></section>
    <script>addEventListener('scroll', () => {
      if (scrollY > 100) {
        document.querySelector('section').hidden = false;
        if (${auto}) document.body.insertAdjacentHTML('beforeend','${login}');
      }
    })</script>`;
  const { read, world, doc } = fixture(body(first));
  try {
    const p2 = await read({url, page:2});
    expect(p2.content).toContain('[O1]');
    doc.body = body(true);
    const removed = await read({pageRef:p2.pageRef,overlayId:'O1'});
    expect(removed.text).toContain('指定移除遮挡层');
    expect(removed.content).toContain('[B1] 第二屏按钮');
    expect(removed.content).not.toContain('[O1]');
  } finally { await world.stop(); }
});

test('4.4 按钮滚动到 500 像素后指定移除仍停在原处', async () => {
  const { read, world } = fixture(`<meta charset=utf-8><style>body{margin:0;height:300vh}</style>
    <button onclick="window.scrollTo(0,500);document.querySelector('section').hidden=false">打开</button>
    <section style="position:fixed;inset:0;background:#0008" hidden>提示<button>关</button></section>`);
  try {
    const first = await read({url, mode:'visual'});
    const opened = await read({pageRef:first.pageRef,buttonId:'B1'});
    expect(opened.text).toContain('纵向位置 500 像素');
    const removed = await read({pageRef:opened.pageRef,overlayId:'O1'});
    expect(removed.text).toContain('指定移除遮挡层');
    expect(removed.text).toContain('纵向位置 500 像素');
  } finally { await world.stop(); }
});

test.each([
  ['未锁滚动的密码登录', '<section>' + password + '</section>', '登录框'],
  ['无密码框的多种登录方式', login, '扫码登录'],
  ['协议与勾选框', '<section>Log in <input type="checkbox">Privacy</section>', 'Log in'],
  ['方向键教程', '<section style="background:color(srgb 0 0 0 / .8)">Scroll, use arrow keys<button>Got it</button></section>', '操作提示'],
  ['滑动教程', '<section>向下滑动<div role="button">知道了</div></section>', '操作提示'],
])('自动移除%s，回执保留文字', async (_, html, expected) => {
  await page.setContent(base + html);
  const image = await capture();
  expect(image.removed).toHaveLength(1);
  expect(image.removed[0]).toContain(expected);
  expect(image.overlays).toEqual([]);
  expect(image.buttons.map(b => b.label)).toEqual(['正文']);
  expect(await page.locator('section').count()).toBe(0);
});

test('只移除透明登录面板和相邻同级幕，保留下层笔记和原滚动锁', async () => {
  await page.setContent(base + '<style>body{overflow:hidden}</style>' + note + pair);
  const image = await capture();
  expect(image.removed[0]).toContain('含相邻幕');
  expect(image.overlays).toEqual([]);
  expect(image.buttons.map(b => b.label)).toEqual(['分享']);
  expect(await page.locator('section,aside').allInnerTexts()).toEqual([expect.stringContaining('笔记')]);
  expect(await page.evaluate(() => getComputedStyle(document.body).overflowY)).toBe('hidden');
});

test('相邻幕有内容或与面板位置不符时，不连带移除', async () => {
  for (const previous of ['<section>笔记</section>', '<section style="inset:1px"></section>']) {
    await page.setContent(base + previous + '<aside>' + password + '</aside>');
    const screen = await capture();
    expect(screen.removed).toEqual([]);
    expect(screen.overlays[0].paired).toBe(false);
    await captureScreen(page, 1, [{page:1,overlay:screen.overlays[0]}], false, true);
    expect(await page.locator('section').count()).toBe(1);
  }
});

test('相同标签、id 和文字的两层按序号复认，第二层消失时拒绝替换', async () => {
  const left = '<section style="right:40%">相同提示</section>';
  const right = '<section style="left:40%">相同提示</section>';
  await page.setContent(base + left + right);
  const screen = await capture();
  expect(screen.overlays.map(o => o.occurrence)).toEqual([1,2]);
  const steps = [{page:1,overlay:screen.overlays[1]}];
  await captureScreen(page, 1, steps, false, true);
  expect(await page.locator('section').getAttribute('style')).toBe('right:40%');
  await expect(captureScreen(page, 1, steps, false, true)).rejects.toThrow('网页遮挡层已变化');
  expect(await page.locator('section').count()).toBe(1);
});

test('覆盖 80% 的登录框才自动移除，低于 60% 不编号', async () => {
  for (const [width,removed,pending] of [[80,1,0],[79,0,1],[60,0,1],[59,0,0]]) {
    await page.setContent(base + `<section style="width:${width}%">${password}</section>`);
    const screen = await capture();
    expect(screen.removed).toHaveLength(removed);
    expect(screen.overlays).toHaveLength(pending);
  }
});

test.each([
  '今天去了海边，登录后评论', '内容不存在', '请确认已满 18 岁<button>确认</button>',
  '请输入验证码<input>', 'Cookies and Privacy<button>Got it</button>',
  '向下滑动查看图片', 'Scroll down <button hidden>Got it</button>', '登录 用户协议',
  '登录<input type="password" style="opacity:0">', '扫码查看海报<canvas width="100" height="100"></canvas>',
  '登录 用户协议 <span style="opacity:0">扫码登录</span>',
  '普通提示' + '字'.repeat(237) + password,
])('证据不足的层留在图中并列为待定：%s', async content => {
  await page.setContent(base + '<section>' + content + '</section>');
  const image = await capture();
  expect(image.removed).toEqual([]);
  expect(image.overlays).toHaveLength(1);
  expect(await page.locator('section').count()).toBe(1);
});

test.each([
  ['笔记', note],
  ['图片放大', '<section><img width="300" height="200">' + password + '</section>'],
  ['视频', '<section><video></video>' + password + '</section>'],
  ['正文对话框', '<section role="dialog"><p>' + '字'.repeat(120) + '</p>' + password + '</section>'],
  ['长文', '<section>' + '字'.repeat(300) + '</section>'],
  ['吸顶导航', '<nav style="position:sticky;top:0">登录</nav>'],
  ['cookie 条', '<section style="top:90%">Cookies<button>同意</button></section>'],
  ['页内登录表单', '<form>' + password + '</form>'],
  ['普通文章', '<article>扫码登录，登录前请阅读<a href="/terms">用户协议</a></article>'],
  ['二维码海报', '<section><img width="300" height="300">扫码登录 登录 用户协议</section>'],
  ['不拦截点击', '<section style="pointer-events:none">' + password + '</section>'],
])('保留%s，原图和按钮不变', async (_, html) => {
  await page.setContent(base + html);
  const before = await page.screenshot();
  const buttons = await page.evaluate(() => Array.from(document.querySelectorAll('button')).filter(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }).map(el => el.innerText));
  const image = await capture();
  expect(image.overlays).toEqual([]);
  expect(image.removed).toEqual([]);
  expect(image.buttons.map(b => b.label)).toEqual(buttons);
  expect(image.bytes.equals(before)).toBe(true);
});

test.each([true, false])('移除不触发点击、提交、导航或写请求（自动=%s）', async auto => {
  const isolated = await browser.newPage();
  const requests: string[] = [];
  const navigations: string[] = [];
  await isolated.route('**/*', route => { requests.push(route.request().method()); return route.abort(); });
  isolated.on('framenavigated', frame => navigations.push(frame.url()));
  try {
    await isolated.setContent(base + `<section><form action="https://example.org/send" method="post">
      ${auto ? password : '内容提示'}<button>关闭</button></form></section>
      <script>document.title = '0';
      for (const event of ['click','submit','keydown']) addEventListener(event, () => {
        document.title = String(+document.title + 1);
        fetch('https://example.org/write',{method:'POST'}); location.hash = 'changed';
      },true)</script>`);
    const first = await captureScreen(isolated, 1, [], false, true);
    const image = auto ? first : await captureScreen(isolated, 1, [{page:1, overlay:first.overlays[0]}], false, true);
    expect(image.removed).toHaveLength(1);
    expect(image.buttons.map(b => b.label)).toEqual(['正文']);
    expect(image.title).toBe('0');
    expect(navigations).toEqual([]);
    expect(requests).toEqual([]);
  } finally { await isolated.close(); }
});

test('空幕在下一帧填充时重新判别，仍为空则保留', async () => {
  await page.setContent(base + '<section></section>');
  await page.evaluate(html => requestAnimationFrame(() => { document.querySelector('section')!.innerHTML = html; }), password);
  expect((await capture()).removed).toHaveLength(1);
  await page.setContent(base + '<section></section>');
  expect((await capture()).overlays[0].evidence).toContain('无可见文字');
});

test.each([true,false])('页面稳定后翻屏才插入登录框，首图有框=%s，回放按钮仍可点击', async first => {
  const load = (insert: boolean) => page.setContent(`<style>body{margin:0;height:300vh}section{position:fixed;inset:0;background:#0008}</style>
    <div style="height:100vh"></div><button onclick="document.title='展开'">展开</button>
    ${insert ? `<script>addEventListener('scroll',()=>document.body.insertAdjacentHTML('beforeend','${login}'),{once:true})</script>` : ''}`);
  await load(first);
  const screen = await captureScreen(page, 2, [], false);
  expect(screen.removed).toHaveLength(first ? 1 : 0);
  expect(screen.buttons[0].label).toBe('展开');
  await page.goto('about:blank');
  await load(!first);
  const replay = await captureScreen(page, 1, [{page:2,button:screen.buttons[0]}], true);
  expect(replay.title).toBe('展开');
  expect(replay.removed).toHaveLength(first ? 0 : 1);
});

test('按钮打开的登录框只列待定，翻屏时仍保留', async () => {
  await page.setContent(base + `<div style="height:300vh"></div><section hidden>${password}</section>
    <script>document.querySelector('button').onclick=()=>document.querySelector('section').hidden=false</script>`);
  const button = (await capture()).buttons[0];
  const image = await captureScreen(page, 2, [{page:1,button}], false, true);
  expect(image.removed).toEqual([]);
  expect(image.overlays[0].label).toBe('登录');
});

const url = 'https://example.org/article';
function fixture(body: string) {
  const doc = { type: 'text/html', body };
  const op = visualOperation({[url]:doc});
  const ctx = {id:'surfing', cfg:structuredClone(SURFING_DEFAULTS)} as WorldContext<SurfingConfigSection>;
  const world = new SurfingWorld(ctx, { operation: () => op } as unknown as PublicClient);
  Reflect.set(world, 'pages', new PageReader(fixtureRenderer(op)));
  async function read(args: Record<string, unknown>, name = 'surfing_read_page') {
    const out = await world.tools().find(tool => tool.name === name)!.handler(args, { role:'test',log:{} as never });
    if (typeof out === 'string') throw Error(out);
    return { ...receipt(out.text), failed: out.failed, blobs: out.blobs };
  }
  return { doc, read, world, op };
}

test('评论截图 → 移除 → 按钮 → 翻屏，每个引用保留原图和回放步骤', async () => {
  const {read,world,doc} = fixture(base.replace('<button>', '<button onclick="document.title=1">') +
    '<div style="height:300vh"></div><section id="notice">内容提示<button>关闭</button></section>' + login);
  try {
    const first = await read({video:url,mode:'comments'}, 'surfing_read_video');
    expect(first.text).toMatch(/已移除遮挡层：.*扫码登录[\s\S]*\[O1\].*内容提示[\s\S]*\[B1\] 关闭/);
    const second = await read({pageRef:first.pageRef,overlayId:'O1'});
    expect(second.text).toContain('指定移除遮挡层：');
    expect(second.text).toContain('[B1] 正文');
    const third = await read({pageRef:second.pageRef,buttonId:'B1'});
    expect(third.text).toContain('网页：1');
    const fourth = await read({pageRef:third.pageRef,page:2});
    expect(fourth.text).toMatch(/网页：1[\s\S]*第 2\//);
    const all = [first,second,third,fourth];
    expect(new Set(all.map(r => r.pageRef)).size).toBe(4);
    for (const {pageRef,blobs,text} of all) {
      const cached = await read({pageRef});
      expect(cached.text).toEqual(text);
      expect(cached.blobs).toEqual(blobs);
    }
    const replay = await read({pageRef:first.pageRef,page:1});
    expect(replay.content).toEqual(first.content.slice(first.content.indexOf('已移除遮挡层')));
    doc.body = doc.body.replace('内容提示','不同内容');
    expect((await read({pageRef:first.pageRef,overlayId:'O1'})).text).toContain('网页遮挡层已变化，请重新查看该屏');
  } finally { await world.stop(); }
});

test('overlayId 只接受当前截图的待定编号，不与其他操作合用', async () => {
  const {read,world,op} = fixture(base + '<section>提示</section>');
  try {
    const {pageRef} = await read({url,mode:'visual'});
    const args = {pageRef,overlayId:'O1'};
    const before = op.requests.length;
    for (const bad of [{url}, {page:1}, {buttonId:'B1'}, {linkId:'L1'}, {cursor:'c'},
      {overlayId:'O2'}, {overlayId:'O0'}, {overlayId:1}, {pageRef:undefined}]) {
      expect((await read({...args,...bad})).failed).toBe(true);
    }
    expect(op.requests).toHaveLength(before);
    const removed = await read({...args,mode:'text'});
    expect(removed.text).toContain('指定移除遮挡层：');
    expect(removed.blobs).toHaveLength(1);
  } finally { await world.stop(); }
});

test('auto 仅在回退截图时移除登录层，正常网页无额外回执', async () => {
  const {read,world,doc} = fixture('<meta charset=utf-8><canvas></canvas><section style="position:fixed;inset:0;background:#0008"><form>' + password + '</form></section>');
  try {
    const image = await read({url});
    expect(image.text).toContain('已移除遮挡层：');
    expect(image.blobs).toHaveLength(1);
    doc.body = base;
    const normal = await read({url,mode:'visual'});
    expect(normal.content.trim()).toBe('[B1] 正文');
  } finally { await world.stop(); }
});
