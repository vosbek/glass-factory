// @anchor support: the harness-claude package entry: the Claude Agent SDK session driver and its parts
export { ClaudeSessionDriver, gatewayFault, HARNESS_TYPE, REPORTED_KEPT, tierRoutes } from './driver.ts';
export type { ClaudeSessionData, ClaudeSessionDriverOptions } from './driver.ts';
export {
  awsFiles, claudeSessionEnv, configDir, credsDir, effortFor, GATEWAY_URL, HOST_KEEP, MODEL_PROFILE, modelCredentialJson, modelFiles, modelProfileConfig,
  modelProfileEnv, pluginDir, OWN_TOOL_TIMEOUT_MS, projectDirName, REQUEST_DEFAULTS, reservedSecretName, ROLE_RENEW_MS, sessionEnv, TIER_MODELS, WORKER_PROFILE,
  workerProfileFiles,
} from './env.ts';
export type { EnvHost, ModelResolver, ModelRoute, RoleCreds, Tier } from './env.ts';
export { agentLeaf, localAgentFs, readAgentFile, SETPRIV, setprivAgentFs, setprivArgs } from './agent-fs.ts';
export type { AgentFs, AgentOwner } from './agent-fs.ts';
export { findTranscript, readTranscript, restoreTranscript } from './archive.ts';
export type { SessionArchive } from './archive.ts';
export { configDirFence, OwnToolBridge, POST_FAILED, sessionHooks } from './hooks.ts';
export type { SessionHooks } from './hooks.ts';
export { jsonSchemaToZod } from './schema-to-zod.ts';
export { placeSkills, placeSkillsPlugin, SKILLS_PLUGIN } from './skills.ts';
export { RT, runtimeName, runtimeServer, toCallToolResult, treeMcpServers } from './tools.ts';
