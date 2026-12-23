/** Cursors authenticate an immutable source snapshot and a position, never a page number. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SurfingConfigSection } from './config.ts';
import type { BlobInput } from 'cortico/core/types.ts';
import { ReadError } from './network.ts';

import type { VisualState } from './visual-page.ts';

export type RecordValue = Record<string, string | number | boolean>;
/** Link marker bounds use Unicode code points within the text unit. */
export interface LinkSpan { id: string; from: number; to: number }
export type Unit = { kind: 'text'; text: string; links?: LinkSpan[]; startSec?: number; endSec?: number; batchEnd?: boolean; hasReplies?: boolean }
  | { kind: 'part' | 'result'; value: RecordValue };
export interface TiebaPost { forum: string; title: string; summary: string; url: string }
/** Unseen posts of the fetched upstream page plus the position for the next one. */
export interface TiebaMore { id: string; query: string; posts: TiebaPost[]; page: number; hasMore: boolean }
export interface Material {
  kind: 'page' | 'bili' | 'search' | 'bili-info' | 'bili-comments' | 'site-search' | 'video'; key: string; source: string; title: string;
  scope: Record<string, string | number | boolean>;
  /** Header lines printed on every page in place of the lines derived from `kind`. They are not shortened. */
  header?: string[];
  units: Unit[];
  links?: Record<string, string>;
  sourceTruncated?: boolean; truncationReason?: string;
  nextBatch?: number;
  more?: TiebaMore;
  sentenceTimes?: Array<{ from: number; to: number }>;
  metadataTruncated?: string[];
  image?: { bytes: Uint8Array; mime: string; name: string; fallbackText: string };
  pdf?: Uint8Array;
  visual?: VisualState;
}
interface Snapshot { material: Material; size: number; expiresAtMs: number; nextBatchCursor?: string }
interface Position { id: string; unit: number; offset: number }
export interface PageResult {
  text: string; hasMore: boolean; sourceTruncated: boolean; estimatedTokens: number;
  nextCursor?: string; failed?: true;
  blobs?: BlobInput[];
}

/** Adapted from Cortico src/protocol/open-responses/tokens.ts, MIT, Phantivia. */
export function estimateTokens(text: string): number {
  let weighted = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    weighted += ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xff00 && code <= 0xffef)) ? 6 : 3;
  }
  return Math.ceil(weighted / 10);
}

const clip = (value: string, count: number) => [...value].slice(0, count).join('');
const line = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
function recordText(unit: Exclude<Unit, { kind: 'text' }>): string {
  const value = unit.value;
  return unit.kind === 'part' ? `P${value.page}：${line(value.title)}（cid: ${value.cid}）\n`
    : `${line(value.title)}\nBV: ${value.bvid}；UP主：${line(value.author)}；时长：${line(value.duration)}\n\n`;
}

function kindHeader(material: Material, pageRef: string): string[] {
  const scope = material.scope;
  const header = [material.kind === 'bili' ? `视频：${line(material.title)}`
    : material.kind === 'bili-info' ? `视频简介：${line(material.title)}`
    : material.kind === 'bili-comments' ? `视频评论：${line(material.title)}`
    : material.kind === 'search' ? `B站搜索：${line(scope.query)}（第${scope.page}页）`
    : material.kind === 'site-search' ? line(material.title) : `网页：${line(material.title)}`];
  if (material.kind === 'page' || (material.kind === 'site-search' && material.links)) header.push(pageRef);
  if (material.kind === 'bili') header.push(`P${scope.page}：${line(scope.part)}；UP主：${line(scope.author)}；${scope.isAi ? 'AI' : '人工'}字幕（${line(scope.language)}）`);
  if (material.kind === 'bili-info') header.push(`BV: ${scope.bvid}；UP主：${line(scope.author)}`);
  if (material.kind === 'bili-comments') header.push(`BV: ${scope.bvid}；${scope.root
    ? `#${scope.root} 的回复（第${scope.page}页）`
    : `${scope.sort === 'time' ? '最新' : '热门'}评论`}`);
  return header;
}

export class SnapshotCache {
  private readonly signingKey = randomBytes(32);
  private readonly snapshots = new Map<string, Snapshot>();
  private bytes = 0;
  constructor(private readonly now: () => number = Date.now) {}

  clear(): void { this.snapshots.clear(); this.bytes = 0; }
  get sizeBytes(): number { return this.bytes; }

  put(input: Material, config: SurfingConfigSection): string {
    this.trim(config.cache.maxBytes);
    const material = structuredClone(input);
    let remaining = config.reading.maxSourceChars;
    const units: Unit[] = [];
    const links: Record<string, string> = {};
    for (const unit of material.units) {
      const source = unit.kind === 'text' ? unit.text : JSON.stringify(unit.value);
      const chars = [...source];
      let taken = Math.min(chars.length, remaining);
      let linkChars = 0;
      const spans: LinkSpan[] = [];
      if (unit.kind === 'text') {
        for (const span of unit.links ?? []) {
          if (span.from >= taken) break;
          const url = material.links![span.id];
          const cost = links[span.id] ? 0 : [...url].length;
          if (span.to + linkChars + cost > remaining) { taken = span.from; break; }
          links[span.id] = url;
          linkChars += cost;
          taken = Math.min(chars.length, remaining - linkChars);
          spans.push(span);
        }
        if (taken) units.push({ ...unit, text: chars.slice(0, taken).join(''), links: spans.length ? spans : undefined });
      } else if (taken === chars.length) units.push(unit);
      if (taken < chars.length) {
        material.sourceTruncated = true;
        material.truncationReason = 'source_chars';
        break;
      }
      remaining -= taken + linkChars;
    }
    material.units = units;
    if (material.links) material.links = links;
    const metadataTruncated: string[] = [];
    if ([...material.title].length > 100) metadataTruncated.push('title');
    material.title = clip(material.title, 100);
    const scope = Object.entries(material.scope);
    if (scope.length > 20) metadataTruncated.push('scope');
    material.scope = Object.fromEntries(scope.slice(0,20).map(([key,value])=>{
      if (typeof value !== 'string') return [key,value];
      const limited = clip(value,key==='query'?240:120);
      if (limited !== value) metadataTruncated.push('scope.'+key);
      return [key,limited];
    }));
    if (metadataTruncated.length) material.metadataTruncated = metadataTruncated;
    const { image, pdf, ...textMaterial } = material;
    const size = Buffer.byteLength(JSON.stringify({ ...textMaterial, ...(image ? { image: { ...image, bytes: undefined } } : {}) }))
      + (image?.bytes.byteLength ?? 0) + (pdf?.byteLength ?? 0);
    if (size > config.cache.maxBytes) throw new ReadError('source_limit', '单份材料超出缓存上限，无法保存续读快照。');
    this.trim(config.cache.maxBytes - size);
    const id = randomBytes(12).toString('hex');
    this.snapshots.set(id, {
      material, size, expiresAtMs: this.now() + config.cache.ttlMs,
    });
    this.bytes += size;
    return this.encode({ id, unit: 0, offset: 0 });
  }

  read(cursor: string, expectedKey: string, config: SurfingConfigSection): PageResult {
    this.trim(config.cache.maxBytes);
    const start = this.decode(cursor);
    const snapshot = this.snapshots.get(start.id);
    if (!snapshot) throw new ReadError('cursor_expired', '续读快照已到期或被释放，请重新读取。');
    if (snapshot.material.key !== expectedKey) throw new ReadError('cursor_mismatch', '游标与本次工具、目标或分P不匹配，请沿用原调用参数。');
    this.snapshots.delete(start.id);
    this.snapshots.set(start.id, snapshot);
    const { material } = snapshot;
    const scope = material.scope;
    const pageRef = `pageRef: ${this.encode({ id: start.id, unit: 0, offset: 0 })}`;
    const header = material.header ? [...material.header] : kindHeader(material, pageRef);
    if (scope.kind === 'web-section') header.push(`章节：${line(scope.anchor)}`);
    if (scope.extraction === 'screenshot') header.push(`网页截图：第 ${scope.page}/${scope.pages} 屏（当前已加载）；纵向位置 ${scope.y} 像素；每次指定 page 会重新加载网页。`);
    if (scope.loading) header.push(scope.extraction === 'screenshot' ? '页面仍在加载，截图可能不完整。' : '页面仍在加载，正文可能不完整。');
    if (scope.kind === 'pdf') header.push(`PDF：第 ${scope.page}/${scope.pages} 页。`);
    if (scope.extraction === 'screenshot' || scope.kind === 'pdf')
      header.push('查看其他页：沿用 pageRef，传 page 页码；文字续读仍使用 cursor。');
    if (material.visual?.buttons.length) header.push('点击本屏按钮：沿用 pageRef，传 buttonId（如 B1）。');
    if (material.image) header.push('本次附带一张图片；供应商需启用图像输入。');
    const notices: string[] = [];
    if (material.metadataTruncated?.some(name => ['title', 'scope.part', 'scope.author', 'scope.query'].includes(name)))
      notices.push('标题信息已截短。');
    if (material.sourceTruncated) notices.push(material.truncationReason === 'rendering_unavailable'
      ? `仅取得静态网页文本，渲染未完成：${line(scope.renderingReason)}。`
      : '材料触及保留上限，剩余内容未保留。');
    let content = material.kind === 'search' && !material.units.length && !material.sourceTruncated ? '未找到匹配的视频。' : '';
    if (material.kind === 'bili-comments' && !material.units.length && !material.sourceTruncated)
      content = '本次未取得可读取的评论。';
    let failure: string | undefined;
    let showReplies = false;
    const current = { ...start };
    const hasMore = () => current.unit < material.units.length
      || (material.kind !== 'site-search' && material.nextBatch !== undefined && !material.sourceTruncated);
    const finish = () => {
      const footer = [...notices];
      if (showReplies) footer.push('可读取：\n- 楼中楼（文字）：surfing_read_video，mode: comments，replyTo 填主评论 # 后的数字字符串，不传 sort');
      if (hasMore()) {
        if (material.kind === 'site-search' && !material.links) footer.push(pageRef);
        footer.push(`续读 cursor: ${this.encode(current)}`);
      } else if (scope.kind === 'video-comments' && scope.incomplete) {
        footer.push('读取状态：匿名页面未加载更多评论。');
      }
      const title = failure ? '[tool failed] ' + failure : header.join('\n');
      return (title ? title + '\n\n' : '') + content + (footer.length ? '\n\n' + footer.join('\n') : '');
    };
    const cap = config.reading.maxResponseEstimatedTokens;
    const comments = material.kind === 'bili-comments' || scope.kind === 'video-comments';
    if (estimateTokens(finish()) > cap) throw new ReadError('source_limit', '来源信息超过返回上限，无法生成完整回执。');
    while (current.unit < material.units.length) {
      const unit = material.units[current.unit];
      if (unit.kind !== 'text') {
        const previous = content;
        content += recordText(unit);
        current.unit++;
        if (estimateTokens(finish()) > cap) {
          content = previous; current.unit--;
          if (current.unit === start.unit && current.offset === start.offset) {
            failure = '单条记录超出返回上限；提高配置后用此游标继续。';
          }
          break;
        }
        continue;
      }
      const chars = [...unit.text];
      if (!chars.length) { current.unit++; current.offset = 0; continue; }
      const previous = content;
      const previousOffset = current.offset;
      const previousUnit = current.unit;
      // Completing the last comment may also remove the cursor from the receipt.
      if (comments) {
        const previousHint = showReplies;
        if (unit.hasReplies && !previousOffset) showReplies = true;
        content += chars.slice(previousOffset).join('');
        current.unit++;
        current.offset = 0;
        if (estimateTokens(finish()) <= cap) {
          if (unit.batchEnd) break;
          continue;
        }
        content = previous;
        current.unit = previousUnit;
        current.offset = previousOffset;
        if (previous) {
          showReplies = previousHint;
          break;
        }
        // Only a comment too long for an empty page needs a character offset.
      }
      let low = 0, high = Math.min(chars.length - previousOffset, cap * 4);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        content = previous + chars.slice(previousOffset, previousOffset + middle).join('');
        current.offset = previousOffset + middle;
        if (current.offset === chars.length) { current.unit++; current.offset = 0; }
        if (estimateTokens(finish()) <= cap) low = middle; else high = middle - 1;
        current.unit = previousUnit;
        current.offset = previousOffset;
      }
      let taken = low;
      if (previousOffset + taken < chars.length) {
        const text = chars.slice(previousOffset, previousOffset + taken).join('');
        const boundary = text.lastIndexOf('\n\n');
        if (boundary >= 0) {
          const length = [...text.slice(0, boundary + 2)].length;
          if (length >= taken * 0.8) taken = length;
        }
      }
      const splitLink = unit.links?.find(span => previousOffset + taken > span.from && previousOffset + taken < span.to);
      if (splitLink) taken = splitLink.from - previousOffset;
      content = previous + chars.slice(previousOffset, previousOffset + taken).join('');
      current.offset = previousOffset + taken;
      if (!taken) {
        if (current.unit === start.unit && current.offset === start.offset) {
          failure = '返回上限不足以容纳正文；提高配置后用此游标继续。';
        }
      }
      if (current.offset === chars.length) {
        current.unit++;
        current.offset = 0;
        if (unit.batchEnd) break;
      } else break;
    }
    const text = finish();
    if (estimateTokens(text) > cap) throw new ReadError('source_limit', '返回信息超过配置上限。');
    return { text, hasMore: hasMore(), ...(hasMore() ? { nextCursor: this.encode(current) } : {}),
      ...(material.image && !failure ? { blobs: [material.image] } : {}),
      sourceTruncated: material.sourceTruncated ?? false, estimatedTokens: estimateTokens(text), ...(failure ? { failed: true } : {}) };
  }

  pageCursor(pageRef: string, cursor: string | undefined, config: SurfingConfigSection): { key: string; cursor: string } {
    const { id, snapshot } = this.pageSnapshot(pageRef, config);
    if (cursor && this.decode(cursor).id !== id)
      throw new ReadError('cursor_mismatch', '游标与网页引用不匹配，请使用该页回执中的 pageRef。');
    return { key: snapshot.material.key, cursor: cursor ?? pageRef };
  }

  source(pageRef: string, config: SurfingConfigSection): { url: string; pdf?: Uint8Array; visual?: VisualState } {
    const { material } = this.pageSnapshot(pageRef, config).snapshot;
    if (material.kind !== 'page') throw new ReadError('invalid_input', '搜索回执需用 linkId 打开具体链接后再选择阅读模式。');
    return { url: material.source, pdf: material.pdf, visual: material.visual };
  }

  link(pageRef: string, linkId: string, config: SurfingConfigSection): string | { more: TiebaMore; key: string; cursor: string } {
    const { id, snapshot: { material } } = this.pageSnapshot(pageRef, config);
    if (material.more?.id === linkId)
      return { more: material.more, key: material.key, cursor: this.encode({ id, unit: material.units.length, offset: 0 }) };
    const url = material.links?.[linkId];
    if (!url) throw new ReadError('invalid_input', '该快照没有此链接编号，请使用回执中的编号。');
    return url;
  }

  private pageSnapshot(pageRef: string, config: SurfingConfigSection): { id: string; snapshot: Snapshot } {
    this.trim(config.cache.maxBytes);
    const position = this.decode(pageRef);
    const snapshot = this.snapshots.get(position.id);
    if (!snapshot) throw new ReadError('cursor_expired', '引用已到期或被释放，请重新读取或搜索。');
    if (position.unit !== 0 || position.offset !== 0 || !['page', 'site-search'].includes(snapshot.material.kind))
      throw new ReadError('cursor_mismatch', '需要网页或搜索回执中的 pageRef。');
    this.snapshots.delete(position.id);
    this.snapshots.set(position.id, snapshot);
    return { id: position.id, snapshot };
  }

  nextBatch(cursor: string, expectedKey: string, config: SurfingConfigSection): { position: number; cursor?: string; source: string } | undefined {
    this.trim(config.cache.maxBytes);
    const position = this.decode(cursor);
    const snapshot = this.snapshots.get(position.id);
    if (!snapshot) throw new ReadError('cursor_expired', '续读快照已到期或被释放，请重新读取。');
    if (snapshot.material.key !== expectedKey) throw new ReadError('cursor_mismatch', '游标与本次工具、目标或分P不匹配，请沿用原调用参数。');
    if (position.unit === snapshot.material.units.length && snapshot.material.nextBatch !== undefined && !snapshot.material.sourceTruncated) {
      if (snapshot.nextBatchCursor) {
        const child = this.decode(snapshot.nextBatchCursor);
        if (!this.snapshots.has(child.id)) throw new ReadError('cursor_expired', '后续快照已释放，请重新读取。');
      }
      return { position: snapshot.material.nextBatch, cursor: snapshot.nextBatchCursor, source: snapshot.material.source };
    }
    return undefined;
  }

  rememberNextBatch(cursor: string, nextCursor: string): void {
    const position = this.decode(cursor);
    const snapshot = this.snapshots.get(position.id);
    if (snapshot) snapshot.nextBatchCursor = nextCursor;
  }

  private trim(maxBytes: number): void {
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expiresAtMs <= this.now()) { this.bytes -= snapshot.size; this.snapshots.delete(id); }
    }
    while (this.bytes > maxBytes && this.snapshots.size) {
      const [id, snapshot] = this.snapshots.entries().next().value!;
      this.bytes -= snapshot.size; this.snapshots.delete(id);
    }
  }

  private encode(position: Position): string {
    const value = Buffer.from(`${position.id}:${position.unit}:${position.offset}`).toString('base64url');
    return value + '.' + createHmac('sha256', this.signingKey).update(value).digest().subarray(0, 12).toString('base64url');
  }

  private decode(cursor: string): Position {
    if (typeof cursor !== 'string' || cursor.length > 256) throw new ReadError('cursor_expired', '无效的网页引用或续读游标。');
    const [value, signature] = cursor.split('.');
    const expected = createHmac('sha256', this.signingKey).update(value ?? '').digest().subarray(0, 12);
    const actual = Buffer.from(signature ?? '', 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new ReadError('cursor_expired', '无效或其他实例的网页引用或续读游标。');
    const [id, unit, offset] = Buffer.from(value, 'base64url').toString().split(':');
    return { id, unit: Number(unit), offset: Number(offset) };
  }
}
