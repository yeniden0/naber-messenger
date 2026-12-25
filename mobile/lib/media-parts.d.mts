export const PART_BYTES:number;
export const DOCUMENT_MAX_BYTES:number;
export const PART_FORMAT:'secretbox-parts-v1';
export const AUTH_BYTES:number;
export function partCount(size:number):number;
export function partLength(size:number,index:number):number;
export function partNonce(prefix:Uint8Array,index:number):Uint8Array;
export function checkManifest(payload:any,metadata:any):void;
