import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coerceGroupValues } from 'cortico/core/config-schema.ts';
import type { ToolDef, ToolSpec, ToolOutcome, ToolCallContext, World, WorldWebUiDecl, WorldHost } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { PROXY_RANGES_PATH, SURFING_CONFIG_GROUPS, SURFING_MICROLINK_SECRET, applyConfigDefaults, configValue, validateConfig, type SurfingConfigSection } from './config.ts';
import { parseAddressRanges } from './address-ranges.ts';
import { biliClient } from './bili.ts';
import { readBili } from './bili-video.ts';
import { ReadError, asReadError, PublicClient, waitWithSignal, type ReadOperation } from './network.ts';
import { PageReader, pageKey, type PageReadOptions } from './page-reader.ts';
import { SnapshotCache, estimateTokens, type Material } from './snapshots.ts';
import { MicrolinkRenderer } from './microlink.ts';
import { BrowserInstaller } from './browser-install.ts';
import { SITE_SOURCES, continueTieba, searchSites } from './sites.ts';
import { readVideo, videoModeParameter, videoToolDescription, type VideoCallContext } from './video-read.ts';
import { idSites, textSites, videoSites } from './video.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

const cursor = { type: 'string', maxLength: 256, description: '沿用回执末尾的续读 cursor。' };
const videoTarget = {
  bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{10}$', description: '视频 BV号。' },
  aid: { type: 'integer', minimum: 1, description: '稿件 aid；不知道时只给 BV 或 URL。' },
  url: { type: 'string', maxLength: 8192, description: 'B站视频长链或 b23.tv 短链，可直接使用分享卡片中的链接。' },
};
export const SURFING_TOOL_DECLS: ToolSpec[] = [
  {
    name: 'surfing_read_page', tags: ['read'], description: '读取公开网页、图片直链、PDF 和 surfing_search_all 回执。url 初读；pageRef 与 linkId 打开编号链接；pageRef 与 cursor 续读文字，不带 mode/page。auto 优先读网页正文，无正文时截图；图片直接返回，PDF 按页返回文字和页面图片。visual 主动截图或查看 PDF 指定页，每次一张图；text 只取文字。'
      + `${videoSites.join('、')}的视频链接在 auto 和 text 下返回 surfing_read_video 的概览。`
      + '截图的 buttonId 可点击按钮。pageRef 加 mode/page 可重新选择阅读方式或页码，网页重新加载，PDF 使用缓存原件。网页截图和 PDF 需要本机 Headless Shell，图片直链不需要；供应商需启用图像输入。仅接受公开域名。',
    parameters: { type: 'object', additionalProperties: false, oneOf: [
      { required: ['url'], not: { anyOf: [{ required: ['linkId'] }, { required: ['buttonId'] }] } },
      { required: ['pageRef'], not: { anyOf: [{ required: ['linkId'] }, { required: ['buttonId'] }] } },
      { required: ['pageRef', 'buttonId'], not: { anyOf: ['url','linkId','cursor','mode','page'].map(key => ({ required: [key] })) } },
      { required: ['pageRef', 'linkId'], not: { anyOf: [{ required: ['url'] }, { required: ['cursor'] }, { required: ['buttonId'] }] } },
    ], properties: {
      url: { type: 'string', maxLength: 8192, description: '公开 HTTP(S) 网页、图片或 PDF URL。' },
      pageRef: { type: 'string', maxLength: 256, description: '网页、surfing_search_all 或 surfing_read_video 截图回执中的 pageRef；打开链接时用原页引用，续读时用目标页引用。' },
      linkId: { type: 'string', pattern: '^L[1-9][0-9]*$', description: '打开回执中的编号，如 L1；需配合该回执的 pageRef，不带 cursor。' }, cursor,
      buttonId: { type: 'string', pattern: '^B[1-9][0-9]*$', description: '用截图的 pageRef 和按钮编号（如 B1）点击并查看结果。' },
      mode: { type: 'string', enum: ['auto', 'text', 'visual'], description: '默认 auto；visual 查看画面，text 只读文字。续读 cursor 时省略。' },
      page: { type: 'integer', minimum: 1, description: '从 1 开始的 PDF 页码或网页屏号，默认 1；单独指定时使用 visual。续读 cursor 时省略。' },
    } },
  },
  {
    name: 'surfing_read_bili', tags: ['read'], description: '匿名读取 B站视频材料，提供 BV、aid 或视频链接。mode 默认 subtitles，读人工或 AI 字幕原文，可用 cid 或 URL 中的 p 选择分P，未取得字幕不代表无音频；info 读简介、标题、UP主和分P目录；comments 读评论原文、作者、时间、点赞数和 rpid，含置顶和楼中楼预览。'
      + '沿用目标、mode、sort、root 和 cursor 续读，首次传了 cid 时也带 cid。B站视频也可用 surfing_read_video 读概览、字幕和评论；需要 info、分P的 cid，或已知 aid 时用本工具。',
    parameters: { type: 'object', additionalProperties: false, anyOf: [{ required: ['bvid'] }, { required: ['aid'] }, { required: ['url'] }],
      not: { required: ['sort', 'root'] }, properties: {
      ...videoTarget,
      mode: { type: 'string', enum: ['subtitles', 'info', 'comments'], description: 'subtitles 字幕（默认），info 简介，comments 评论。' },
      cid: { type: 'integer', minimum: 1, description: '字幕分P的 cid；省略时按 URL 的 p 或第1P读取。' },
      sort: { type: 'string', enum: ['hot', 'time'], description: '仅 comments：hot 为热门（默认），time 为最新；楼中楼不指定。' },
      root: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: '仅 comments：读取该根评论楼中楼，填 rpid 字符串；省略时读取视频评论区。' },
      cursor,
    } },
  },
  {
    name: 'surfing_search_bili', tags: ['read'], description: '独立搜索 B站视频，返回标题、BV、UP主与时长。明确要求找视频时调用；查梗或概念可使用“关键词 梗知识”。可用 cursor 继续。',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 240 }, cursor,
    } },
  },
  {
    name: 'surfing_search_all', tags: ['read'],
    description: '在 B站、贴吧、萌娘百科、百度百科并行查找关键词，并把 query 中的字母和数字片段交给 nbnhhsh 查缩写候选，返回短材料，不含通用网页。B站候选的 BV号交给 surfing_read_video；缩写候选只有文本，由网友贡献，需按上下文判断；其余结果带 [L#]，用回执的 pageRef 和 linkId 调用 surfing_read_page 打开原文或取得更多贴吧结果。省略 sources 时查询配置中启用的来源。',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 240 },
      sources: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: [...SITE_SOURCES] }, description: '只查询这些来源。' },
    } },
  },
  {
    name: 'surfing_read_video', tags: ['read'], description: videoToolDescription,
    parameters: { type: 'object', additionalProperties: false, required: ['video'], not: { required: ['sort', 'replyTo'] },
      if: { required: ['mode'], properties: { mode: { const: 'frames' } } },
      then: { not: { anyOf: [
        ...['part', 'sort', 'replyTo', 'cursor'].map(key => ({ required: [key] })),
        ...['startSec', 'endSec', 'count'].map(key => ({ required: ['timesSec', key] })),
      ] } },
      else: { not: { anyOf: ['startSec', 'endSec', 'count', 'timesSec'].map(key => ({ required: [key] })) } },
      properties: {
      video: { type: 'string', maxLength: 8192, description: `视频链接或分享短链；${idSites.join('、')}也可给视频 ID。` },
      mode: videoModeParameter,
      startSec: { type: 'number', minimum: 0, description: '仅 frames，取样起点（秒），默认 0。' },
      endSec: { type: 'number', exclusiveMinimum: 0, description: '仅 frames，取样终点（秒），须大于起点，默认到片尾。' },
      count: { type: 'integer', minimum: 1, maximum: 8, description: '仅 frames，等分取样范围，取各段中点，默认 6 帧。' },
      timesSec: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'number', minimum: 0 },
        description: '仅 frames，按严格递增的秒数指定时间点，可带小数。与 startSec、endSec、count 互斥。' },
      part: { type: 'integer', minimum: 1, description: `仅${textSites('subtitles', 'part').join('、')}的 subtitles：从 1 开始的分P序号；省略时按链接的 p 或第1P。` },
      sort: { type: 'string', enum: ['hot', 'time'], description: `仅${textSites('comments', 'sort').join('、')}的 comments：hot 为热门（默认），time 为最新；读回复时不指定。` },
      replyTo: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: `仅${textSites('comments', 'replyTo').join('、')}的 comments：读取该根评论的回复，填评论回执中的 ID 字符串。` },
      cursor,
    } },
  },
];

function searchQuery(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 240)
    throw new ReadError('invalid_input', '搜索词需为1–240字符。');
  return value.trim();
}

export class SurfingWorld implements World {
  readonly id = 'surfing';
  private readonly cache = new SnapshotCache();
  private readonly pages: PageReader;
  private readonly pendingBatches = new Map<string,{promise:Promise<string>;signal:AbortSignal}>();
  private lifecycle = new AbortController();
  private stopped = false;
  private last?: { status: string; failed: boolean; estimatedTokens: number; sourceTruncated: boolean };

  constructor(private readonly ctx: WorldContext<SurfingConfigSection>, private readonly client = new PublicClient(),
    private readonly browserInstaller = new BrowserInstaller()) {
    applyConfigDefaults(ctx.cfg);
    this.pages = new PageReader(undefined, new MicrolinkRenderer(() => ctx.secret(SURFING_MICROLINK_SECRET)));
  }

  envPromptVars(): Record<string, string> {
    return { 'surfing.maxResponseEstimatedTokens': String(this.ctx.cfg.reading.maxResponseEstimatedTokens),
      'surfing.subtitleGroupSec': String(this.ctx.cfg.bili.subtitleGroupSec) };
  }

  tools(): ToolDef[] {
    return SURFING_TOOL_DECLS.map(tool => ({ ...tool, interruptible: true, handler: (args, call) => this.read(tool.name, args, call) }));
  }

  private async read(name: string, args: Record<string, unknown>, call: ToolCallContext): Promise<ToolOutcome> {
    let operation: ReadOperation | undefined;
    try {
      if (this.stopped) throw new ReadError('access_denied', '网上冲浪已停止。');
      const config = structuredClone(this.ctx.cfg);
      validateConfig(config);
      if (args.cursor !== undefined && typeof args.cursor !== 'string') throw new ReadError('cursor_expired', '续读游标必须为字符串。');
      if (args.cursor === '') throw new ReadError('cursor_expired', '无效的网页引用或续读游标。');
      let cursor = args.cursor as string | undefined;
      const signals = [this.lifecycle.signal, ...(call.signal ? [call.signal] : [])];
      const caller = AbortSignal.any(signals);
      operation = this.client.operation(config.network, caller);
      let material: Material | undefined;
      let key: string;
      if (name === 'surfing_read_page') {
        const buttonId = args.buttonId;
        if (buttonId !== undefined && (typeof buttonId !== 'string' || !/^B[1-9][0-9]*$/.test(buttonId) ||
          typeof args.pageRef !== 'string' || ['url','linkId','page','mode','cursor'].some(key => args[key] !== undefined)))
          throw new ReadError('invalid_input', '点击按钮仅提供截图的 pageRef 和 buttonId。');
        const mode = args.mode ?? (args.page === undefined && !buttonId ? 'auto' : 'visual');
        if (mode !== 'auto' && mode !== 'text' && mode !== 'visual') throw new ReadError('invalid_input', 'mode 为 auto、text 或 visual。');
        const number = args.page ?? 1;
        if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
          throw new ReadError('invalid_input', 'page 必须是从 1 开始的整数。');
        if (cursor && (args.mode !== undefined || args.page !== undefined))
          throw new ReadError('invalid_input', 'cursor 续读当前文字；切换 mode 或 page 时请省略 cursor。');
        const options: PageReadOptions = { mode, page: number, maxImageDimension: config.reading.maxImageDimension };
        if (args.pageRef !== undefined) {
          if (typeof args.pageRef !== 'string' || args.url !== undefined)
            throw new ReadError('invalid_input', '提供网页 pageRef 或 URL，两者只需一个。');
          if (args.linkId !== undefined) {
            if (typeof args.linkId !== 'string' || !/^L[1-9][0-9]*$/.test(args.linkId) || args.cursor !== undefined)
              throw new ReadError('invalid_input', '打开链接时提供 L1 等 linkId，不带 cursor；续读用目标页 pageRef 和 cursor。');
            const target = this.cache.link(args.pageRef, args.linkId, config);
            if (typeof target === 'string') {
              key = pageKey(target);
              material = await this.pages.read(target, operation, config.network.maxDownloadBytes, options);
            } else {
              key = target.key;
              cursor = await this.batchCursor(target.cursor, key, config, operation,
                (_page, op) => continueTieba(target.more, config.search.maxResults, op));
            }
          } else if (args.mode !== undefined || args.page !== undefined || buttonId) {
            const source = this.cache.source(args.pageRef, config);
            const visual = mode === 'visual' ? source.visual : undefined;
            const url = visual?.entry ?? source.url;
            options.steps = visual?.steps;
            if (typeof buttonId === 'string') {
              const button = visual?.buttons[Number(buttonId.slice(1)) - 1];
              if (!visual || !button) throw new ReadError('invalid_input', '截图中没有该按钮编号。');
              options.steps = [...visual.steps, {page: visual.page, button}];
              options.afterClick = true;
            }
            key = pageKey(url);
            material = await this.pages.read(url, operation, config.network.maxDownloadBytes, options, source.pdf);
          } else ({ key, cursor } = this.cache.pageCursor(args.pageRef, cursor, config));
        } else {
          if (args.linkId !== undefined) throw new ReadError('invalid_input', '打开编号链接需提供原页 pageRef 和 linkId。');
          if (typeof args.url !== 'string') throw new ReadError('invalid_input', '提供需要读取的网页 URL 或 pageRef。');
          key = pageKey(args.url);
          if (!cursor) material = await this.pages.read(args.url, operation, config.network.maxDownloadBytes, options);
        }
      } else if (name === 'surfing_search_all') {
        material = await searchSites(searchQuery(args.query), args.sources, config.search, biliClient, operation);
        key = material.key;
      } else if (name === 'surfing_read_video' || name === 'surfing_read_bili') {
        const context: VideoCallContext = { config,
          open: <T>(url: string, op: ReadOperation) => this.pages.open<T>(url, op, config.reading.maxImageDimension),
          screenshot: (url, op, document) => this.pages.read(url, op, config.network.maxDownloadBytes,
            { mode: 'visual', page: 1, maxImageDimension: config.reading.maxImageDimension }, undefined, document) };
        const video = name === 'surfing_read_video' ? readVideo(args, context) : readBili(args, context);
        key = video.key;
        if (cursor) cursor = await this.batchCursor(cursor, key, config, operation, video.load);
        else material = await video.load(undefined, operation);
      } else {
        const query = searchQuery(args.query);
        key = 'search:' + query;
        if (cursor) cursor = await this.batchCursor(cursor,key,config,operation,
          (page, op) => biliClient.search(query,page,op));
        else material = await biliClient.search(query, 1, operation);
      }
      // A source that timed out already has its status line, so only the caller's cancel drops a surfing_search_all receipt.
      (name === 'surfing_search_all' ? caller : operation.signal).throwIfAborted();
      if (material) cursor = this.cache.put(material, config);
      const page = this.cache.read(cursor!, key, config);
      this.last = { status: page.failed ? 'response_limit' : 'ok', failed: !!page.failed,
        estimatedTokens: page.estimatedTokens, sourceTruncated: page.sourceTruncated };
      return { text: page.text, ...(page.blobs ? { blobs: page.blobs } : {}), ...(page.failed ? { failed: true as const } : {}) };
    } catch (error) {
      const failure = asReadError(error);
      const text = '[tool failed] ' + failure.message;
      this.last = { status: failure.kind, failed: true, estimatedTokens: estimateTokens(text), sourceTruncated: false };
      return { text, failed: true };
    } finally { operation?.close(); }
  }

  private async batchCursor(original: string, key: string, config: SurfingConfigSection, operation: ReadOperation,
    load: (position: number, operation: ReadOperation, source: string) => Promise<Material>): Promise<string> {
    while (true) {
      operation.signal.throwIfAborted();
      const next = this.cache.nextBatch(original,key,config);
      if (!next) return original;
      if (next.cursor) return next.cursor;
      let pending = this.pendingBatches.get(original);
      if (!pending) {
        const promise = (async()=>{
          const material = await load(next.position,operation,next.source);
          operation.signal.throwIfAborted();
          const created = this.cache.put(material,config);
          this.cache.rememberNextBatch(original,created);
          return created;
        })();
        pending = {promise,signal:operation.signal}; this.pendingBatches.set(original,pending);
        void promise.finally(()=>{
          if (this.pendingBatches.get(original)===pending) this.pendingBatches.delete(original);
        }).catch(()=>{});
      }
      try { return await waitWithSignal(pending.promise,operation.signal); }
      catch (error) {
        if (operation.signal.aborted || !pending.signal.aborted) throw error;
        if (this.pendingBatches.get(original)===pending) this.pendingBatches.delete(original);
      }
    }
  }

  private configState(): { values: Record<string, unknown>; keySet: boolean } {
    const paths = SURFING_CONFIG_GROUPS.flatMap(group => Object.keys(group.schema.properties));
    return { values: Object.fromEntries(paths.map(path => [path, configValue(this.ctx.cfg, path)])),
      keySet: !!this.ctx.secret(SURFING_MICROLINK_SECRET).trim() };
  }

  private saveConfig(path: unknown, value: unknown): void {
    const group = SURFING_CONFIG_GROUPS.find(candidate => typeof path === 'string' && Object.hasOwn(candidate.schema.properties, path));
    if (!group) throw new Error('未知配置项。');
    const key = path as string;
    const result = coerceGroupValues(group, { [key]: value });
    if ('error' in result) throw new Error(result.error);
    if (key === PROXY_RANGES_PATH) parseAddressRanges(result.values[key] as string);
    const [section, field] = key.split('.').slice(2);
    // The host updates cfg before writing the file, so a failed write must not leave the new value in memory.
    const values = (this.ctx.cfg as unknown as Record<string, Record<string, unknown>>)[section]!;
    const previous = values[field];
    try { this.ctx.persist({ [section]: { [field]: result.values[key] } }); }
    catch (error) { values[field] = previous; throw error; }
  }

  webUi(): WorldWebUiDecl {
    const override = join(this.ctx.botDir, 'prompts', 'worlds', 'surfing', 'ENV_PROMPT.md');
    return {
      label: '网上冲浪',
      lamps: [{ label: '最近读取', state: this.last ? (this.last.failed ? 'error' : 'online') : 'offline',
        hint: this.last?.status ?? '尚未读取' }],
      badges: [
        { label: '单次上限', value: this.ctx.cfg.reading.maxResponseEstimatedTokens + ' 估算 token' },
        { label: '最近返回', value: this.last ? this.last.estimatedTokens + ' 估算 token' : '尚未读取' },
        { label: '源材料', value: this.last ? (this.last.sourceTruncated ? '触及保留上限' : '未触及保留上限') : '尚未读取' },
        { label: '材料缓存', value: Math.ceil(this.cache.sizeBytes / 1024) + ' KiB' },
      ],
      panels: [{ id: 'config', title: '配置' }],
      invoke: async (panel, method, args) => {
        if (panel !== 'config') throw new Error('未知面板。');
        if (method === 'state') return this.configState();
        if (method === 'browserState') return this.browserInstaller.state();
        if (method === 'installBrowser') return this.browserInstaller.install();
        if (method === 'save') { this.saveConfig(args[0], args[1]); return this.configState(); }
        if (method === 'saveKey') {
          const [value] = args;
          if (typeof value !== 'string') throw new Error('密钥须为文本');
          const key = value.trim();
          if (/\s/.test(key)) throw new Error('密钥不能包含空白字符');
          if (key) this.ctx.storeSecret(SURFING_MICROLINK_SECRET, key);
          return this.configState();
        }
        throw new Error('未知操作。');
      },
      promptDocs: [{ key: 'worlds.surfing.envPrompt', title: '网上冲浪环境提示词', description: '网页、视频与学习工具的使用指导。',
        path: existsSync(override) ? override : ENV_PROMPT_FILE, deploymentPath: override, role: 'envPrompt',
        vars: [
          { name: 'surfing.maxResponseEstimatedTokens', description: '本次完整回执的估算 token 上限。' },
          { name: 'surfing.subtitleGroupSec', description: '新字幕快照的时间分组秒数。' },
        ] }],
    };
  }

  async start(_host: WorldHost): Promise<void> { this.lifecycle = new AbortController(); this.stopped = false; }
  async stop(): Promise<void> {
    this.stopped = true; this.lifecycle.abort(); this.cache.clear(); this.pendingBatches.clear();
    await this.pages.stop();
  }
}
