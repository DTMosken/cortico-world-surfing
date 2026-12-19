import { parse, type AnyNode, type Expression } from 'acorn';
import { JSDOM } from 'jsdom';
import { ReadError, asReadError, type ReadOperation } from './network.ts';

export const BILI_SEARCH_PAGE = 'https://search.bilibili.com/video';

function invalidPage(): never {
  throw new ReadError('protocol_error', '无法解析 B站公开搜索页的视频列表或页码。');
}

function field(node: AnyNode | null | undefined, name: string): Expression | undefined {
  if (node?.type !== 'ObjectExpression') return;
  for (const prop of node.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.kind !== 'init') continue;
    const key = prop.key;
    if ((key.type === 'Identifier' && key.name === name) || (key.type === 'Literal' && key.value === name)) return prop.value;
  }
}

// The page stores repeated values as arguments to a function returning the initial state.
// Read only literal fields and their parameter references, without executing the script.
function searchState(script: string) {
  let statement;
  try { statement = parse(script, { ecmaVersion: 'latest' }).body[0]; }
  catch { invalidPage(); }
  if (statement?.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') invalidPage();
  const call = statement.expression.right;
  if (call.type !== 'CallExpression' || call.callee.type !== 'FunctionExpression') invalidPage();
  const fn = call.callee;
  const returned = fn.body.body[0];
  if (returned?.type !== 'ReturnStatement') invalidPage();
  const values = new Map<string, unknown>();
  fn.params.forEach((param, i) => {
    const arg = call.arguments[i];
    if (param.type === 'Identifier' && arg?.type === 'Literal') values.set(param.name, arg.value);
  });
  const value = (node: AnyNode | null | undefined, name: string) => {
    const expr = field(node, name);
    if (expr?.type === 'Literal') return expr.value;
    if (expr?.type === 'Identifier') return values.get(expr.name);
  };
  const data = field(field(returned.argument, 'searchResponse'), 'searchAllResponse');
  const groups = field(data, 'result');
  const numPages = value(data, 'numPages');
  if (groups?.type !== 'ArrayExpression' || typeof numPages !== 'number' || !Number.isSafeInteger(numPages) || numPages < 0)
    invalidPage();
  const video = groups.elements.find(group => value(group, 'result_type') === 'video');
  const entries = field(video, 'data');
  const page = value(data, 'page');
  if (!video && value(data, 'numResults') === 0) return { page, numPages, result: [] };
  if (entries?.type !== 'ArrayExpression') invalidPage();
  const result = entries.elements.map(entry => ({
    type: value(entry, 'type'), bvid: value(entry, 'bvid'), aid: value(entry, 'aid'),
    title: value(entry, 'title'), author: value(entry, 'author'), duration: value(entry, 'duration'),
  }));
  return { page, numPages, result };
}

async function loadPage(query: string, page: number, operation: ReadOperation) {
  const params = new URLSearchParams({ keyword: query, page: String(page) });
  const response = await operation.get(`${BILI_SEARCH_PAGE}?${params}`, { allowHost: host => host === 'search.bilibili.com' });
  if (response.status !== 200)
    throw new ReadError('access_denied', `B站公开搜索页访问失败（HTTP ${response.status}）。请稍后重试。`);
  const html = JSDOM.fragment(response.body.toString('utf8'));
  const script = Array.from(html.querySelectorAll('script'), node => node.textContent ?? '')
    .find(text => /^\s*window\.__pinia\s*=/.test(text));
  if (!script) throw new ReadError('content_unavailable', 'B站公开搜索页未提供搜索数据。请稍后重试。');
  const data = searchState(script);
  if (data.page !== page) throw new ReadError('protocol_error', 'B站公开搜索页返回的页码与请求不符，请重新搜索。');
  return data;
}

export async function readSearchPage(query: string, page: number, operation: ReadOperation) {
  try { return await loadPage(query, page, operation); }
  catch (error) {
    if (page !== 1 || operation.signal.aborted) throw error;
    const failure = asReadError(error);
    throw new ReadError(failure.kind, 'B站搜索接口要求验证。' + failure.message);
  }
}
