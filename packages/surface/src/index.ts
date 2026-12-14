// @anchor support: the package entry that re-exports the surface core's public API
export { FileCollection, LOCK_STALE_MS, MemoryCollection, Mutex } from './store.ts';
export type { Collection } from './store.ts';
export { activePeople, checkName, COOKIE, nameKey, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS } from './auth.ts';
export type { Auth, InviteRecord, Person, Refusal, Role, SessionRecord, SurfaceStores } from './auth.ts';
export { EXCERPT_HEADER, EXCERPT_MAX, excerptFor, HANDLE, newHandle, toHandles } from './privacy.ts';
export type { AnswerRequest, AnswerResult, CommandInfo, ReferenceResolver, RoomReference, RunLauncher, RunReader, StartRequest } from './ports.ts';
export { parseCommand, Room, ROOM_REFUSALS } from './room.ts';
export type { RoomMessage } from './room.ts';
export { gateCard, stageLabel } from './presentation.ts';
export { CARD_MAX, callOf, eventTitle, explain, summarize, timelineItem } from './views/summary.ts';
export type { TimelineItem } from './views/summary.ts';
export { runMatches, runTotals } from './views/totals.ts';
export type { RunFilter, RunSummary, RunTotals } from './views/totals.ts';
export { DARK_NOTICE, runDetail, runSummaries, TIMELINE_PAGE } from './views/runs.ts';
export type { DecisionView, GateCardView, RunContext, RunDetail, SessionView, ToolCard } from './views/runs.ts';
export { costMeter } from './views/cost.ts';
export type { CostMeter } from './views/cost.ts';
