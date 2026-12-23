import { requestHeaders, type GetOptions, type PublicResponse, type ReadOperation } from '../src/network.ts';

export function receipt(text: string) {
  const start = text.indexOf('\n\n');
  const footer = /\n\n(?=(?:可读取：\n- 楼中楼（文字）|标题信息已截短|仅取得静态网页文本|材料触及保留上限|pageRef:|续读 cursor:))/.exec(text.slice(start + 2));
  const content = text.slice(start + 2, footer ? start + 2 + footer.index : undefined);
  return { text, content, pageRef: /^pageRef: ([\w.-]+)$/m.exec(text)?.[1], nextCursor: /续读 cursor: ([\w.-]+)$/.exec(text)?.[1] };
}

function field(number: number, input: string | Uint8Array): Buffer {
  const value = typeof input === 'string' ? Buffer.from(input) : Buffer.from(input); const length: number[] = [];
  let size = value.length;
  do { length.push((size & 127) | (size > 127 ? 128 : 0)); size >>>= 7; } while (size);
  return Buffer.concat([Buffer.from([number * 8 + 2, ...length]), value]);
}

export class PlatformFixture implements ReadOperation {
  readonly signal = new AbortController().signal;
  downloadedBytes = 0;
  nativeRequests = 0;
  emptyResponses = 0;
  manual = false;
  nativeJson?: unknown;
  viewJson?: unknown;
  searchJson?: unknown;
  searchPages: number[] = [];
  requests = 0;
  offline = false;
  subtitleTail = '末尾结论。';
  emptySubtitleBodies = 0;
  subtitleRequests = 0;
  nativeStatus = 200;
  nativeAtMs: number[] = [];
  description = '简介第一行。\n简介第二行。';
  commentRequests: Array<{ position: number; sort: string; root: string | null }> = [];
  commentsJson?: unknown;
  commentBody = '评论原文。';
  /** Number of requests sent before `useVisualLimit`, when it was called. */
  visualFrom?: number;
  close() {}
  useVisualLimit() { this.visualFrom ??= this.requests; }
  accountBytes(bytes: number) { this.downloadedBytes += bytes; }
  async connect(): Promise<never> { throw new Error('fixture network offline'); }
  async postJson(_url: string, _payload: unknown, _allowHost: (hostname: string) => boolean): Promise<PublicResponse> { throw new Error('fixture network offline'); }
  async get(url: string, options: GetOptions = {}) {
    this.requests++;
    if (this.offline) throw new Error('fixture network offline');
    const target = new URL(url); let body: unknown;
    const headers = requestHeaders(options);
    if (headers.cookie || headers.authorization) throw new Error('anonymous request carried credentials');
    if (target.hostname === 'b23.tv') return {url:'https://www.bilibili.com/video/BV1aa411a7aa/?p=2',status:200,headers:{},body:Buffer.alloc(0)};
    if (target.pathname.endsWith('/nav')) body = { code: -101, data: { isLogin: false,
      wbi_img: { img_url: 'https://example.org/'+'a'.repeat(32)+'.png', sub_url: 'https://example.org/'+'b'.repeat(32)+'.png' } } };
    else if (target.pathname.endsWith('/wbi/view')) body = this.viewJson ?? { code: 0, data: { bvid: 'BV1aa411a7aa', aid: 100, title: '竞赛介绍',
      desc: this.description, owner: { name: '作者' }, duration: 120, pages: [{ cid: 200, page: 1, part: '介绍', duration: 90 }, { cid: 201, page: 2, part: '附录', duration: 30 }] } };
    else if (['/x/v2/reply/main', '/x/v2/reply/wbi/main', '/x/v2/reply/reply'].includes(target.pathname)) {
      const root = target.searchParams.get('root');
      const position = Number(target.searchParams.get(root ? 'pn' : 'next'));
      const sort = target.searchParams.get('mode') ?? 'thread';
      this.commentRequests.push({ position, sort, root });
      const comment = (rpid: string, message: string) => ({ rpid_str: rpid, ctime: 1700000000, like: 12, rcount: 2,
        member: { uname: '读者' }, content: { message }, replies: null });
      const pinned = comment('9007199254740993', '置顶原文。');
      body = target.pathname.endsWith('/reply/main') || (!root && !target.searchParams.has('w_rid'))
        ? { code: -352 } : this.commentsJson ?? { code: 0, data: root ? {
        page: { num: position, size: 1, count: 2 }, root: pinned,
        replies: [comment(String(300 + position), `楼中楼第${position}页。`)],
      } : {
        cursor: { next: 7, is_end: position === 7, mode: Number(sort) },
        top_replies: position === 0 ? [pinned] : [], top: { upper: position === 0 ? pinned : null },
        replies: [{ ...comment(String(200 + position), position === 0 ? this.commentBody : '后续评论。'),
          replies: position === 0 ? [comment('301', '楼中楼预览。')] : null }],
      } };
    }
    else if (target.pathname.endsWith('/subtitle/web/view')) {
      this.nativeRequests++;
      this.nativeAtMs.push(Date.now());
      if (this.nativeJson !== undefined) body = this.nativeJson;
      else {
        const track = Buffer.concat([field(3,this.manual?'zh-Hans':'ai-zh'), field(4,'中文'),
          field(5,'https://aisubtitle.hdslb.com/'+target.searchParams.get('oid')+'.json')]);
        return { url, status:this.nativeStatus, headers:{}, body:field(1,this.nativeRequests<=this.emptyResponses ? Buffer.alloc(0) : field(3,track)) };
      }
    } else if (target.hostname === 'aisubtitle.hdslb.com') {
      body = {body: ++this.subtitleRequests <= this.emptySubtitleBodies ? [] : [
      {from:0,to:1,content:target.pathname==='/200.json'?'开头。':'附录说明。'}, {from:31,to:32,content:this.subtitleTail},
    ]}; }
    else if (target.pathname.endsWith('/search/type')) {
      const page = Number(target.searchParams.get('page')); this.searchPages.push(page);
      body = this.searchJson ?? {code:0,data:{numPages:2,result:[{bvid:'BV1aa411a7aa',aid:100,title:`第${page}页 <em>比赛</em> &amp; 说明`,author:'作者',duration:'1:30'}]}};
    } else throw new Error('unexpected fixture request');
    return {url,status:200,headers:{},body:Buffer.from(JSON.stringify(body))};
  }
}
