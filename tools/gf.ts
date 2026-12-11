// @anchor support: the gf command line every tool registers its commands with
import { pathToFileURL } from 'node:url';

export type CommandRun = (args: string[]) => Promise<number>;

const commands = new Map<string, CommandRun>();

/** Register a `gf` subcommand. Later tasks call this to add their commands. */
export function register(name: string, run: CommandRun): void {
  if (commands.has(name)) throw new Error(`gf command already registered: ${name}`);
  commands.set(name, run);
}

/** Run the CLI. Resolves to the process exit code. */
export async function main(argv: string[]): Promise<number> {
  const [name, ...args] = argv;
  if (name === undefined || name === 'help' || name === '--help') {
    const names = [...commands.keys()].sort();
    process.stdout.write(`usage: gf <command> [...args]\n\ncommands:\n${['help', ...names].map((n) => `  ${n}`).join('\n')}\n`);
    return 0;
  }
  const run = commands.get(name);
  if (!run) {
    process.stderr.write(`unknown command: ${name}\n`);
    return 2;
  }
  return run(args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  import('./commands.ts').then(() => main(process.argv.slice(2))).then(
    (code) => { process.exitCode = code; },
    (e: unknown) => { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; },
  );
}
