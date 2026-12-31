export function exactSourceIdentity(value:unknown):string|null;
export function matchingSourceDocuments<T>(documents:readonly T[],value:unknown):T[];
export function resolveEpisodeLink<T>(url:string,selection:{episodes?:T[]}|null|undefined):Promise<T|null>;
type MediaKind = 'audio' | 'video';
export function inspectLocalMedia(
    file: {name:string; type:string; size:number; lastModified:number},
    read: (offset:number,length:number)=>Promise<ArrayBuffer | Uint8Array>
): Promise<{
    kind:MediaKind;
    identity:string;
    source:{version:1; kind:MediaKind; name:string; size:number; last_modified:number; type:string; fingerprint:string};
}>;
