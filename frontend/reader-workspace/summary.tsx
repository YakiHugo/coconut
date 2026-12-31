import {useMemo, useState, type ReactNode} from 'react';
import {ReaderDialog} from './controls';
import type {ReaderCue, ReaderDocument} from './contracts';
import {time} from './domain';

type SummaryAnswer = {
    answer: string;
    citations: string[];
    provider?: string;
    requested_model?: string;
    input_snapshot?: {segments: Array<{id: string; text: string}>};
    summary_process?: {batches?: number};
};
type SummaryDomain = {
    latestSummary: (doc: ReaderDocument) => SummaryAnswer | null;
    summaryFreshness: (answer: SummaryAnswer, doc: ReaderDocument) => string;
    summaryReadiness: (doc: ReaderDocument) => {ready: boolean; reason?: string};
    summaryMarkdown: (doc: ReaderDocument, answer: SummaryAnswer) => string;
};
type SummaryProps = {
    doc: ReaderDocument;
    onNavigate: (cueId: string, origin: HTMLButtonElement) => void;
    onReturn: () => void;
    onOpenSummary?: () => void;
    selectedCueId?: string;
    canListen?: boolean;
    onListen?: (cue: ReaderCue) => void;
};

// Older answers may have just one newline between a heading, prose and a list.
// Keep this a text-only subset: no HTML, link destinations or inferred timecodes.
const heading = /^(?:#{1,6}\s+(.+)|\*\*([^*]+)\*\*[：:]?|([^：:。！？]{1,24})[：:])$/;
const bullet = /^(?:[-+*]\s+|[•●]\s*)(.+)$/;
const numbered = /^(\d{1,3})(?:\.\s+|[、)）]\s*)(.+)$/;
const reference = /(?<![!\\])\[([^[\]\n]+)\](?!\()/g;
const bold = /\*\*([^*\n]+)\*\*/g;

export function summaryLead(text: string, citations: readonly string[] = []): string {
    for (const line of text.split(/\r\n?|\n/)) {
        const value = line.trim();
        if (!value || heading.test(value) || /^[-*_]{3,}$/.test(value)) continue;
        const lead = (value.match(bullet)?.[1] ?? value.match(numbered)?.[2] ?? value)
            .replace(bold, '$1')
            .replace(reference, (part, id) => citations.includes(id) ? '' : part)
            .trim();
        if (lead) return lead;
    }
    return '';
}

type Block =
    | {type: 'heading' | 'paragraph'; text: string}
    | {type: 'list'; items: {text: string; number?: number}[]};

function summaryBlocks(text: string) {
    const blocks: Block[] = [];
    for (const line of text.split(/\r\n?|\n/)) {
        const value = line.trim();
        if (!value || /^[-*_]{3,}$/.test(value)) continue;
        const title = value.match(heading);
        if (title) {
            blocks.push({type: 'heading', text: title[1] || title[2] || title[3]});
            continue;
        }
        const item = value.match(bullet), ordered = value.match(numbered);
        if (item || ordered) {
            const entry = ordered ? {number: Number(ordered[1]), text: ordered[2]} : {text: item![1]};
            const last = blocks.at(-1);
            if (last?.type === 'list' && Boolean(ordered) === (last.items[0].number !== undefined)) {
                last.items.push(entry);
            } else blocks.push({type: 'list', items: [entry]});
            continue;
        }
        // Give dense legacy prose a paragraph break every few lines, at sentence
        // boundaries only. Never cut through emphasis or a source reference.
        let start = 0;
        if (value.length > 180 && !value.includes('**') && !value.includes('[')) {
            for (const end of value.matchAll(/[。！？]+[”」』）]*|[.!?]\s+/g)) {
                const next = end.index + end[0].length;
                if (next - start >= 120 && next < value.length) {
                    blocks.push({type: 'paragraph', text: value.slice(start, next)});
                    start = next;
                }
            }
        }
        blocks.push({type: 'paragraph', text: value.slice(start)});
    }
    return blocks;
}

type Citation = {number: number; cue?: ReaderCue; original?: string; missing: boolean};

export function SummaryText({text, citations, batched, onNavigate}: {
    text: string; citations?: Map<string, Citation>; batched?: boolean; onNavigate?: SummaryProps['onNavigate'];
}) {
    const blocks = useMemo(() => summaryBlocks(text), [text]);
    const cite = (value: string): ReactNode => value.split(reference).map((part, index) => {
        if (index % 2 === 0) return part;
        // A batch marker can collide with a real cue ID. Only the separate
        // citations array has been mapped from batch IDs to the original cues.
        const link = citations?.get(part);
        if (!link || (batched && /^batch-\d+$/.test(part))) return `[${part}]`;
        if (!link.cue || !onNavigate) return <sup key={index}>[{link.number}]</sup>;
        return <button key={index} type="button" className="rw-inline-citation"
            aria-label={`核对引用 ${link.number}，${time(link.cue.start)}`}
            onClick={event => onNavigate(part, event.currentTarget)}>{link.number}</button>;
    });
    const inline = (value: string) => value.split(bold).map((part, index) =>
        index % 2 ? <strong key={index}>{cite(part)}</strong> : cite(part));
    return <div className="rw-summary-body" tabIndex={0}>
        {blocks.map((block, index) => {
            if (block.type === 'heading') return <h2 key={index}>{inline(block.text)}</h2>;
            if (block.type === 'list') {
                const List = block.items[0].number === undefined ? 'ul' : 'ol';
                return <List key={index}>{block.items.map((item, i) =>
                    <li key={i} value={item.number}>{inline(item.text)}</li>)}</List>;
            }
            return <p key={index}>{inline(block.text)}</p>;
        })}
    </div>;
}

export function ReaderSummary({doc, onNavigate, onReturn, onOpenSummary, selectedCueId, canListen, onListen}: SummaryProps) {
    const {Coconut: core, CoconutSummary} = window as unknown as {
        Coconut: SummaryDomain;
        CoconutSummary?: {providerLabel: (provider?: string) => string};
    };
    const answer = core.latestSummary(doc);
    const freshness = useMemo(() => answer ? core.summaryFreshness(answer, doc) : 'empty', [answer, doc, core]);
    const readiness = useMemo(() => !answer && core.summaryReadiness(doc), [answer, doc, core]);
    const batches = answer?.summary_process?.batches ?? 1;
    const citations = useMemo(() => {
        const citations = new Map<string, Citation>();
        if (answer?.citations.length) {
            const cues = new Map(doc.segments.map(cue => [cue.id, cue]));
            const history = freshness === 'stale'
                ? new Map(answer.input_snapshot?.segments.map(cue => [cue.id, cue.text]))
                : null;
            for (const id of new Set(answer.citations)) {
                citations.set(id, {
                    number: citations.size + 1,
                    cue: freshness === 'current' ? cues.get(id) : undefined,
                    original: history?.get(id),
                    missing: !cues.has(id),
                });
            }
        }
        return citations;
    }, [answer, doc.segments, freshness]);
    const [exportError, setExportError] = useState<SummaryAnswer | null>(null);
    function exportSummary() {
        if (!answer) return;
        const file = new Blob([core.summaryMarkdown(doc, answer)], {type: 'text/markdown;charset=utf-8'});
        const link = document.createElement('a');
        link.download = doc.title.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_') + '-summary.md';
        try {
            link.href = URL.createObjectURL(file);
            link.click();
            setExportError(null);
        } catch {
            setExportError(answer);
        } finally {
            if (link.href) window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        }
    }
    return <section className="rw-summary" aria-label="摘要阅读">
        <header className="rw-summary-heading">
            {answer ? <p className="rw-summary-freshness" role="status" data-state={freshness}>
                {freshness === 'current' ? 'AI 摘要 · 待核对' : freshness === 'stale' ?
                    '原文已变化，摘要可能过期。' : '原文依据不完整，覆盖范围待核对。'}
            </p> : <h2>暂无摘要</h2>}
            <div>
                {onOpenSummary && <button type="button" className={answer ? undefined : 'summary-generate'}
                    disabled={!!readiness && !readiness.ready} aria-haspopup={answer ? undefined : 'dialog'}
                    onClick={event => {event.currentTarget.focus({preventScroll: true}); onOpenSummary();}}>
                    {answer ? (doc.summary_job ? '查看分批进度与 AI 记录' : '查看 AI 计划与记录')
                        : (doc.summary_job ? '继续生成整篇摘要' : '生成整篇摘要')}
                </button>}
                <button type="button" onClick={onReturn}>继续阅读全文
                    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h14m-6-6 6 6-6 6"/></svg>
                </button>
            </div>
        </header>
        {readiness && !readiness.ready && <p>{readiness.reason}</p>}
        {answer && <>
            <SummaryText text={answer.answer} citations={citations} batched={batches > 1} onNavigate={onNavigate}/>
            <section className="rw-summary-provenance" aria-label="摘要来源与导出">
                <span>{CoconutSummary?.providerLabel(answer.provider) || answer.provider || '未知提供商'}
                    {answer.requested_model && ' · ' + answer.requested_model}</span>
                <SummaryEvidence answer={answer}/>
                <button type="button" onClick={exportSummary}>
                    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10m-4-4 4 4 4-4M3 12v5h14v-5"/></svg>
                    导出这份摘要
                </button>
                {exportError === answer && <p role="alert">摘要导出失败。</p>}
            </section>
            <nav className="rw-summary-citations" aria-label="摘要引用">
                {citations.size > 0 ? <h2>{freshness === 'current' ? '原文引用' : answer.provider==='external_agent'?'提交时的引用':'生成时的引用'} <small>{citations.size}</small></h2> : <p>摘要未附引用。</p>}
                {batches > 1 && <p>摘要由 {batches} 批笔记汇总，引用来自各批原文，不能逐句对应。</p>}
                {[...citations].map(([id, {number, cue, original, missing}]) => cue ?
                    <section key={id} className={'rw-summary-citation' + (selectedCueId === id ? ' rw-citation-current' : '')}
                        data-citation-id={id}>
                        <span>{number}</span>
                        <div>
                            <button type="button" aria-current={selectedCueId === id ? 'location' : undefined}
                                onClick={event => onNavigate(id, event.currentTarget)}>{time(cue.start)} · 核对原文</button>
                            {cue.speaker && <small>{cue.speaker}</small>}
                            {canListen && onListen && <button type="button" className="rw-citation-listen"
                                aria-label={'回听摘要引用 · ' + time(cue.start)} onClick={event => {onNavigate(id, event.currentTarget); onListen(cue);}}>
                                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3v14l11-7z"/></svg>回听
                            </button>}
                        </div>
                        <p>{cue.text}</p>
                    </section> : <section key={id} className="rw-summary-citation rw-citation-history">
                        <span>{number}</span>
                        <small>{id}{missing && ' · 原片段已不存在'}</small>
                        {original && <p>{original}</p>}
                    </section>)}
            </nav>
        </>}
    </section>;
}

function SummaryEvidence({answer}: {answer: SummaryAnswer}) {
    // Fresh dialog ownership prevents late close events from affecting a replacement answer.
    const [owner, setOwner] = useState({answer, generation: 0});
    if (owner.answer !== answer) {
        setOwner({answer, generation: owner.generation + 1});
        return null;
    }
    return <SummaryEvidenceContent key={owner.generation} answer={answer}/>;
}

function SummaryEvidenceContent({answer}: {answer: SummaryAnswer}) {
    const [open, setOpen] = useState(false);
    const cues = answer.input_snapshot?.segments;
    const external = answer.provider === 'external_agent';
    return <div className="rw-summary-evidence">
        <button type="button" className="rw-summary-evidence-trigger" aria-haspopup="dialog"
            onClick={() => setOpen(true)}>{external?'提交时的原文':'生成时的原文'}</button>
        <ReaderDialog open={open} title={external?'摘要提交时的原文':'摘要生成时保存的原文依据'} onClose={() => setOpen(false)}>
            {open && (cues?.length ? <>
                <p>共 {cues.length} 个片段{external?'，外部助手实际阅读范围未知。':''}</p>
                {cues.map(cue => <section key={cue.id} data-summary-evidence-id={cue.id}>
                    <small>片段 {cue.id}</small><p>{cue.text}</p>
                </section>)}
            </> : <p>此记录未保存完整发送原文，不能用当前稿替代历史依据。</p>)}
        </ReaderDialog>
    </div>;
}
