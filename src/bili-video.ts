import { biliClient, biliCommentsKey, biliKey, biliMatch, biliVideoHosts, matchBiliId, matchBiliUrl,
  type BiliCommentsInput, type BiliInput } from './bili.ts';
import { ReadError, type ReadOperation } from './network.ts';
import type { VideoSource } from './video.ts';
import type { VideoCall, VideoCallContext } from './video-read.ts';

export const biliVideo: VideoSource = {
  site: 'B站',
  shortLinks: { hosts: ['b23.tv'], targets: biliVideoHosts },
  match: matchBiliUrl,
  matchId: matchBiliId,
  overview: (target, operation) => biliClient.overview({ url: biliMatch(target.id).url }, operation),
  texts: {
    subtitles: { options: ['part'], read: (target, options, _position, { operation, config }) =>
      biliClient.read({ url: biliMatch(target.id, options.part).url }, operation, config.bili.subtitleGroupSec, config.bili) },
    comments: { options: ['sort', 'replyTo'], read: (target, options, position, { operation }) => {
      if (options.replyTo && options.sort) throw new ReadError('invalid_input', '读取楼中楼时不指定 sort。');
      return readComments({ url: biliMatch(target.id).url, sort: options.sort, root: options.replyTo }, position, operation);
    } },
  },
};

function readComments(input: BiliCommentsInput, position: number | undefined, operation: ReadOperation) {
  return biliClient.readComments(input, position ?? (input.root ? 1 : 0), operation);
}

/** `surfing_read_bili`: subtitles (default), info or comments of a video given by BV, aid or link. */
export function readBili(args: Record<string, unknown>, { config }: VideoCallContext): VideoCall {
  const mode = args.mode ?? 'subtitles';
  if (mode !== 'comments' && (args.sort !== undefined || args.root !== undefined))
    throw new ReadError('invalid_input', 'sort 和 root 只用于评论。');
  const input: BiliInput = { bvid: args.bvid as string | undefined, aid: args.aid as number | undefined,
    cid: mode === 'subtitles' ? args.cid as number | undefined : undefined, url: args.url as string | undefined };
  if (mode === 'subtitles')
    return { key: biliKey(input), load: (_position, operation) => biliClient.read(input, operation, config.bili.subtitleGroupSec, config.bili) };
  if (mode === 'info') return { key: 'info:' + biliKey(input), load: (_position, operation) => biliClient.readInfo(input, operation) };
  if (mode !== 'comments') throw new ReadError('invalid_input', 'mode 为 subtitles、info 或 comments。');
  const comments: BiliCommentsInput = { ...input, sort: args.sort as BiliCommentsInput['sort'], root: args.root as string | undefined };
  return { key: biliCommentsKey(comments), load: (position, operation) => readComments(comments, position, operation) };
}
