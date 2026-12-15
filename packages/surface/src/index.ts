// @anchor support: the package entry that re-exports the surface core's public API
export { FileCollection, LOCK_STALE_MS, MemoryCollection, Mutex } from './store.ts';
export type { Collection } from './store.ts';
export { activePeople, checkName, COOKIE, nameKey, fileStores, INVITE_DAYS, makeAuth, memoryStores, REFUSALS, SESSION_DAYS } from './auth.ts';
export type { Auth, InviteRecord, Person, Refusal, Role, SessionRecord, SurfaceStores } from './auth.ts';
export {
  ADDRESS_REFUSAL, approverHandle, commitBody, EXCERPT_HEADER, EXCERPT_MAX, excerptFor, forBrowser, HANDLE, looksLikeAddress, maskArns, newHandle, OPERATOR, toHandles,
} from './privacy.ts';
export { ANSWER_UNMATCHED } from './ports.ts';
export type { AnswerRequest, AnswerResult, CommandInfo, ReferenceResolver, RoomReference, RunLauncher, RunReader, StartRequest } from './ports.ts';
export { ANSWER_MAX, parseCommand, REASON_MAX, Room, ROOM_REFUSALS } from './room.ts';
export type { RoomMessage } from './room.ts';
export { gateCard, stageLabel } from './presentation.ts';
export { CARD_MAX, callOf, eventTitle, explain, liveEvent, summarize, timelineItem } from './views/summary.ts';
export type { LiveEvent, TimelineItem } from './views/summary.ts';
export { runMatches, runTotals } from './views/totals.ts';
export type { RunFilter, RunSummary, RunTotals } from './views/totals.ts';
export { DARK_NOTICE, runDetail, runFiles, runSubject, runSummaries, TIMELINE_PAGE } from './views/runs.ts';
export type { DecisionView, GateCardView, RunContext, RunDetail, RunFileView, SessionView, ToolCard } from './views/runs.ts';
export { costMeter } from './views/cost.ts';
export type { CostMeter } from './views/cost.ts';
export { COMPONENT_NODES, resolveSpecRef, resolveSymbol, teachingFor } from './teaching.ts';
export type { GraphEdge, GraphLike, GraphNode, Teaching } from './teaching.ts';
export { EXAMPLE_ORDER, GUIDED_REVIEW, guideFor, LINK_NOTES, PACKAGE_TITLES, PRIVATE_CLASSES, RELATED, RULE_TITLES, WALKTHROUGH_RULES } from './guide.ts';
export type { GuideStep } from './guide.ts';
export { correspondence } from './correspondence.ts';
export type { Trace } from './correspondence.ts';
export { annotate, automationsByMode, modeOf, OBJECT_ID, treeFiles, treeHistory, walkthrough } from './factory.ts';
export type { TreeFile } from './factory.ts';
