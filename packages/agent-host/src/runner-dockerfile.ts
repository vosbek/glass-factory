// The image of one runner on AgentCore Runtime: the runner's own image and platform (S-092, S-098), its setup commands
// (S-096), a pinned Node 22 binary and the agent-host bundle, Claude Code's managed settings, and the agent's user, which
// Claude Code and its tools run as through the gf-claude wrapper while the host stays root (L-20), with the host's own
// directories (the work root, the skills plugins, the model credentials) root-owned.
// @anchor deviation D-28 L-20: renders the Dockerfile of a runner's AgentCore runtime from the runner's image, arch and setup commands, with Claude Code's managed settings, root-owned host dirs, and the setpriv wrapper that runs Claude Code as the agent's user
import { createRequire } from 'node:module';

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
 * The root of the session dirs (`GF_WORKDIR`): root-owned, mode 0755. The host makes each session's working dir and
 * Claude Code config dir in it and gives each, alone, to the agent's user; the agent can make nothing beside them.
 */
export const WORK_ROOT = '/work';
/** Where the host makes each session's skills plugin: root-owned, mode 0755, read-only to the agent (L-20). */
export const PLUGIN_ROOT = '/var/lib/gf/plugins';
/** Where the host keeps each session's model-only profile (its credential_process file): root-owned, mode 0755 (L-20). */
export const CREDS_ROOT = '/run/gf-creds';
/**
 * Where a runner keeps the tree snapshots it fetched: root-owned, mode 0755, out of the world-writable `/tmp`, so no
 * agent can plant a path a fetch would write through.
 */
export const TREES_ROOT = '/var/lib/gf/trees';

/**
 * The reader the gf-model profile's `credential_process` runs (L-20): `gf-model-creds <session dir name>` prints
 * `<CREDS_ROOT>/<name>/model.json`. Root-owned, mode 0755, at a fixed path. The name must be letters, digits, `_` and `-`,
 * starting with a letter or digit (`--check`, the image build's check, is no name). Only `/bin/sh` and its builtins
 * (`case`, `[`, `read`, `printf`, `echo`): the same on Debian's dash and Alpine's busybox ash, with no other tool.
 */
export const GF_MODEL_CREDS_PATH = '/usr/local/bin/gf-model-creds';
export function gfModelCredsScript(root = CREDS_ROOT): string[] {
  if (!/^\/[A-Za-z0-9/._-]+$/.test(root)) throw new Error(`runner.model-creds: "${root}" is not a plain absolute path`);
  return [
    '#!/bin/sh',
    'case "$1" in',
    '  --check) echo "gf-model-creds ok"; exit 0 ;;',
    '  ""|[!A-Za-z0-9]*|*[!A-Za-z0-9_-]*) echo "gf-model-creds: not a session dir name" >&2; exit 2 ;;',
    'esac',
    `f="${root}/$1/model.json"`,
    '[ -f "$f" ] || { echo "gf-model-creds: nothing kept for this session" >&2; exit 1; }',
    'while IFS= read -r l || [ -n "$l" ]; do printf "%s\\n" "$l"; done < "$f"',
  ];
}

/**
 * The wrapper the Agent SDK launches in place of its bundled Claude Code (`pathToClaudeCodeExecutable`): it runs the
 * binary `GF_CLAUDE_BIN` names as the agent's user and group, with no supplementary groups and no way to gain
 * privileges back (`--no-new-privs`), so Claude Code and every tool it starts are uid 10001 while the host is root.
 * `setpriv` is named by its absolute path, which the image build checks (`UTIL_LINUX`): no `PATH` lookup. The SDK
 * spawns a path without a JavaScript extension directly, with the session's environment.
 */
export const GF_CLAUDE_PATH = '/usr/local/bin/gf-claude';
export const SETPRIV_PATH = '/usr/bin/setpriv';
export const GF_CLAUDE_SCRIPT = `exec ${SETPRIV_PATH} --reuid=${AGENT_UID} --regid=${AGENT_UID} --clear-groups --no-new-privs -- "$GF_CLAUDE_BIN" "$@"`;

/**
 * Installs util-linux, which has `setpriv`, with whichever package manager the runner's image has, and fails the build
 * unless `/usr/bin/setpriv` is there and runs (an image that has it only as `/bin/setpriv` gets a link to it). On
 * Alpine, `setpriv` is a package of its own.
 */
export const UTIL_LINUX = [
  'if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*;',
  'elif command -v apk >/dev/null 2>&1; then apk add --no-cache util-linux && (command -v setpriv >/dev/null 2>&1 || apk add --no-cache setpriv);',
  'elif command -v dnf >/dev/null 2>&1; then dnf install -y util-linux;',
  'elif command -v microdnf >/dev/null 2>&1; then microdnf install -y util-linux;',
  'elif command -v yum >/dev/null 2>&1; then yum install -y util-linux; fi',
  `&& { test -x ${SETPRIV_PATH} || ln -s /bin/setpriv ${SETPRIV_PATH}; } && ${SETPRIV_PATH} --version >/dev/null`,
].join(' ');

/**
 * The Claude Code binary the Agent SDK bundles for this platform (its optional package
 * `@anthropic-ai/claude-agent-sdk-linux-<arch>[-musl]`), found as the SDK finds it: the musl build first on a host without
 * glibc. The wrapper runs it (`GF_CLAUDE_BIN`). Refused (`runner.claude-binary`) when none is installed.
 */
export function bundledClaudeBin(o: { resolve?: (id: string) => string; platform?: string; arch?: string; musl?: boolean } = {}): string {
  const platform = o.platform ?? process.platform;
  const arch = o.arch ?? process.arch;
  const resolve = o.resolve ?? createRequire(import.meta.url).resolve;
  const musl = o.musl ?? (platform === 'linux' && (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime === undefined);
  if (platform !== 'linux') throw new Error(`runner.claude-binary: a runner is Linux; this host is ${platform}`);
  const pkg = '@anthropic-ai/claude-agent-sdk';
  const names = musl ? [`${pkg}-linux-${arch}-musl`, `${pkg}-linux-${arch}`] : [`${pkg}-linux-${arch}`, `${pkg}-linux-${arch}-musl`];
  for (const name of names) {
    try {
      return resolve(`${name}/claude`);
    } catch {
      // The next candidate.
    }
  }
  throw new Error(`runner.claude-binary: no Claude Code binary of the Agent SDK is installed for linux-${arch} (${names.join(', ')})`);
}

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
 * run as root (whatever user the runner's image ends on), before the agent's user exists. The image runs the host as
 * root, with the image's own entrypoint cleared; Claude Code and its tools run as the agent's user through the
 * gf-claude wrapper, so they cannot read the host's environment (`/proc/<pid>/environ` is its owner's, mode 0400),
 * write a file or directory the host owns, or signal it (L-20). They can read what is world-readable: the image, the
 * tree checkout, the skills plugins, and the model-only credentials of the container's sessions. `/work`,
 * `/var/lib/gf/plugins` and `/run/gf-creds` are root-owned, mode 0755. Nothing secret is written into the image.
 */
export function renderRunnerDockerfile(runner: RunnerImage): string {
  const p = (PLATFORM as Record<string, (typeof PLATFORM)[keyof typeof PLATFORM]>)[runner.arch];
  if (p === undefined) throw new Error(`runner.arch: "${String(runner.arch)}" is not aarch64 or x86_64`);
  if (!/^[^\s]+$/.test(runner.dockerImage)) throw new Error(`runner.image: ${JSON.stringify(runner.dockerImage)} is not an image reference`);
  const settings = JSON.stringify(MANAGED_SETTINGS);
  if (settings.includes("'")) throw new Error('runner.managed-settings: the settings cannot be quoted for the shell');
  const node = `node-v${NODE_VERSION}-linux-${p.node}.tar.gz`;
  const dir = MANAGED_SETTINGS_PATH.slice(0, MANAGED_SETTINGS_PATH.lastIndexOf('/'));
  const creds = gfModelCredsScript();
  if (creds.some((l) => l.includes("'"))) throw new Error('runner.model-creds: the reader cannot be quoted for the shell');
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
    '# The agent runs as a user of its own (Claude Code refuses bypassPermissions as root); the host\'s dirs stay root\'s, mode 0755 (L-20).',
    `RUN if command -v useradd >/dev/null 2>&1; then useradd --uid ${AGENT_UID} --user-group --create-home --home-dir /home/${AGENT_USER} --shell /bin/sh ${AGENT_USER}; ` +
      `else addgroup -g ${AGENT_UID} ${AGENT_USER} && adduser -D -u ${AGENT_UID} -G ${AGENT_USER} -h /home/${AGENT_USER} -s /bin/sh ${AGENT_USER}; fi ` +
      `&& mkdir -p ${WORK_ROOT} ${PLUGIN_ROOT} ${TREES_ROOT} ${CREDS_ROOT} && chown root:root ${WORK_ROOT} /var/lib/gf ${PLUGIN_ROOT} ${TREES_ROOT} ${CREDS_ROOT} `
      + `&& chmod 0755 ${WORK_ROOT} /var/lib/gf ${PLUGIN_ROOT} ${TREES_ROOT} ${CREDS_ROOT}`,
    '# util-linux for /usr/bin/setpriv, which drops Claude Code, its tools and the host\'s writes in the agent\'s dirs to the agent\'s user (L-20).',
    `RUN ${UTIL_LINUX}`,
    '# Claude Code, and every tool it starts, runs as the agent\'s user through this wrapper (the SDK\'s pathToClaudeCodeExecutable), never as root.',
    `RUN mkdir -p /usr/local/bin && printf '%s\\n' '#!/bin/sh' '${GF_CLAUDE_SCRIPT}' > ${GF_CLAUDE_PATH} && chown root:root ${GF_CLAUDE_PATH} && chmod 0755 ${GF_CLAUDE_PATH}`,
    '# The gf-model profile\'s credential_process: prints a session\'s model-only credentials, with /bin/sh builtins only; the build checks it runs.',
    `RUN printf '%s\\n' ${creds.map((l) => `'${l}'`).join(' ')} > ${GF_MODEL_CREDS_PATH} && chown root:root ${GF_MODEL_CREDS_PATH} && chmod 0755 ${GF_MODEL_CREDS_PATH} && test "$(${GF_MODEL_CREDS_PATH} --check)" = "gf-model-creds ok"`,
    `ENV PATH=/opt/node/bin:$PATH NODE_ENV=production HOME=/home/${AGENT_USER} GF_WORKDIR=${WORK_ROOT}`,
    '# The host stays root: a session\'s tools, as the agent\'s user, cannot read its environment (/proc/<pid>/environ), write its files or signal it.',
    'USER root',
    `WORKDIR ${WORK_ROOT}`,
    'EXPOSE 8080',
    'ENTRYPOINT []',
    'CMD ["node","/opt/gf/main.js"]',
    '',
  ].join('\n');
}
