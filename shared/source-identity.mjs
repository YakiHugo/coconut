function publicURL(value) {
    if(typeof value!=='string')return null;
    try{const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return null;url.hash='';return url.href;}catch{return null;}
}

// A bounded candidate for matching files across the CLI and reader. Only the
// complete upload digest can confirm identical contents.
export async function inspectLocalMedia(file, read) {
    const extension = file.name.split('.').pop()?.toLowerCase(), type = file.type.toLowerCase();
    const supported = new Set(['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/flac', 'audio/x-flac', 'audio/aac', 'audio/opus', 'video/mp4', 'video/webm', 'video/ogg', 'audio/webm', 'video/quicktime', 'video/x-m4v', 'application/octet-stream']);
    if (type && !supported.has(type)) throw Error('请选择实际音频或视频文件。');
    const kind = type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : ['mp4', 'webm', 'mov', 'm4v'].includes(extension || '') ? 'video' : ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac', 'opus'].includes(extension || '') ? 'audio' : null;
    if (!kind || !Number.isSafeInteger(file.size) || file.size <= 0) throw Error('请选择可播放的音频或视频文件。');
    const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    const size = 64 * 1024, offsets = [...new Set([0, Math.max(0, Math.floor((file.size - size) / 2)), Math.max(0, file.size - size)])], samples = [];
    for (const offset of offsets) {
        const bytes = await read(offset, Math.min(size, file.size - offset));
        if (offset === 0 && /^\s*(?:#EXTM3U|\[playlist\]|<\?xml|<MPD|<SmoothStreamingMedia|<ASX|<smil|<!doctype|<html)/i.test(new TextDecoder().decode(bytes.slice(0, 1024))))
            throw Error('不支持会连接远程地址的播放列表。');
        samples.push(await hash(bytes));
    }
    const identity = 'file-candidate-v1:' + JSON.stringify([file.name, file.size, file.lastModified, file.type, offsets, samples]);
    return {kind, identity, source: {version: 1, kind, name: file.name, size: file.size, last_modified: file.lastModified, type: file.type, fingerprint: await hash(new TextEncoder().encode(identity))}};
}

/** Only declared canonical identities. Titles, filenames and enclosure guesses are not identity. */
export function exactSourceIdentity(doc) {
    if(!doc||typeof doc!=='object')return null;
    const source=doc.podcast_source;
    if(source){
        if(source.kind==='direct_media'){const url=publicURL(source.media_url);return url?JSON.stringify(['direct_media',url]):null;}
        const feed=publicURL(source.feed_url),id=source.episode_id;
        const episode=publicURL(doc.source_url);
        if(feed&&episode&&typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)){
            const feedURL=new URL(feed),episodeURL=new URL(episode),official=url=>url.protocol==='https:'&&!url.port&&['xiaoyuzhoufm.com','www.xiaoyuzhoufm.com'].includes(url.hostname);
            if(official(feedURL)&&official(episodeURL)&&/^\/(?:podcast|episode)\/[a-f0-9]{24}\/?$/.test(feedURL.pathname)&&/^\/episode\/[a-f0-9]{24}\/?$/.test(episodeURL.pathname)&&!episodeURL.search){
                // Compare the declared episode across old show feeds and new permanent
                // feeds. Saved documents and their media/task ownership stay untouched.
                return JSON.stringify(['xiaoyuzhou',episodeURL.pathname.replace(/\/$/,''),id]);
            }
        }
        return feed&&typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)?JSON.stringify(['podcast',feed,id]):null;
    }
    const video=doc.video_source;
    if(video?.version===1&&((video.provider==='youtube'&&typeof video.media_id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(video.media_id)&&doc.source_url==='https://www.youtube.com/watch?v='+video.media_id)||(video.provider==='bilibili'&&typeof video.media_id==='string'&&/^BV[A-Za-z0-9]{10}$/.test(video.media_id)&&doc.source_url==='https://www.bilibili.com/video/'+video.media_id)))return JSON.stringify(['platform',video.provider,video.media_id]);
    const provenance=doc.provenance;
    if(provenance&&['platform_subtitles','automatic_subtitles'].includes(String(provenance.kind))&&['youtube','bilibili','x'].includes(String(provenance.source_platform))&&typeof provenance.media_id==='string'&&provenance.media_id.length>0&&provenance.media_id.length<=128){
        return JSON.stringify(['platform',provenance.source_platform,provenance.media_id]);
    }
    return null;
}
export function matchingSourceDocuments(documents,value){
    const identity=exactSourceIdentity(value);
    return identity?documents.filter(doc=>exactSourceIdentity(doc)===identity):[];
}

function episodeId(value) {
    const href=publicURL(value);
    if(!href)return null;
    const url=new URL(href);
    if(url.protocol!=='https:'||url.port||!['xiaoyuzhoufm.com','www.xiaoyuzhoufm.com'].includes(url.hostname))return null;
    return url.pathname.match(/^\/episode\/([a-f0-9]{24})\/?$/)?.[1]||null;
}

/** An exact episode link already supplies the choice; show and RSS links do not. */
export async function resolveEpisodeLink(url,selection) {
    if(selection?.kind!=='feed'||selection.source_type!=='xiaoyuzhou_public_page'||selection.feeds?.length||selection.episodes?.length!==1)return null;
    const eid=episodeId(url),episode=selection.episodes[0];
    if(!eid||episodeId(selection.feed_url)!==eid||episodeId(episode.source_url)!==eid||!episode.media?.length)return null;
    if(episode.transcripts?.some(track=>track.supported)&&episode.transcript_selection?.status!=='default')return null;
    if(!globalThis.crypto?.subtle)return null;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(eid));
    const id=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
    return episode.id===id?episode:null;
}
