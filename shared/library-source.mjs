export const sourceLabels = {
    all: '全部来源', podcast: '播客', youtube: 'YouTube', bilibili: 'B 站', x: 'X',
    media: '媒体链接', local: '本地音视频', text: '文字稿', collection: '精选',
};

export function sourceOf(doc) {
    if (doc.project_kind === 'reading_collection') return 'collection';
    if (doc.podcast_source) return doc.podcast_source.kind === 'direct_media' ? 'media' : 'podcast';
    if (doc.local_media_source) return 'local';
    const platform = doc.video_source?.provider || doc.provenance?.source_platform || doc.transcription_context?.platform;
    if (platform === 'youtube' || platform === 'bilibili' || platform === 'x') return platform;
    if (platform === 'podcast_rss' || platform === 'xiaoyuzhou') return 'podcast';
    return doc.source_media ? 'local' : 'text';
}
