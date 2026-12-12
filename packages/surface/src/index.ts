// @anchor support: the package entry that re-exports the surface core's public API
export { FileCollection, MemoryCollection, Mutex } from './store.ts';
export type { Collection } from './store.ts';
export { checkName, COOKIE, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS } from './auth.ts';
export type { Auth, InviteRecord, Person, Refusal, Role, SessionRecord, SurfaceStores } from './auth.ts';
export { EXCERPT_HEADER, EXCERPT_MAX, excerptFor, HANDLE, newHandle, toHandles } from './privacy.ts';
