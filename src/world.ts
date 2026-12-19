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

const cursor = { type: 'string', maxLength: 256, description: '回执末尾的续读游标。' };
const videoTarget = {
  bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{10}$', description: '视频 BV号。' },
  aid: { type: 'integer', minimum: 1, description: 'B站稿件数字 ID。' },
  url: { type: 'string', maxLength: 8192, description: 'B站视频链接或 b23.tv 短链。' },
};
export const SURFING_TOOL_DECLS: ToolSpec[] = [
  {
    name: 'surfing_read_page', tags: ['read'], description: '读取公开网页、图片直链或 PDF。初读传 url，后续用 pageRef。'
      + `${videoSites.join('、')}的视频链接在 auto 和 text 下返回概览。`
      + '截图和 PDF 需本机 Headless Shell。截图前自动移除识别出的登录框和操作提示。翻屏或操作会重载网页，PDF 翻页复用原件。',
    parameters: { type: 'object', additionalProperties: false, oneOf: [
      ...['url','pageRef'].map(key => ({ required: [key], not: { anyOf: ['linkId','buttonId','overlayId'].map(k => ({ required: [k] })) } })),
      { required: ['pageRef', 'buttonId'], not: { anyOf: ['url','linkId','cursor','page','overlayId'].map(key => ({ required: [key] })) } },
      { required: ['pageRef', 'overlayId'], not: { anyOf: ['url','linkId','cursor','page','buttonId'].map(key => ({ required: [key] })) } },
      { required: ['pageRef', 'linkId'], not: { anyOf: ['url','cursor','buttonId','overlayId'].map(key => ({ required: [key] })) } },
    ], properties: {
      url: { type: 'string', maxLength: 8192, description: '公开域名的 HTTP(S) 网址。' },
      pageRef: { type: 'string', maxLength: 256, description: '网页、搜索或评论截图回执中的引用。打开链接用原页引用，续读用目标页引用。' },
      linkId: { type: 'string', pattern: '^L[1-9][0-9]*$', description: '打开编号链接或更多贴吧结果，如 L1。' }, cursor,
      buttonId: { type: 'string', pattern: '^B[1-9][0-9]*$', description: '点击截图按钮，如 B1，返回新截图。' },
      overlayId: { type: 'string', pattern: '^O[1-9][0-9]*$', description: '移除待定遮挡层，如 O1，返回新截图。' },
      mode: { type: 'string', enum: ['auto', 'text', 'visual'], description: 'auto（默认）优先正文，无正文时尝试截图。visual 看截图或 PDF 页，text 只读文字。续读、点击或移除时忽略。' },
      page: { type: 'integer', minimum: 1, description: 'PDF 页码或网页屏号，从 1 开始。未传 mode 时用 visual。与 cursor 互斥。' },
    } },
  },
  {
    name: 'surfing_read_bili', tags: ['read'], description: '匿名读取 B站视频。提供 bvid、aid 或 url。已知 aid 或需查分P的 cid 时用此工具。沿用原参数加 cursor 续读。',
    parameters: { type: 'object', additionalProperties: false, anyOf: [{ required: ['bvid'] }, { required: ['aid'] }, { required: ['url'] }],
      properties: {
      ...videoTarget,
      mode: { type: 'string', enum: ['subtitles', 'info', 'comments'], description: 'subtitles 人工或 AI 字幕（默认），info 标题、简介、UP主和分P目录（含 cid），comments 评论（含 rpid、置顶和回复预览）。' },
      cid: { type: 'integer', minimum: 1, description: '仅字幕选分P，默认用链接中的 p 或第1P。' },
      sort: { type: 'string', enum: ['hot', 'time'], description: '仅 comments，hot 热门（默认），time 最新。传 root 时忽略。' },
      root: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: '仅 comments，填根评论的 rpid 字符串读回复。' },
      cursor,
    } },
  },
  {
    name: 'surfing_search_bili', tags: ['read'], description: '按关键词搜 B站视频，返回标题、BV 号、UP主和时长。沿用 query 加 cursor 翻页。',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 240 }, cursor,
    } },
  },
  {
    name: 'surfing_search_all', tags: ['read'],
    description: '查指定站点的摘要和缩写释义，不含通用网页搜索。用回执中的 pageRef 和 linkId 调 surfing_read_page 打开 [L#] 或更多贴吧结果。',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 240 },
      sources: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: [...SITE_SOURCES] }, description: 'bili B站、tieba 贴吧、moegirl 萌娘百科、baike 百度百科、nbnhhsh 字母数字缩写。默认查已启用的来源。' },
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
      video: { type: 'string', maxLength: 8192, description: `视频页或分享短链，${idSites.join('、')}也可给视频 ID。视频文件直链用 frames。` },
      mode: videoModeParameter,
      startSec: { type: 'number', minimum: 0, description: '仅 frames，起始秒数，默认 0。' },
      endSec: { type: 'number', exclusiveMinimum: 0, description: '仅 frames，结束秒数，须大于起点，默认到片尾。' },
      count: { type: 'integer', minimum: 1, maximum: 8, description: '仅 frames，将所选范围等分为 count 段，各取中点，默认 6 帧。' },
      timesSec: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'number', minimum: 0 },
        description: '仅 frames，严格递增的秒数。看单帧用 [12.5]，对比用 [3, 12.5, 18]。与 startSec、endSec、count 互斥。' },
      part: { type: 'integer', minimum: 1, description: `仅${textSites('subtitles', 'part').join('、')}字幕，分P从 1 开始，默认用链接中的 p 或第1P。` },
      sort: { type: 'string', enum: ['hot', 'time'], description: `仅${textSites('comments', 'sort').join('、')}评论，hot 热门（默认），time 最新。与 replyTo 互斥。` },
      replyTo: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: `仅${textSites('comments', 'replyTo').join('、')}评论，填根评论 ID 字符串读回复。` },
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
        const { buttonId, overlayId } = args;
        if (overlayId !== undefined && (typeof overlayId !== 'string' || !/^O[1-9][0-9]*$/.test(overlayId) ||
          typeof args.pageRef !== 'string' || ['url','linkId','page','cursor','buttonId'].some(key => args[key] !== undefined)))
          throw new ReadError('invalid_input', '移除遮挡层使用截图的 pageRef 和 overlayId，不能同时传 url、linkId、page、cursor 或 buttonId。');
        if (buttonId !== undefined && (typeof buttonId !== 'string' || !/^B[1-9][0-9]*$/.test(buttonId) ||
          typeof args.pageRef !== 'string' || ['url','linkId','page','cursor'].some(key => args[key] !== undefined)))
          throw new ReadError('invalid_input', '点击按钮使用截图的 pageRef 和 buttonId，不能同时传 url、linkId、page 或 cursor。');
        const mode = buttonId || overlayId ? 'visual' : cursor !== undefined ? 'auto' : args.mode ?? (args.page === undefined ? 'auto' : 'visual');
        if (mode !== 'auto' && mode !== 'text' && mode !== 'visual') throw new ReadError('invalid_input', 'mode 为 auto、text 或 visual。');
        const number = args.page ?? 1;
        if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
          throw new ReadError('invalid_input', 'page 必须是从 1 开始的整数。');
        if (cursor !== undefined && args.page !== undefined)
          throw new ReadError('invalid_input', 'cursor 续读当前内容，切换页码时请省略 cursor。');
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
          } else if (cursor === undefined && (args.mode !== undefined || args.page !== undefined || buttonId || overlayId)) {
            const source = this.cache.source(args.pageRef, config);
            const visual = mode === 'visual' ? source.visual : undefined;
            const url = visual?.entry ?? source.url;
            options.steps = visual?.steps;
            if (typeof buttonId === 'string') {
              const button = visual?.buttons[Number(buttonId.slice(1)) - 1];
              if (!visual || !button) throw new ReadError('invalid_input', '截图中没有该按钮编号。');
              options.steps = [...visual.steps, {page: visual.page, current: visual.current, button}];
              options.afterClick = true;
            } else if (typeof overlayId === 'string') {
              const overlay = visual?.overlays[Number(overlayId.slice(1)) - 1];
              if (!visual || !overlay) throw new ReadError('invalid_input', '截图中没有该遮挡层编号。');
              options.steps = [...visual.steps, {page: visual.page, current: visual.current, overlay}];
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
        if (cursor) cursor = await this.batchCursor(cursor, key, config, operation,
          (page, op, source) => biliClient.search(query, page, op, source));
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
