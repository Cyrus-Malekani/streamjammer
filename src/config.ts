// Values are injected at build time from config.env (see vite.config.ts).
declare const __APP_NAME__: string;
declare const __ROOM_PREFIX__: string;
declare const __PAUSED_MESSAGE__: string;
declare const __MAX_CLIP_SECONDS__: number;

export const APP_NAME = __APP_NAME__;
export const ROOM_PREFIX = __ROOM_PREFIX__;
export const PAUSED_MESSAGE = __PAUSED_MESSAGE__;
export const MAX_CLIP_SECONDS = __MAX_CLIP_SECONDS__;
