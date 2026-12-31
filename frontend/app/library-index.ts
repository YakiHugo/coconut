import type {Document} from './contracts';
import {sourceLabels, sourceOf, type Source} from '../../shared/library-source.mjs';

export type LibraryFilters = {source: string; status: string; group: string; sort: string};
export const defaultLibraryFilters: LibraryFilters = {source: 'all', status: 'all', group: 'smart', sort: 'recent'};
export const groupOptions = [
    {value: 'smart', label: '按系列'},
    {value: 'source', label: '按来源'},
    {value: 'none', label: '不分组'},
];
export const sortOptions = [
    {value: 'recent', label: '最近加入'},
    {value: 'title', label: '标题顺序'},
    {value: 'duration', label: '最长优先'},
];

const statusLabels = {
    all: '全部状态', summary: '有摘要', unsummarized: '待摘要', audio: '待转写', notes: '有笔记', collection: '精选',
};
type LibraryCore = {
    latestSummary(doc: Document): unknown;
    hasNoteContent(value: unknown): boolean;
    documentDuration(doc: Document): number;
    podcastURL(value: unknown): string;
};
type Series = {key: string; label: string; count: number};
type Group = Series & {documents: Document[]};
const titleOrder = new Intl.Collator('zh-Hans', {numeric: true, sensitivity: 'base'});

export function librarySource(doc: Document) {
    const value = sourceOf(doc);
    return {value, label: sourceLabels[value]};
}

function statusesOf(doc: Document, core: LibraryCore): string[] {
    if (doc.project_kind === 'reading_collection') return ['collection'];
    const statuses = [doc.segments.length === 0 ? 'audio' : core.latestSummary(doc) ? 'summary' : 'unsummarized'];
    // The canonical projection can preserve orphan note keys. Only count accessible notes,
    // and skip even the cue IDs on the common path with an empty notes map.
    if (core.hasNoteContent(doc.project_note)
        || (Array.isArray(doc.timestamp_bookmarks) && doc.timestamp_bookmarks.some(item => core.hasNoteContent(item?.note)))
        || (Array.isArray(doc.exact_excerpts) && doc.exact_excerpts.some(item => core.hasNoteContent(
            (doc.exact_excerpt_notes as Record<string, string> | undefined)?.[item.id])))
        || (Object.keys(doc.notes).length && doc.segments.some(cue => core.hasNoteContent(doc.notes[cue.id])))) {
        statuses.push('notes');
    }
    return statuses;
}

const name = (value: unknown) => typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
function titleSeries(title: string) {
    // Bound a guessed name like the publisher's show field. Never cluster on just a shared first word.
    const prefix = name(title.slice(0, 200));
    const bracket = /^(?:【([^】]+)】|《([^》]+)》|\[([^\]]+)\])/.exec(prefix);
    const marker = /第 ?[0-9一二三四五六七八九十百零〇]+ ?[期集讲回章]|(?:\b|_)(?:(?:ep(?:isode)?|vol(?:ume)?|part)\.? ?#?\d+|s\d+e\d+)|#\d+|[ _-]\d+ ?(?=[|:·])|\|/i.exec(prefix);
    const label = (bracket?.[1] || bracket?.[2] || bracket?.[3] || prefix.slice(0, marker?.index ?? 0))
        .replace(/[ |·:—_-]+$/u, '').trim();
    return label.length >= 2 && /\p{L}/u.test(label) && !/^(?:ep|vol|part|第|视频|字幕|中字|双语|播客|访谈|直播|录音)$/i.test(label)
        ? label : '';
}

function seriesOf(doc: Document, source: Source, core: LibraryCore, series: Map<string, Series>) {
    function register(identity: string[], label: string, fallback = '') {
        const id = JSON.stringify([source, ...identity]);
        let group = series.get(id);
        if (!group) {
            group = {key: 'series-' + doc.key, label: label || fallback, count: 0};
            series.set(id, group);
        }
        if (label) group.label = label;
        group.count++;
        return group;
    }
    if (source === 'collection') return register([], sourceLabels.collection);
    const context = doc.transcription_context as {show?: string; publisher?: string} | undefined;
    const show = name(context?.show), publisher = name(context?.publisher);
    const feed = source === 'podcast' && core.podcastURL((doc.podcast_source as {feed_url?: string} | undefined)?.feed_url);
    if (feed) {
        const url = new URL(feed);
        url.hash = '';
        // Xiaoyuzhou imports can use a permanent *episode* URL as feed_url.
        const xiaoyuzhou = /^(?:www\.)?xiaoyuzhoufm\.com$/.test(url.hostname);
        if (xiaoyuzhou && show) return register(['show', show.toLowerCase(), publisher.toLowerCase()], show);
        if (!xiaoyuzhou || !url.pathname.startsWith('/episode/')) {
            return register(['feed', url.href], show, titleSeries(doc.title) || publisher || url.hostname);
        }
    }
    if (show) return register(['show', show.toLowerCase(), publisher.toLowerCase()], show);
    if (publisher && ['youtube', 'bilibili', 'x'].includes(source)) return register(['channel', publisher.toLowerCase()], publisher);
    const title = titleSeries(doc.title);
    return title ? register(['title', title.toLowerCase()], title) : null;
}

function facets(labels: Record<string, string>, available: Set<string>, selected: string, counts: Map<string, number>) {
    return Object.entries(labels).filter(([value]) => value === 'all' || available.has(value) || value === selected)
        .map(([value, label]) => ({value, label, count: counts.get(value) || 0}));
}

/** Build once per immutable store snapshot. Series membership stays stable across searches and pages. */
export function createLibraryIndex(documents: readonly Document[], core: LibraryCore) {
    const series = new Map<string, Series>(), sources = new Set<string>(), statuses = new Set<string>();
    const entries = documents.map(doc => {
        const source = sourceOf(doc), states = statusesOf(doc, core);
        sources.add(source);
        for (const status of states) statuses.add(status);
        return {doc, source, states, series: seriesOf(doc, source, core, series)};
    }).reverse();
    const durations = new Map<Document, number>();
    function duration(doc: Document) {
        if (!durations.has(doc)) durations.set(doc, core.documentDuration(doc));
        return durations.get(doc)!;
    }

    function view(filters: LibraryFilters, matches?: readonly Document[], limit = Infinity) {
        const hits = matches && new Set(matches);
        const sourceCounts = new Map<string, number>(), statusCounts = new Map<string, number>();
        const increment = (counts: Map<string, number>, value: string) => counts.set(value, (counts.get(value) || 0) + 1);
        const rows = entries.filter(({doc, source, states}) => {
            if (hits && !hits.has(doc)) return false;
            const bySource = filters.source === 'all' || filters.source === source;
            const byStatus = filters.status === 'all' || states.includes(filters.status);
            // Each facet counts all alternatives while respecting the other facet.
            if (byStatus) {
                increment(sourceCounts, 'all');
                increment(sourceCounts, source);
            }
            if (bySource) {
                increment(statusCounts, 'all');
                for (const status of states) increment(statusCounts, status);
            }
            return bySource && byStatus;
        });
        const groups: Group[] = [];
        const result = {
            groups, count: rows.length,
            sources: facets(sourceLabels, sources, filters.source, sourceCounts),
            statuses: facets(statusLabels, statuses, filters.status, statusCounts),
        };
        if (limit <= 0) return result;
        if (filters.sort === 'title') rows.sort((a, b) => titleOrder.compare(a.doc.title, b.doc.title));
        if (filters.sort === 'duration') rows.sort((a, b) => duration(b.doc) - duration(a.doc));

        const buckets = new Map<string, Group>();
        for (const row of rows) {
            const group = filters.group === 'source' ? {key: row.source, label: sourceLabels[row.source]}
                : filters.group === 'smart' && row.series && row.series.count > 1 ? row.series
                    : {key: 'other', label: ''};
            let bucket = buckets.get(group.key);
            if (!bucket) {
                bucket = {key: group.key, label: group.label, documents: [], count: 0};
                buckets.set(group.key, bucket);
            }
            bucket.documents.push(row.doc);
            bucket.count++;
        }
        const other = buckets.get('other');
        if (other && buckets.size > 1) {
            other.label = '其他内容';
            buckets.delete(other.key);
            buckets.set(other.key, other);
        }
        for (const group of buckets.values()) {
            if (limit <= 0) break;
            if (group.count > limit) group.documents = group.documents.slice(0, limit);
            groups.push(group);
            limit -= group.documents.length;
        }
        return result;
    }
    return {view};
}
