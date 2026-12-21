import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { GoogleSuite } from './google-more.js';
import type { toolResult as sharedToolResult } from './sessions.js';

export const MORE_GOOGLE_NAMES = ['youtube_search', 'youtube_video', 'youtube_comments', 'youtube_playlists', 'youtube_playlist_create', 'youtube_playlist_add', 'youtube_playlist_remove', 'photos_pick', 'photos_pick_status', 'photos_pick_download', 'photos_pick_cancel', 'photos_upload', 'photos_albums'];
type Result = ReturnType<typeof sharedToolResult>;

const video = z.string().min(11).max(500), session = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** YouTube and Google Photos tools; run() maps GoogleError to an owner-readable tool error. */
export function moreGoogleTools(s: GoogleSuite, root: string, run: (work: () => Promise<unknown>) => Result) {
  const read = { annotations: { readOnlyHint: true, openWorldHint: true } }, write = { annotations: { destructiveHint: false, openWorldHint: true } }, destructive = { annotations: { destructiveHint: true, openWorldHint: true } };
  return [
    tool('youtube_search', 'Search YouTube. Returns id, title, channel, publishedAt and url. type: video (default), channel or playlist.', { query: z.string().min(1).max(500), max: z.number().int().min(1).max(25).default(10), type: z.enum(['video', 'channel', 'playlist']).default('video') }, a => run(() => s.youtubeSearch(a.query, a.max, a.type)), read),
    tool('youtube_video', 'Details of one YouTube video (ID or link): title, channel, description (capped), duration, view/like/comment counts, publishedAt and tags.', { video }, a => run(() => s.youtubeVideo(a.video)), read),
    tool('youtube_comments', 'Top-level comments of a YouTube video (ID or link): author, text (capped), likes, replies and publishedAt. order relevance (default) or time.', { video, max: z.number().int().min(1).max(50).default(20), order: z.enum(['relevance', 'time']).default('relevance') }, a => run(() => s.youtubeComments(a.video, a.max, a.order)), read),
    tool('youtube_playlists', 'List the owner\'s own YouTube playlists: id, title, itemCount, privacy and url.', { max: z.number().int().min(1).max(50).default(50) }, a => run(() => s.youtubePlaylists(a.max)), read),
    tool('youtube_playlist_create', 'Create a YouTube playlist on the owner\'s channel. privacy private (default) is created directly; public or unlisted is staged until the owner taps Approve.', { title: z.string().min(1).max(150), description: z.string().max(5000).optional(), privacy: z.enum(['private', 'unlisted', 'public']).default('private') }, a => run(() => s.youtubePlaylistCreate(a)), write),
    tool('youtube_playlist_add', 'Add a video (ID or link) to one of the owner\'s playlists (ID or link with list=). A private playlist is changed directly and returns the playlistItemId (undo with youtube_playlist_remove); a public or unlisted playlist is staged until the owner taps Approve.', { playlist_id: z.string().min(2).max(500), video }, a => run(() => s.youtubePlaylistAdd(a.playlist_id, a.video)), write),
    tool('youtube_playlist_remove', 'Stage removing an item (playlistItemId) from a YouTube playlist; happens only after the owner taps Approve.', { playlist_item_id: z.string().regex(/^[A-Za-z0-9_.=-]{1,300}$/) }, a => run(() => s.youtubePlaylistRemove(a.playlist_item_id)), destructive),
    tool('photos_pick', 'Start a Google Photos picker session: the owner gets a button that opens Google Photos, picks photos/videos and taps Done. Only picked items can be downloaded (Google no longer lets apps read the whole library). Then photos_pick_status / photos_pick_download; photos_pick_cancel stops it.', { max_items: z.number().int().min(1).max(2000).optional() }, a => run(() => s.photosPick(a.max_items)), write),
    tool('photos_pick_status', 'Check a Google Photos picker session: mediaItemsSet is true once the owner tapped Done; also shows expiry. Poll sparingly.', { session_id: session }, a => run(() => s.photosPickStatus(a.session_id)), read),
    tool('photos_pick_download', 'Download the photos/videos the owner picked into the project\'s tmp/photos/<session>/ (original names; 50 MB per item, 300 MB per call). The session is deleted once everything is saved; call again if remaining > 0.', { session_id: session, max: z.number().int().min(1).max(50).default(50) }, a => run(() => s.photosPickDownload(root, a.session_id, a.max)), write),
    tool('photos_pick_cancel', 'Cancel a Google Photos picker session and remove its button.', { session_id: session }, a => run(() => s.photosPickCancel(a.session_id)), write),
    tool('photos_upload', 'Upload project photos/videos (project-relative paths, up to 50 files, 200 MB each, 1 GB per call) to the owner\'s Google Photos (private). album: title of an album created by this bot; created if missing.', { files: z.array(z.string().min(1).max(500)).min(1).max(50), album: z.string().min(1).max(500).optional() }, a => run(() => s.photosUpload(root, a.files, a.album)), write),
    tool('photos_albums', 'List the Google Photos albums this bot created (id, title, item count, productUrl). Other albums are not visible to apps.', {}, () => run(() => s.photosAlbums()), read),
  ];
}
