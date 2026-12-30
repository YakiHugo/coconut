declare module 'opencc-js/core' {
 export type DictGroup = readonly (string | readonly (readonly [string, string])[])[];
 export function ConverterFactory(...dictGroups: DictGroup[]): (text: string) => string;
}
declare module 'opencc-js/from/cn' {
 import type {DictGroup} from 'opencc-js/core';
 const dictGroup: DictGroup;
 export default dictGroup;
}
declare module 'opencc-js/to/cn' {
 import type {DictGroup} from 'opencc-js/core';
 const dictGroup: DictGroup;
 export default dictGroup;
}
