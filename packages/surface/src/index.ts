// @anchor support: the package entry that re-exports the surface core's public API
export { FileCollection, LOCK_STALE_MS, MemoryCollection, Mutex } from './store.ts';
export type { Collection } from './store.ts';
export { activePeople, checkName, COOKIE, nameKey, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS } from './auth.ts';
export type { Auth, InviteRecord, Person, Refusal, Role, SessionRecord, SurfaceStores } from './auth.ts';
export { EXCERPT_HEADER, EXCERPT_MAX, excerptFor, HANDLE, newHandle, toHandles } from './privacy.ts';
export type { AnswerRequest, AnswerResult, CommandInfo, ReferenceResolver, RoomReference, RunLauncher, RunReader, StartRequest } from './ports.ts';
export { parseCommand, Room, ROOM_REFUSALS } from './room.ts';
export type { RoomMessage } from './room.ts';
