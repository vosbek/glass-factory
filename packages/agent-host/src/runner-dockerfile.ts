// The image of one runner on AgentCore Runtime: the runner's own image and platform (S-092, S-098), its setup commands
// (S-096), a pinned Node 22 binary and the agent-host bundle, Claude Code's managed settings, and a non-root user.
// @anchor deviation D-28: renders the Dockerfile of a runner's AgentCore runtime from the runner's image, arch and setup commands, with Claude Code's managed settings

/** The Node 22 release the runner images carry, and the sha256 of its Linux tarball per arch (nodejs.org SHASUMS256.txt). */
export const NODE_VERSION = '22.24.0';
export const NODE_SHA256: Readonly<Record<'aarch64' | 'x86_64', string>> = {
  aarch64: 'c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85',
  x86_64: '041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463',
};
/** The image of the stage that unpacks Node and installs the bundle's external packages, pinned by its index digest. */
export const BUILDER_IMAGE = 'debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e';

/**
 * The packages the bundle keeps external, installed in the image from `packages/agent-host/image/package-lock.json`
 * (committed; `build.mjs` copies it and its manifest into `dist/`, and refuses one that drifted from this checkout).
 */
export const BUNDLE_EXTERNALS: readonly string[] = ['@anthropic-ai/claude-agent-sdk', 'zod', '@anthropic-ai/sdk', '@modelcontextprotocol/sdk'];

/** The agent's user: Claude Code refuses `bypassPermissions` as root. */
export const AGENT_USER = 'agent';
export const AGENT_UID = 10001;

/**
 * Claude Code's managed settings on Linux (the managed-settings docs: "Linux and WSL: /etc/claude-code/managed-settings.json").
 * Managed settings rank above every user, project and local settings file, and the Agent SDK loads them whatever
 * `settingSources` says. Written root-owned and world-readable (a file Claude Code cannot read is skipped), so the
 * agent's user cannot change it.
 * - `allowManagedHooksOnly`: only managed hooks run, "plus Agent SDK hooks" (settings reference): a settings file an
 *   agent plants in its config dir or repo adds no hook, while the harness's callback hooks still run.
 * - `enableAllProjectMcpServers: false`: a planted settings file cannot approve a repo's `.mcp.json` servers (the
 *   harness already runs with `strictMcpConfig`).
 * - `strictPluginOnlyCustomization: ['skills', 'agents']`: skills and agents come only from plugins, so neither the
 *   config dir's `skills/` and `agents/` nor a repo's `.claude/` adds any. The setting does not block "plugin-provided
 *   customizations" (its docs), which is how the harness delivers a session's skills. Hooks and MCP stay off the list:
 *   `allowManagedHooksOnly` and `strictMcpConfig` already cover them, and locking them may also stop the SDK's own.
 * Left out on purpose, as they may also stop the SDK's own servers or hooks (sandbox check): `allowedMcpServers` and
 * `allowManagedMcpServersOnly` (they govern `--mcp-config` servers, which is how the SDK passes the tree's servers),
 * `disableAllHooks`, and a `managed-mcp.json` (exclusive control of MCP servers).
 */
export const MANAGED_SETTINGS_PATH = '/etc/claude-code/managed-settings.json';
export const MANAGED_SETTINGS: Readonly<Record<string, unknown>> = {
  allowManagedHooksOnly: true, enableAllProjectMcpServers: false, strictPluginOnlyCustomization: ['skills', 'agents'],
};

export interface RunnerImage {
  dockerImage: string;
  arch: 'aarch64' | 'x86_64';
  setupCommands: string[];
}

const PLATFORM = { aarch64: { docker: 'linux/arm64', node: 'arm64' }, x86_64: { docker: 'linux/amd64', node: 'x64' } } as const;

/**
 * The runner's Dockerfile. Its build context holds the agent-host bundle as `dist/` (`npm run build -w
 * @glass-factory/agent-host`): `main.js`, its chunks, and the `package.json` and `package-lock.json` of the packages the
 * bundle keeps external (the Claude Agent SDK, which runs its own Claude Code binary, and its peers), installed with
 * `npm ci` in the builder stage for the runner's platform. Each setup command is one `RUN`, in order, in exec form
 * through `/bin/sh -c`, so any character in a command (a quote, a newline) reaches the shell as written. Setup commands
 * run as root (whatever user the runner's image ends on), before the agent's user exists; the image runs as that user,
 * with the image's own entrypoint cleared. Nothing secret is written into the image.
 */
export function renderRunnerDockerfile(runner: RunnerImage): string {
  const p = (PLATFORM as Record<string, (typeof PLATFORM)[keyof typeof PLATFORM]>)[runner.arch];
  if (p === undefined) throw new Error(`runner.arch: "${String(runner.arch)}" is not aarch64 or x86_64`);
  if (!/^[^\s]+$/.test(runner.dockerImage)) throw new Error(`runner.image: ${JSON.stringify(runner.dockerImage)} is not an image reference`);
  const settings = JSON.stringify(MANAGED_SETTINGS);
  if (settings.includes("'")) throw new Error('runner.managed-settings: the settings cannot be quoted for the shell');
  const node = `node-v${NODE_VERSION}-linux-${p.node}.tar.gz`;
  const dir = MANAGED_SETTINGS_PATH.slice(0, MANAGED_SETTINGS_PATH.lastIndexOf('/'));
  return [
    '# syntax=docker/dockerfile:1.7',
    '# Generated by renderRunnerDockerfile (@glass-factory/agent-host): the image of one runner on AgentCore Runtime.',
    '# Build context: the agent-host bundle as dist/ (npm run build -w @glass-factory/agent-host). No secret is baked in.',
    '',
    `# The pinned Node ${NODE_VERSION} binary, checked against its sha256, and the packages the bundle keeps external.`,
    `FROM --platform=${p.docker} ${BUILDER_IMAGE} AS gf`,
    `ADD --checksum=sha256:${NODE_SHA256[runner.arch]} https://nodejs.org/dist/v${NODE_VERSION}/${node} /tmp/node.tar.gz`,
    'RUN mkdir -p /opt/node && tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1 --no-same-owner && rm /tmp/node.tar.gz',
    'COPY dist/package.json dist/package-lock.json /opt/gf/',
    'RUN cd /opt/gf && PATH=/opt/node/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund',
    'COPY dist/ /opt/gf/',
    '',
    "# The runner's image and platform (S-092, S-098), then its setup commands, one RUN each, in order (S-096), as root.",
    `FROM --platform=${p.docker} ${runner.dockerImage}`,
    'USER root',
    ...runner.setupCommands.map((c) => `RUN ["/bin/sh", "-c", ${JSON.stringify(c)}]`),
    'COPY --from=gf /opt/node /opt/node',
    'COPY --from=gf /opt/gf /opt/gf',
    "# Claude Code's managed settings, root-owned and read-only to the agent: settings an agent plants cannot add hooks or MCP servers.",
    `RUN mkdir -p ${dir} && printf '%s\\n' '${settings}' > ${MANAGED_SETTINGS_PATH} && chown -R root:root ${dir} && chmod 0755 ${dir} && chmod 0644 ${MANAGED_SETTINGS_PATH}`,
    '# The agent runs as a user of its own: Claude Code refuses bypassPermissions as root.',
    `RUN if command -v useradd >/dev/null 2>&1; then useradd --uid ${AGENT_UID} --user-group --create-home --home-dir /home/${AGENT_USER} --shell /bin/sh ${AGENT_USER}; ` +
      `else addgroup -g ${AGENT_UID} ${AGENT_USER} && adduser -D -u ${AGENT_UID} -G ${AGENT_USER} -h /home/${AGENT_USER} -s /bin/sh ${AGENT_USER}; fi ` +
      `&& mkdir -p /work && chown ${AGENT_USER}:${AGENT_USER} /work`,
    `ENV PATH=/opt/node/bin:$PATH NODE_ENV=production HOME=/home/${AGENT_USER} GF_WORKDIR=/work`,
    `USER ${AGENT_USER}`,
    'WORKDIR /work',
    'EXPOSE 8080',
    'ENTRYPOINT []',
    'CMD ["node","/opt/gf/main.js"]',
    '',
  ].join('\n');
}
