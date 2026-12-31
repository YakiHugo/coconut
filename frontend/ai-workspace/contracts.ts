/** React owns all AI controls. Domain services never query or mutate the DOM. */
export type Provider = 'codex' | 'claude' | 'kimi' | 'ollama';
export type AiPurpose = 'question' | 'summary' | 'translation';
export interface SourceCue { id: string; text: string; start?: number; end?: number; speaker?: string | null }
export interface AiSelection { documentKey: string; revision: string; segments: SourceCue[]; scope?: Record<string, unknown>; exactText?: string }
export interface AiTaskView { key: string; title?:string; binding?:string|null; generation?:number; taskId?: string; attemptId?: string; inputDigest?: string; provider: string; model: string; status: string; accepted: boolean; canAccept: boolean; canResume: boolean; canCancel: boolean; canRetry:boolean; retryUnavailableReason?:string; requestCount:number; unknown: boolean; archived: boolean; canArchive: boolean }
export interface ReviewView { id: string; target: string; source: string; context: string[]; glossary:string[]; original: string; previous: string; text: string; baseline: string; status: string; busy: boolean }
export interface AiSnapshot {
 providers: Array<{value:Provider; label:string; identity:string}>;
 documentKey: string | null; revision: string; title: string; purpose: AiPurpose; provider: Provider; model: string; target: string; source: string; question: string;
 execution: 'foreground' | 'background'; consent: boolean; scopeNotice: string; selection: AiSelection | null;
 busy: boolean; connected: boolean; readiness: {status:'not_checked'|'unavailable'|'ready';ready:boolean;reason:string}; message: string; localErrorAvailable: boolean; localError: string | null;
 tasks: AiTaskView[]; answers: Array<{answer: string; citations: string[]; question?: string; purpose?: string; requested_model?: string; provider?: string; input_snapshot?:{segments:SourceCue[];scope?:Record<string,unknown>}}>;
 review: ReviewView | null; reviewQueue: Array<{id: string; text: string; status: string; reason: string}>;
 resumeKey: string | null; translationEngine:'subscription'|'offline'; offlineAvailable:boolean; allowDownload:boolean; glossary:string; glossaryDirty:boolean; hasDirtyDrafts:boolean; unsavedContent:boolean; recoveries:Array<{id:string;title:string;canRetry:boolean}>;
}
export function modelPlaceholder(provider:Provider) {
 return provider==='ollama'?'检查连接以读取本机模型':'留空使用 CLI 默认模型';
}
export function consentText(s:AiSnapshot) {
 if(s.purpose==='translation'&&s.translationEngine==='offline')return '我确认在本机运行离线粗稿。';
 const usage=s.provider==='ollama'?'在服务所在机器运行 Ollama'
  :s.provider==='kimi'?'通过 Kimi CLI 发送，可能产生费用':'发送原文并使用订阅额度';
 return `我确认上述范围、提供商与模型，同意${usage}${s.execution==='background'&&s.purpose==='summary'?'，离开页面后继续执行':''}。`;
}
export interface AiCommands {
 providerLabel(provider?:string):string;
 configure(patch: Partial<Pick<AiSnapshot, 'purpose'|'provider'|'model'|'target'|'source'|'question'|'execution'|'translationEngine'|'allowDownload'>>): void;
 consent(value: boolean): void; connect(): Promise<void>; submit(): Promise<void>; stop(): void; resetSummary():Promise<void>; retrySave():Promise<void>; exportCurrentDocument():void; exportRecovery(id:string):void; discardRecovery(id:string):void;
 refreshTasks(): Promise<void>; loadArchivedTasks():Promise<void>; lookupTask(id:string):Promise<void>; reviewResume(key: string): void; cancelTask(key: string): Promise<void>; retrySubmission(key:string):Promise<void>; acceptTask(key: string): Promise<void>;
 showLocalError(show: boolean): void; openReview(id: string): void; editReview(text: string): void; saveReview(): Promise<void>; closeReview(discard?: boolean): void;
 editGlossary(text:string):void; saveGlossary():Promise<void>; archiveTask(key:string,restore?:boolean,expected?:{binding?:string|null;generation?:number;taskId?:string;attemptId?:string;inputDigest?:string}):Promise<boolean>; exportTask(key:string):Promise<void>; exportHistory():void;
 answerMetadata(index:number):{freshness:string;citations:Array<{id:string;available:boolean}>};
 navigate(id: string): void;
}
