import {captionFailureDiagnostic, type CaptionFailureDiagnostic} from './caption-failure';
import {inspectLocalMedia} from '../../shared/source-identity.mjs';
export type Episode = {
    id: string;
    title: string;
    source_url?: string;
    description?: string;
    published?: string;
    duration?: number | null;
    media?: Array<{
        url: string;
        kind: 'audio' | 'video';
    }>;
    transcript_selection?: {status:'default'|'choice_required'|'unavailable';transcript_url?:string;language?:string;type?:string;reason?:string};
    transcripts?: Array<{
        supported: boolean;
        url: string;
        type: string;
        language?: string;
        language_status?: string;
        language_source?: string;
        selection_conflict?: boolean;
    }>;
};
export type Ingestion = {
    id: string;
    state: 'ready' | 'awaiting_selection' | 'needs_transcription' | 'blocked';
    source: Record<string, unknown>;
    acquisition?:boolean;
    transcript?: {
        document?: unknown;
    };
    project?: {
        document?: unknown;
    };
    selection?: {
        kind?: 'feed' | 'choices';
        source_type?: string;
        feed_url: string;
        feed_checked_at?: string;
        title?: string;
        truncated?: boolean;
        warnings?: string[];
        episodes?: Episode[];
        feeds?: Array<{
            url: string;
            title: string;
        }>;
    };
    media?: {
        kind: 'audio' | 'video';
        name?: string;
        url?: string;
        download?: {
            endpoint: string;
            body: unknown;
        };
    };
    diagnostics?: Array<{category:string;startLine?:number;endLine?:number;cueId?:string;preview?:string}>;
    error?: {
        code: string;
        diagnostic?: CaptionFailureDiagnostic;
        availability?: {metadata:'unverified';captions:'token_required';media:'unknown'};
        audio_fallback?: unknown;
        languages?: string[];
        message: string;
    };
    transcription?: {
        message: string;
    };
};
export async function ingest(body: unknown, signal: AbortSignal): Promise<Ingestion> {
    const response = await fetch('api/v1/ingestions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ protocolVersion: 1, ...body as object }), signal });
    const result = await response.json();
    if (!response.ok)
        throw Error(result.error?.message || result.error || '来源读取失败');
    if (result.protocolVersion !== 1 || !result.ingestion || !['ready', 'awaiting_selection', 'needs_transcription', 'blocked'].includes(result.ingestion.state))
        throw Error('来源服务版本不匹配，未导入内容。');
    if (result.ingestion.error) {
        const diagnostic = captionFailureDiagnostic(result.ingestion.error.diagnostic);
        delete result.ingestion.error.diagnostic;
        if (diagnostic) result.ingestion.error.diagnostic = diagnostic;
    }
    return result.ingestion;
}
export function inspectFile(file: File) {
    return inspectLocalMedia(file, (offset, length) => file.slice(offset, offset + length).arrayBuffer());
}
