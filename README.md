<!-- Owner: package.json, src/definition.ts, src/world.ts, src/ENV_PROMPT.md, src/network.ts, src/bili.ts, src/bili-search-page.ts, src/video-read.ts, src/video-frames.ts, src/frame-capture.ts, src/visual-page.ts, src/visual-overlay.ts, src/sites.ts, src/microlink.ts, src/browser-install.ts, src/browser-proxy.ts, src/browser-network.ts, src/page-reader.ts, src/pdf-reader.ts, src/snapshots.ts, src/webui/client.ts, scripts/install-browser.mjs -->
# 网上冲浪

把网页链接、视频分享卡片或 B站 BV 号发给 Cortico，就可以让它读文章、看视频画面、查字幕和评论。也可以直接给关键词，搜索 B站、贴吧和百科。

## 能做什么

- **读网页**。提取正文，沿编号链接打开相关页面，长文章可以分段续读。也可以查看截图、翻屏、点击按钮或移除遮挡层。
- **看图片和 PDF**。支持 PNG、JPEG、WebP、GIF 图片直链和 PDF 分页阅读。查看图片、截图和视频画面需要当前模型支持图像输入，并在供应商配置中启用。
- **读视频**。查看标题、作者、简介和时长，按时间点看单帧，或把一段视频的多帧画面拼成一张图。B站支持分P、人工字幕和 AI 字幕。
- **看评论**。B站、TikTok 和抖音可读评论原文。B站还可以按热门或最新排序、查看楼中楼。YouTube 和其他视频页通过截图查看评论。
- **查资料**。按关键词搜索 B站视频，或同时查询 B站、贴吧、萌娘百科、百度百科和字母数字缩写。搜索结果中的编号可用于打开原文。通用网页搜索由模型已有的网页搜索工具处理。

视频读取使用匿名请求。各站点支持的功能见[读取视频](#读取视频)，访问限制见[已知限制](#已知限制)。

## 安装与配置

需要 Cortico 0.2.1 或更新版本（World 扩展 API 6），以及 Node.js 22.12 及以上的 22 系列或 24 及以上版本。

1. 在 Cortico 扩展管理页输入 `cortico-world-surfing` 安装 npm 包；使用本地源码时选择本项目目录。
2. 重启 Cortico 进程，启用“网上冲浪”。
3. **安装 Chromium Headless Shell（可选）**。需要网页截图、PDF 阅读、视频取帧或抖音评论时，在“网上冲浪”的「配置」页找到「本机网页渲染」，点击「安装 Headless Shell」。如果已显示「已安装 · 可用」，可以跳过。也可以在扩展目录运行以下命令。

   ```powershell
   corepack pnpm install:browser
   ```

### 不安装 Headless Shell 能用哪些功能？

| 功能 | 未安装时 |
| --- | --- |
| 站点搜索、网页正文、图片直链 | 可以使用。普通网页需要执行脚本才能提取正文时，会将目标网址发送给 [Microlink](#microlink) 尝试远程渲染。 |
| 视频概览 | B站可直接读取。其他站点可从静态页面提取概览，需要浏览器渲染时无法读取。 |
| 字幕和评论 | 可读 B站字幕、B站和 TikTok 的评论原文。无法读取抖音评论，也无法通过截图查看 YouTube 等站点的评论。 |
| 网页截图及操作 | 无法截图、按屏翻页、点击按钮或移除遮挡层。正文仍可按编号打开链接和分段续读。 |
| PDF 和视频画面 | 无法提取 PDF 文字或查看页面图片，也无法从视频页或视频文件直链取帧。 |

### 安装空间与进度

浏览器需另行下载。**建议在运行 Cortico 的机器上预留 500 MiB 可用空间**，供下载和解压使用。以 Windows x64、Playwright 1.63.0 为例，Headless Shell 和辅助组件合计下载约 116 MiB，安装后占用约 274 MiB。实际大小随系统和版本而变，另装的系统库不计在内。

从配置页安装时，关闭页面后下载仍会继续。页面按组件显示进度，下载完成后检查浏览器能否启动。安装成功后下次读取生效，失败时可按提示处理后重试。

Linux 缺少系统库时，在扩展目录运行 `pnpm exec playwright install-deps chromium`，需要管理员权限，适用于 Playwright 支持的 Debian / Ubuntu。沙箱需要非 root 用户及用户命名空间支持；Docker 的 seccomp 配置见 [Playwright 容器说明](https://playwright.dev/docs/docker#crawling-and-scraping)。完成处理后重试安装。

### 本机网页渲染

本机渲染使用独立、启用沙箱的 Chromium，通过原生 HTTPS 和 HTTP/2 加载网页资源，匿名 Cookie 仅保留在本次读取中。本地连接代理在已核验的 DNS 地址中尝试可用地址。网页及 Worker 的响应按解压后的字节数计入下载上限，WebSocket 连接被阻止，Worker 的正常计算和 GET 读取保留。

网页请求空闲后提取正文或截图。等待时间计入「单次读取超时」，默认 60 秒，已有配置保留原值。请求一直不结束时，扩展会提前 4 秒停止等待（超时设为不足 12 秒时，预留总时限的三分之一），按当时的页面提取正文或截图。回执会注明“页面仍在加载，正文可能不完整。”或“页面仍在加载，截图可能不完整。”

## Microlink

普通网页的正文需要渲染且本机浏览器无法启动时，扩展会将目标网址发送给 Microlink，从返回的 HTML 中提取正文、编号链接和章节锚点。静态读取、本机渲染和 Microlink 共用单次读取超时及下载上限。浏览器启动后的网页错误、超时或取消不会触发远程渲染。

无需 API Key 即可使用 Microlink 后备。配置 Key 后使用认证接口及该 Key 的额度；Key 仅发送给 Microlink，不进入模型回执。

在网上冲浪的「配置」页找到「Microlink 远程渲染」。

取得免费 Key 的步骤：

1. 打开 [Microlink 注册页](https://dashboard.microlink.io/signup)，注册账号并登录，无需购买付费套餐。
2. 在控制台左侧选择「Overview」，点击「Usage」标签。
3. 点击「Development」标签右上角的「…」，复制 API Key。
4. 将 Key 粘贴到 Microlink API Key 输入框并保存，下次远程读取即使用新 Key。

免 Key 和免费 Key 的额度不同，当前限制见 [Microlink 额度说明](https://microlink.io/docs/api/basics/rate-limit)。额度耗尽或访问失败时，回执说明原因；已有短静态正文仍返回，并标明未取得完整渲染内容。

## World 兼容性

按 [Cortico World 兼容等级](https://github.com/Pal-AI-Lab/Cortico/blob/main/docs/world-compatibility.md)，本 World 的最低等级为 **L1**，完整等级为 **L3**。

L1 宿主可调用全部阅读工具；读取受单次超时与 `stop()` 取消控制。L2 宿主还通过 `ToolCallContext.signal` 取消单次调用。全部工具均声明 `interruptible`，L3 宿主收到 `interrupt` 事件时会取消正在执行的读取；工具返回回执后继续处理新事件。本 World 不主动投递事件，不使用实时输出。

挂载时须提供 `WorldContext` 的配置和部署路径，用 `envPromptVars()` 填充 `ENV_PROMPT.md` 并将环境描述加入 system 前缀。控制台不计入等级；没有控制台时由宿主提供配置。

## 使用示例

- “这个 B站视频讲了什么？”
- “看看这个视频第 12.5 秒的画面，牌子上写了什么？”
- “这个抖音视频下面的评论都在说什么？”
- “去B站搜一下‘破防’，读完解释这个梗。”
- “打开这个网页链接，看看文中的条件。”
- “继续读刚才那篇文章。”
- “打开文章里的安装指南，看看配置要求。”

QQ 分享卡片中的来源、标题和链接会进入消息正文。需要阅读时可直接使用卡片链接：B站视频支持 b23.tv 短链，无需另补 BV号；TikTok 和抖音的分享短链也可直接读取；其他公开网页链接按网页阅读。

明确要求查找视频并提供关键词时，会搜索候选；仅模糊提到某个视频时不会自动搜索。

## 读取视频

把视频链接、分享短链或 B站 BV 号传给 `surfing_read_video` 的 `video`。默认返回概览，列出能取得的标题、作者、时长、简介、分P，以及可继续读取的内容。

| 来源 | 字幕 | 评论 | 按时间看画面 |
| --- | --- | --- | --- |
| B站 | 人工或 AI 字幕 | 原文，支持排序和楼中楼 | 可尝试 |
| TikTok、抖音 | 不支持 | 原文 | 可尝试 |
| YouTube | 不支持 | 页面截图 | 不支持 |
| 其他视频页 | 不支持 | 页面截图 | 取决于播放器 |

其他链接按跳转后的网址识别来源。无法识别站点时，从网页提取概览。视频文件直链可直接用于[看画面](#看画面)。

```js
surfing_read_video({ video: "https://www.bilibili.com/video/BVxxxxxxxxxx/" })
```

```text
视频：“破防”是什么意思？
B站；作者：示例UP主；时长：2:35
链接：https://www.bilibili.com/video/BVxxxxxxxxxx/

可读取：
- 字幕（文字）：surfing_read_video，mode: subtitles
- 评论（文字）：surfing_read_video，mode: comments
- 画面（尝试）：surfing_read_video，mode: frames
- 页面截图：surfing_read_page，mode: visual

简介：
从游戏语境到日常表达，聊聊“破防”的几种用法。
```

“可读取”列出该来源支持的操作。列出字幕仍可能遇到当前视频没有字幕或匿名请求取不到字幕的情况。

抖音、小红书等笔记被识别为图文时，概览首行用“标题：”，清单不列字幕和画面。要看图文排版，传笔记链接给 `surfing_read_page`，用 `mode: "visual"` 截图。

- `mode: "subtitles"` 读 B站字幕，`part` 是从 1 开始的分P序号，省略时按链接中的 `p` 或第1P。
- `mode: "comments"` 在 B站默认读热门主评论，传 `sort: "time"` 看最新评论。有回复的主评论带编号，如 `2回复 #20001`。传 `replyTo: "20001"` 读楼中楼，省略 `sort`。
- TikTok 和抖音只列出有文字的评论，按“昵称：正文”显示。抖音评论在本机 Headless Shell 中打开视频页读取，实测每次约 40 秒、下载约 30 MiB。
- YouTube 和其他视频页的 `comments` 返回页面截图，回执注明“此来源以页面截图查看评论”。翻屏、点按钮和续读截图里的文字，用回执的 `pageRef` 调 `surfing_read_page`，例如 `surfing_read_page({ pageRef, page: 2 })`、`surfing_read_page({ pageRef, buttonId: "B1" })`。截图不接受 `part`、`sort`、`replyTo`。
- 文字评论读取失败时，回执会说明原因。需要查看页面时可用 `surfing_read_page` 的 `visual` 模式截图。

概览、字幕和文字评论的回执带 `cursor` 时，沿用原 `video`、`mode`、`part`、`sort`、`replyTo` 加 `cursor` 续读。评论按整条分页，只有单条评论超过一页容量时才分段。已缓存的文字直接返回，需要下一批评论时按第一次读到的视频请求，分享链接之后改指别的视频也不受影响。

`surfing_read_page` 读 B站、YouTube、TikTok、抖音的视频链接时，`auto` 和 `text` 返回同样的概览，回执带 `pageRef`，续读用 `{ pageRef, cursor }`。这两种模式下传大于 1 的 `page` 报页码错误。要看网页截图，用 `visual` 或单独指定 `page`。

### 看画面

用 `surfing_read_video` 的 `mode: "frames"` 查看点播视频，需要本机 Headless Shell。B站分P用链接中的 `p` 选择。也可将标为 `video/*` 的视频文件网址直接传给 `video`。

**默认把所选时间范围等分为 6 段，取每段中点的画面。** 不指定起止时间时，范围为全片。模型可以用 `count` 指定取 1–8 帧，也可以用 `timesSec` 直接指定要看的时刻。

```js
const video = "https://www.bilibili.com/video/BVxxxxxxxxxx/?p=2"
surfing_read_video({ video, mode: "frames" })
surfing_read_video({ video, mode: "frames", startSec: 10, endSec: 30, count: 4 })
surfing_read_video({ video, mode: "frames", timesSec: [12.5] })
surfing_read_video({ video: "https://example.org/clip.mp4", mode: "frames", count: 4 })
```

- 均匀取样时，`startSec` 默认从 0 秒开始，`endSec` 默认到片尾。终点须大于起点，超过片尾时按片尾计算。上例在 10–30 秒内取 4 帧，目标时间为 12.5、17.5、22.5、27.5 秒。
- 看具体时刻，用 `timesSec` 传 1–8 个严格递增的非负秒数，可带小数，须小于视频时长。不要同时传 `startSec`、`endSec` 或 `count`。两种用法都不传 `part`、`sort`、`replyTo` 或 `cursor`。

多帧按时间从左到右、从上到下拼成一张 JPEG，每格下方标出实际呈现秒数。扩展按视频尺寸和实际取到的帧数选择行列，优先让每格画面尽可能大，最后一行不足时居中。以 1920×1080 视频和默认图片上限为例，4 帧排成 2 行 2 列，6 帧排成 3 行 2 列，8 帧排成 3 行 3 列，最后一行放 2 帧。

只取到一帧时返回单张 JPEG，不加时间标签，尺寸受浏览器视口和图片最长边上限限制。回执按“目标秒 → 呈现秒”逐帧列出时间，用“未取到”列出缺失的时间点和原因。全部取不到时返回错误。

取帧会预留 5 秒生成图片。若单次读取超时设为 5 秒或更短，取帧会直接超时。建议先使用默认的 60 秒。

实测 B站 6 帧约 18 秒、35 MiB，抖音 8 帧约 21 秒、34 MiB，TikTok 6 帧约 9 秒、17 MiB。播放器按范围读取 29 MiB 的直链 MP4 时，8 帧约 20 秒、13 MiB。另一个 69.5 MiB 的 MP4 两次分别取到 6/6 帧（9.4 秒、8.3 MiB）和 5/6 帧（24 秒、6.5 MiB）。实际耗时、下载量和成功帧数随视频与网络而变。

## B站简介与评论

`surfing_read_bili` 用 `mode` 选择材料，每次读取一种。目标均可为 `bvid`、`aid` 或视频 `url`，支持 b23.tv 短链。

默认 `mode: "subtitles"` 读字幕，`cid` 选择分P：

```js
surfing_read_bili({ bvid: "BVxxxxxxxxxx" })
```

```text
视频：“破防”是什么意思？
P1：正片；UP主：示例UP主；人工字幕（中文）

[00:00–00:30] 今天我们聊聊“破防”这个词……
```

`mode: "info"` 读简介、标题、UP主和分P目录，不请求字幕：

```js
surfing_read_bili({ bvid: "BVxxxxxxxxxx", mode: "info" })
```

```text
视频简介：“破防”是什么意思？
BV: BVxxxxxxxxxx；UP主：示例UP主

从游戏语境到日常表达，聊聊“破防”的几种用法。
P1：正片（cid: 10001）
```

`mode: "comments"` 默认读热门主评论，保留置顶标记、作者和原文。点赞数和回复数为零时省略对应字段。

```js
surfing_read_bili({ bvid: "BVxxxxxxxxxx", mode: "comments", sort: "hot" })
```

```text
视频评论：“破防”是什么意思？
BV: BVxxxxxxxxxx；热门评论

示例评论者 12赞 1回复 #20001：我现在说破防，更多是在自嘲。

可读取：
- 楼中楼（文字）：surfing_read_video，mode: comments，replyTo 填主评论 # 后的数字字符串，不传 sort
续读 cursor: comments_demo_cursor
```

- `sort: "time"` 按最新排序，并显示评论发布的日期（北京时间）。
- 有回复时，`#` 后的数字是主评论 ID。用 `surfing_read_bili({ bvid, mode: "comments", root: "20001" })` 读楼中楼，此时忽略 `sort`。
- 返回 `cursor` 时，沿用原目标、`mode`、排序和 `root` 续读。先读完当前缓存内容，再按需请求平台后续批次；重放同一游标返回同一份已缓存材料。
- `cid` 选择字幕分P，读简介或评论时忽略。`sort` 和 `root` 只用于评论。

原 `surfing_read_bili_info`、`surfing_read_bili_comments` 已并入本工具，分别改传 `mode: "info"`、`mode: "comments"`。

每批评论在调用时取得，平台排序与可见范围可能变化。评论区关闭、评论删除或平台拒绝匿名访问时返回具体原因。

## 站点搜索

`surfing_search_bili({ query: "破防" })` 返回视频标题、BV号、UP主和时长。沿用原搜索词和回执中的 `cursor` 继续搜索。

`surfing_search_bili` 和 `surfing_search_all` 查询 B站时，若首次请求遇到验证，会自动尝试读取公开搜索页，无需登录或安装浏览器。两种来源的排序和每页条数可能不同，续读沿用首次成功的来源。如果接口在翻页时才要求验证，去掉 `cursor` 重新搜索。

`surfing_search_all` 只接受 `query` 和可选的 `sources`，来源为 `bili`、`tieba`、`moegirl`、`baike`、`nbnhhsh`。各来源并行查询一次，全部免费、免 API Key、无需登录。来源的能力有重叠：想看一个词实际怎么用，贴吧的讨论和 B站视频的字幕、评论都可以作为材料。以下示例中的标题、BV号和引用均为示意。

```js
surfing_search_all({ query: "破防" })
```

```text
「破防」
pageRef: search_demo_1

【B站】
· “破防”是什么意思？｜示例UP主｜02:35｜BVxxxxxxxxxx

【贴吧】
· （示例游戏吧）这关把我打破防了 [L1]
  试了好多次，终于过了。
更多贴吧结果 [L2]

【萌娘百科】
破防：破防是个游戏术语，也是网络用语。 [L3]

【百度百科】
破防：网络流行语，是破除防御的简称。 [L4]

【缩写释义】未识别到字母或数字缩写。
```

B站候选把 BV号交给 `surfing_read_video` 或 `surfing_read_bili`，不返回搜索游标。想继续搜 B站时，先调用 `surfing_search_bili({ query })`，再用它自己回执中的 `cursor` 续搜，`surfing_search_all` 不提供这个 `cursor`。其余结果的编号只在所属 `pageRef` 内有效，新回执不改变旧回执中编号的含义。

**只查部分来源**

```js
surfing_search_all({ query: "破防", sources: ["tieba"] })
```

```text
「破防」
pageRef: tieba_demo_1

【贴吧】
· （示例游戏吧）这关把我打破防了 [L1]
  试了好多次，终于过了。
更多贴吧结果 [L2]
```

**查字母或数字缩写**

```js
surfing_search_all({ query: "YYDS nbnhhsh zzzzqwertyxyz", sources: ["nbnhhsh"] })
```

```text
「YYDS nbnhhsh zzzzqwertyxyz」

【缩写释义】
yyds：永远滴神、音乐大师、以一当十、阴阳大师、永远单身（共47个，显示前5个）
nbnhhsh：能不能好好说话
zzzzqwertyxyz：无匹配
```

`query` 里连续两位以上的字母或数字会转成小写、去重，一次发给 [nbnhhsh](https://github.com/itorr/nbnhhsh)（能不能好好说话）的公开接口。发送的是全部字母和数字片段，不只是缩写，也包括数字和 BV号；不想发送时在配置中关闭这个来源。

每个缩写按上游顺序显示前几个候选，条数由“每源显示条数”决定，有截断时标明总数。上游没有确切释义、只给出联想结果时显示为 `abc：可能是 候选甲、候选乙`。候选由网友贡献，多义时需要结合上下文判断。这个来源只返回文本，没有 `[L#]` 编号。示例中的候选取自某次真实查询，上游内容会变化。

**打开帖子或词条原文**

```js
surfing_read_page({ pageRef: "search_demo_1", linkId: "L1" })
```

```text
网页：这关把我打破防了
pageRef: article_demo_1

试了好多次，终于过了。这次换了打法……

续读 cursor: article_demo_cursor
```

这是普通网页回执，后续用 `surfing_read_page({ pageRef: "article_demo_1", cursor: "article_demo_cursor" })` 续读。贴吧编号打开公开的移动版帖子页 `tieba.baidu.com/mo/m?kz=<帖子ID>`，百度百科编号打开接口返回的移动版词条页。

**继续贴吧结果**

```js
surfing_read_page({ pageRef: "search_demo_1", linkId: "L2" })
```

```text
「破防」· 贴吧
pageRef: tieba_demo_2

· （示例游戏吧）终于通关了，昨天差点破防 [L1]
  最后一次尝试成功了。
更多贴吧结果 [L2]
```

只推进贴吧，先显示已取得但未展示的帖子，用完后才请求贴吧下一页。这批的编号改用新的 `pageRef`。重放同一编号返回同一批结果。没有后续时不再列出“更多贴吧结果”。

**其他回执**

| 情况 | 回执 |
| --- | --- |
| 单个来源失败，其他来源照常返回 | `【萌娘百科】访问受限。` |
| 该来源没有匹配 | `【贴吧】未找到匹配结果。` |
| 贴吧上游下一页为空 | `【贴吧】没有更多结果。` |
| 指定了配置中关闭的来源 | `【萌娘百科】已在配置中关闭。` |
| `query` 里没有两位以上的字母或数字，不发送请求 | `【缩写释义】未识别到字母或数字缩写。` |
| 某个片段没有释义 | `zzzzqwertyxyz：无匹配` |
| 缩写释义已在配置中关闭 | `【缩写释义】已在配置中关闭。` |
| 引用过期或服务重启 | `[tool failed] 引用已到期或被释放，请重新读取或搜索。` |

只有 B站候选、缩写候选或没有可打开的条目时，回执开头不带 `pageRef`。

**配置**

在配置页的「站点搜索」调整，下次调用生效。

- **来源开关**：点击“萌娘百科”取消选中后，`surfing_search_all({ query: "破防" })` 的回执没有【萌娘百科】分组，也不向该站发送请求，后续编号顺延。指定 `sources: ["moegirl"]` 时回执为 `【萌娘百科】已在配置中关闭。`。再次点击后恢复。`surfing_search_bili` 不受 B站开关影响。
- **每源显示条数**：默认5条，范围1到10条，作用于 B站、贴吧和每个缩写的候选数。改为2后，贴吧回执只列两条帖子，“更多贴吧结果”从第3条继续，不跳到上游下一页：

  ```text
  【贴吧】
  · （示例游戏吧）这关把我打破防了 [L1]
  · （示例游戏吧）终于通关了，昨天差点破防 [L2]
  更多贴吧结果 [L3]
  ```

百科只给词条摘要和原文编号，不做远端分页。

**回执超出单次返回上限**

返回上限较小而材料较长时，回执末尾带续读 `cursor`：

```text
「破防」
pageRef: search_demo_1

【B站】
· “破防”是什么意思？｜示例UP主｜02:35｜BVxxxxxxxxxx

【贴吧】
· （示例游戏吧）这关把我打破防了 [L1]

续读 cursor: search_demo_cursor
```

```js
surfing_read_page({ pageRef: "search_demo_1", cursor: "search_demo_cursor" })
```

```text
「破防」
pageRef: search_demo_1

· （示例游戏吧）终于通关了，昨天差点破防 [L2]
更多贴吧结果 [L3]

【百度百科】
破防：网络流行语，是破除防御的简称。 [L4]

【缩写释义】未识别到字母或数字缩写。
```

`cursor` 只续读这份已取得的回执，不发起新的搜索。编号不变，要推进贴吧搜索时打开“更多贴吧结果”的 `[L#]`。

回执开头没有 `pageRef` 时，放不下的部分由末尾同时给出 `pageRef` 和 `cursor`，用同样的方式续读：

```text
「yyds xswl ……」

【缩写释义】
yyds：永远滴神、音乐大师、以一当十、阴阳大师、永远单身（共47个，显示前5个）

pageRef: abbr_demo_1
续读 cursor: abbr_demo_cursor
```

## 字幕重试

本次未取得字幕时，默认额外重试2次，分别等待1秒、2秒。在配置页可调整重试次数和首次等待时间，后续等待时间逐次翻倍；次数设为0关闭重试。所有尝试共用单次读取超时。

## 网页截图与翻页

`surfing_read_page` 的 `mode` 默认为 `auto`：网页优先提取正文，本机渲染后仍无正文时返回截图；图片返回原图，PDF 返回指定页的文字和图片。`visual` 主动查看网页画面，`text` 只取文字。

```js
surfing_read_page({ url: "https://example.org/report.pdf" })
surfing_read_page({ pageRef: "回执中的引用", page: 2 })
surfing_read_page({ url: "https://example.org/chart", mode: "visual" })
surfing_read_page({ url: "https://example.org/image.png" })
```

`page` 从 1 开始，表示 PDF 页码或网页屏号，单独指定时使用 `visual`，每次返回一张图片。网页按纵向屏幕读取，支持主要内容区的内部滚动，滚动加载时屏数可能增加。PDF 翻页复用缓存的原件，当前页没有提取到文字时仍返回页面图片。

网页截图和 PDF 阅读需要[安装 Headless Shell](#安装与配置)。PDF.js 在浏览器中运行，无需 Python 或系统 PDF 转换软件。图片直链无需浏览器。截图不操作登录、验证码或嵌入页面。

截图前会自动移除识别出的登录框和操作提示，回执写明移除了什么。拿不准的遮挡层和点击按钮后出现的弹窗保留在图中，回执在“待定遮挡层”下列出 O1、O2 等编号。用当前截图的 `pageRef` 和相应编号操作，每次返回一张新截图。

- `surfing_read_page({ pageRef, overlayId: "O1" })` 移除指定的遮挡层。
- `surfing_read_page({ pageRef, buttonId: "B1" })` 点击按钮，例如展开评论或打开下一页。同名按钮按编号区分。持续移动的按钮也能点击，截图会等待画面更新，并跟随点击后稍晚发生的同站跳转。

移除和点击分开调用，下一步用新回执的引用。翻屏、点击和移除都会重新加载网页，重现之前的操作。按钮或遮挡层变化时，重新查看该屏。`pageRef` 加 `mode` 可切换阅读方式，`cursor` 续读当前内容，不能与 `page` 同传。使用 `buttonId`、`overlayId` 或 `cursor` 时可以附带 `mode`，仍按原回执继续操作。

页面脚本发起的重载和跳转，每次读取合计最多跟随 2 次。允许在同一注册域名下的子域之间跳转，拒绝跨站跳转。落地网址与浏览器打开的入口不同时，正文和截图回执用“实际网址：”标出落地页，视频概览在“链接：”一行显示落地网址。

在 YouTube 视频页滚到评论区，或在全屏后点击评论按钮，可以查看公开评论。扩展通过固定的 YouTube 接口匿名读取评论，响应计入本次下载量。

## 调整阅读量

`visual` 从第一个请求起使用「视觉读取和视频页下载上限」，默认 48 MiB。单独传 `page`、点击按钮或移除遮挡层也用这个上限。其他读取先用「单次读取下载上限」，默认 8 MiB，包括 B站接口、TikTok 评论、搜索、短链解析和 `auto` 读取的图片直链与 PDF。`auto` 决定截图后，或在浏览器中打开视频页读取概览、评论或画面时，改按视觉上限检查累计下载量。渲染后的网页 HTML 仍受单次读取下载上限约束。

`auto` 因单次下载超限失败且视觉上限更高时，回执会提示改用 `mode: "visual"` 读取截图。看画面超限时可减少帧数或缩小取样范围，也可在配置页调整对应的上限。

在“网上冲浪”的配置页调整每次返回量、字幕分组，以及读取和缓存限制。

默认每次返回最多 **3,000 估算文字 token**，长网页、简介、字幕和评论按需分段续读。图像 token 不计入这个文字上限。渲染图片最长边默认 **1,600 像素**，可在配置页调整；图片直链保留原图。连续续读仍会累积会话上下文。

每份材料默认保留最多 **300,000字符**，包含正文和缓存的链接地址。达到保留上限时，结果会标明内容不完整。续读内容和编号链接保存在内存，默认最多保留15分钟；失效或重启后需要重新读取。

文字、图片和 PDF 原件共同计入默认 **32 MiB** 的材料缓存；单份超限时读取失败，累计超限时淘汰最久未读材料。

正文链接显示文字与编号，例如 `安装指南 [L1]`，不列网址。用 `surfing_read_page` 读正文时，按需要选择调用方式。

- 初读：`{url: "https://example.org/article"}`。
- 打开编号链接：`{pageRef: "原页引用", linkId: "L1"}`。
- 续读：`{pageRef: "目标页引用", cursor: "回执中的游标"}`，不带 `linkId`。

原有 `{url, cursor}` 续读方式仍可使用。

## 适用范围

- 网页需通过公开域名访问；不支持账号登录、本机地址或IP地址。正文需要登录或验证码时，可能只能取得页面提示。
- 重试后仍未取得字幕时会说明本次读取失败，无法据此判断视频没有字幕或声音。
- 抖音评论要在浏览器中打开视频页。概览在页面静态内容不含视频信息时也要开浏览器，实测的视频就是这种情况：概览约 18 秒、29 MiB，只取到标题；评论每次约 40 秒、30 MiB。
- B站视频信息返回 `-400` 时，先核对 BV号的大小写或 av 号，再确认原视频页能否正常打开。仅凭该代码无法判断视频是否已下架。
- B站匿名读取 AI 字幕时，接口有时不返回字幕，重试后报“本次未取得 Pn 字幕（已尝试3次）。”（默认重试设置下为 3 次），稍后再读通常能取到。
- TikTok 概览直接读取视频页内嵌的数据；网站改变页面结构后会改为渲染页面读取，耗时增加。
- 不读取音频或 Office 文件。网页截图、PDF 页面和视频画面由当前模型看图理解，不另调 OCR 服务。
- 萌娘百科条目页目前对本扩展的阅读器返回 Cloudflare 验证页，编号打开时回执为“网页未允许本次公开读取。”。`surfing_search_all` 中的摘要来自官方接口，不受影响。
- 萌娘百科和百度百科按词条名精确查询，不是全文搜索。贴吧跨页可能出现上游重复帖子。
- QQ 分享卡片缺少链接时，来源为 B站或哔哩哔哩且有标题，可按标题搜索并核对候选；来源无法确定时，需提供 BV号或视频链接，或明确要求按标题在 B站搜索。

### 已知限制

- YouTube 评论只能以页面截图查看。用 `frames` 看画面会返回“此来源暂不支持看画面。”
- 实测抖音笔记有请求一直不结束。默认配置下，`auto` 会触及 8 MiB 上限并提示改用 `visual`。用 `visual` 截图每次约 57 秒才返回，回执提示“页面仍在加载，截图可能不完整。”
- 匿名访问抖音视频页时，网页截图里的播放器可能显示“不支持的音频/视频格式”，仍可尝试用 `frames` 看画面。
- 小红书匿名访问不提供评论内容。
- 看画面只能从首屏视口内选择视频。页面有多个播放器时，可能选中其他视频。
- 直链和网页播放器都需要服务器支持范围请求且返回未压缩的响应才能分段读取，否则会尝试读取整个文件。码率极高或数据分布极稀疏时，可能只取到部分帧或触及下载上限，回执会说明原因。
- `surfing_read_page` 读取视频文件网址时仍会尝试下载整个文件，实测用 `mode: "visual"` 打开 [Plyr 示例视频](https://cdn.plyr.io/static/demo/View_From_A_Blue_Moon_Trailer-720p.mp4) 会达到下载上限后失败。
- 少数弹窗的外壳里还含有样式或脚本节点。弹窗移除后，留下的透明外壳可能挡住下方的按钮。
- 页面很大且有请求一直不结束时，提取正文可能用完预留的时间，仍会报超时。

## 使用 Clash 等代理时

如果读取网页或 B站时看到下面的提示，说明域名解析到了代理常用的虚拟地址：

```text
[tool failed] 这个网址解析到了代理常用的虚拟地址，所以没有读取。如果正在使用 Clash 等代理，可以在网上冲浪设置中开启代理兼容模式后重试。
```

代理的 fake-ip 模式会让域名先解析到一个虚拟地址，再由代理连接真实网站。Surfing 默认只读取解析到公网地址的网址，所以在连接前就停下了，网站本身可能是正常的。下面的示例均为示意。

**开启代理兼容模式**

在网上冲浪的配置面板找到“代理”，打开“代理兼容模式”开关。开关变为开启并显示“已保存：代理兼容模式”就完成了，无需重启，下次读取生效。

开启后，实际访问哪里由代理决定，可能包括本机或内网服务。请只在信任当前代理时开启。

然后重新读取。回执和平时一样，不会多出代理信息：

```js
surfing_read_page({ url: "https://example.org/article" })
```

```text
网页：示例文章
pageRef: article_demo_1

这是文章正文……
```

兼容模式也适用于网页的脚本加载和现有渲染流程，包括本机 Chromium 和 Microlink。

**搜索后打开原文**

所有读取工具共用这个开关，调用时不需要额外参数。站点搜索和编号原文的用法不变：

```js
surfing_search_all({ query: "破防", sources: ["tieba"] })
```

```text
「破防」
pageRef: tieba_demo_1

【贴吧】
· （示例游戏吧）这关把我打破防了 [L1]
  试了好多次，终于过了。
更多贴吧结果 [L2]
```

```js
surfing_read_page({ pageRef: "tieba_demo_1", linkId: "L1" })
```

```text
网页：这关把我打破防了
pageRef: article_demo_2

试了好多次，终于过了。这次换了打法……
```

**B站字幕和短链**

BV号、长链和 b23.tv 短链的用法不变，回执见[B站简介与评论](#b站简介与评论)：

```js
surfing_read_bili({ url: "https://b23.tv/example" })
```

**内置地址范围**

内置的常见地址范围是下面三段，普通用户不用填写：

```text
198.18.0.0/15
fdfe:dcba:9876::/64
2001:2::/48
```

同时解析到 IPv4 和 IPv6 虚拟地址时，优先连接 IPv4；只有 IPv6 时连接 IPv6。

**遇到其他内网地址**

开启后，只要解析结果里有不在上述范围内的内网或保留地址，这次读取仍会被拒绝，每次跳转也会重新检查：

```text
[tool failed] 这个网址解析到了未放行的内网或保留地址，所以没有读取。只有确认这是你改过的代理地址池时，才需要把它加入自定义地址范围；否则请检查网址和代理设置。
```

这个网址也可能真的指向内网，不要只为了让读取通过就添加地址。

**自定义地址范围**

只有改过代理的地址池才需要这一步，比如 mihomo 的 `fake-ip-range` 或 `fake-ip-range6`。展开“高级设置”，在“自定义地址范围（可选）”中每行填一个范围，离开输入框时保存：

```text
172.19.0.0/16
fd00:1234::/64
```

这些范围是对内置范围的补充，只在代理兼容模式开启时生效。填写的范围有多大，放行的地址就有多少，例如 `10.0.0.0/8` 会放行整段内网。

写错时不会保存，面板会指出是哪一行：

```text
自定义地址范围第 2 行无法识别：172.19.0.0。每行填一个范围，例如 172.19.0.0/16 或 fd00:1234::/64。
```

**关闭**

再次点击开关将其关闭，下次读取恢复默认规则。已填写的自定义范围会保留，但不再生效。

**这个模式解决不了的问题**

- 网站要求登录或验证时，仍然读不到，例如回执显示“网页未允许本次公开读取。”。
- 代理连不上目标网站时，读取仍会失败或超时。
- 网址本身的限制不变，仍不能直接读取 `localhost`、内网域名或 IP 地址。

**不开启的替代做法**

也可以改代理配置，让 DNS 返回真实地址。将 `dns.enhanced-mode` 改为 `redir-host`；或者保留 fake-ip，在 `fake-ip-filter-mode: blacklist` 下把要读取的域名加入 `fake-ip-filter`。搜索、跳转和字幕可能用到其他域名，它们也需要返回真实地址。配置含义见 [mihomo DNS 文档](https://wiki.metacubex.one/config/dns/)。修改后重新加载代理配置再重试。

## 许可

MIT License，见 [LICENSE](LICENSE)。
内置环境提示词的部分内容与设计借鉴自 [cortico-world-learn-alont1](https://www.npmjs.com/package/cortico-world-learn-alont1)（MIT），并针对 Surfing 的工具与阅读流程进行了调整。上游版权及许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## Cortico 0.2.1

已移除 B站登录。旧部署可从部署目录的 `.env` 中删除 `CORTICO_SURFING_BILI_SESSION`；本版本不再读取或写入该配置。

发布前从 Cortico 仓库运行 `pnpm describe:extension <本包目录>` 和 `pnpm check:extension <本包目录>`。工具与默认提示词通过 `describe.json` 提供给扩展市场；发布规则见 [AGENTS.md](AGENTS.md)，更新说明见 [CHANGELOG.md](CHANGELOG.md)。
