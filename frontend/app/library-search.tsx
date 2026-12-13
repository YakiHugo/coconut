import { useMemo } from 'react';
import { time } from '../reader-workspace/domain';
import type { Document } from './contracts';

type Snippet = {before: string; match: string; after: string};
type SavedHit = {id: string; quoteSnippet?: Snippet; noteSnippet?: Snippet; translationSnippet?: Snippet};
type CueHit = {id: string; time: number; snippet: Snippet; language?: string};
type NoteHit = {kind: 'note' | 'project-note' | 'bookmark'; id?: string; time?: number; snippet: Snippet};
type SearchCore = {
    librarySnippet: (text: string, query: string) => Snippet | null;
    libraryHits: (doc: Document, query: string, scope: 'notes', limit: number) => NoteHit[];
    searchDocument: (doc: Document, query: string, scope: 'text' | 'translations') => {
        occurrences: number; previews: Map<string, CueHit>;
    };
};
export type LibraryMatchTarget =
    | {type: 'text'; id: string; query: string}
    | {type: 'translation'; id: string; language: string}
    | {type: 'cue' | 'project-note' | 'bookmark'; id: string}
    | {type: 'exact-excerpt'; id: string; hit: SavedHit};
type Preview = {snippet: Snippet; label?: string; time?: number; target: LibraryMatchTarget};
type ResultProps = {
    doc: Document; query: string; scope: string; saved?: {hits: SavedHit[]};
    onOpen: (target?: LibraryMatchTarget) => void;
};

const previewLimit = 3;
const noteLabels = {note: '片段笔记', 'project-note': '项目笔记', bookmark: '时间书签'};

function resultPreviews(doc: Document, query: string, scope: string, saved?: ResultProps['saved']) {
    const core = (window as unknown as {Coconut: SearchCore}).Coconut;
    const title = scope === 'translations' ? null : core.librarySnippet(doc.title, query);
    const previews: Preview[] = [];
    let occurrences = 0;
    if (doc.project_kind !== 'reading_collection' && (scope === 'text' || scope === 'translations')) {
        // The library job has already warmed this exact query and scope. Do
        // not rescan all cues or materialize the entire preview map here.
        const result = core.searchDocument(doc, query, scope);
        occurrences = result.occurrences;
        for (const hit of result.previews.values()) {
            previews.push({
                snippet: hit.snippet, time: hit.time,
                label: hit.language ? '译文 · ' + hit.language : undefined,
                target: hit.language
                    ? {type: 'translation', id: hit.id, language: hit.language}
                    : {type: 'text', id: hit.id, query: query.trim()},
            });
            if (previews.length === previewLimit) break;
        }
    }
    // The full-text scope also matches notes, saved excerpts and titles.
    // Historical record and bookmark IDs never identify a live source cue.
    if (!occurrences && (scope === 'notes' || scope === 'text')) {
        const hasNotes = doc.project_note || (Array.isArray(doc.timestamp_bookmarks) && doc.timestamp_bookmarks.length)
            || Object.keys(doc.notes || {}).length;
        for (const hit of hasNotes ? core.libraryHits(doc, query, 'notes', previewLimit) : []) {
            previews.push({
                snippet: hit.snippet, time: hit.time, label: noteLabels[hit.kind],
                target: {type: hit.kind === 'note' ? 'cue' : hit.kind, id: hit.id ?? ''},
            });
        }
        for (const hit of saved?.hits || []) {
            if (previews.length === previewLimit) break;
            const target = {type: 'exact-excerpt' as const, id: hit.id, hit};
            if (hit.quoteSnippet) previews.push({snippet: hit.quoteSnippet, label: '历史摘录', target});
            else if (hit.translationSnippet) previews.push({snippet: hit.translationSnippet, label: '摘录译文', target});
            else if (hit.noteSnippet) previews.push({snippet: hit.noteSnippet, label: '摘录笔记', target});
        }
    }
    return {title, previews, occurrences};
}

function Highlight({snippet}: {snippet: Snippet}) {
    return <>{snippet.before}<mark>{snippet.match}</mark>{snippet.after}</>;
}

export function LibrarySearchResult({doc, query, scope, saved, onOpen}: ResultProps) {
    const {title, previews, occurrences} = useMemo(
        () => resultPreviews(doc, query, scope, saved), [doc, query, scope, saved],
    );
    return <>{(previews.length ? previews : [null]).map((preview, index) =>
        <button key={index} type="button" className="library-match"
            onClick={() => onOpen(preview?.target)}>
            {index === 0 && <span className="library-match-heading">
                <strong translate="no">{title ? <Highlight snippet={title}/> : doc.title}</strong>
                {occurrences > 0 && <small>{scope === 'translations' ? '译文' : '原文'}匹配 {occurrences} 次</small>}
                {!occurrences && !preview && scope !== 'title' && <small>标题匹配</small>}
            </span>}
            {preview && <span className="library-match-detail">
                <span className="library-match-meta">
                    {preview.time != null && <span>{time(preview.time)}</span>}
                    {preview.label && <span>{preview.label}</span>}
                </span>
                <span translate="no"><Highlight snippet={preview.snippet}/></span>
            </span>}
        </button>
    )}</>;
}
