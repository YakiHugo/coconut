export type Source = 'podcast' | 'youtube' | 'bilibili' | 'x' | 'media' | 'local' | 'text' | 'collection';
export const sourceLabels: Readonly<Record<Source | 'all', string>>;
export function sourceOf(doc: Record<string, unknown>): Source;
