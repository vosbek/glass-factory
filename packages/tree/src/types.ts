// @anchor support: the Tree, Doc, Skill and Finding types shared by the tree package and the tools
export type Level = 'error' | 'warning';

export interface Finding {
  rule: string;
  file: string;
  path?: string;
  message: string;
  spec: string;
  level: Level;
}

/** A skill: a directory holding a SKILL.md (SPEC.md §4, Skills Precedence). */
export interface Skill {
  name: string;
  /** Tree-relative directory, forward slashes. */
  dir: string;
  meta: Record<string, unknown>;
  body: string;
  /** File names directly inside `<dir>/scripts/`, sorted. */
  scripts: string[];
}

/** A Markdown file with YAML frontmatter (SPEC.md §3). */
export interface Doc {
  meta: Record<string, unknown>;
  body: string;
}

/** An OFS tree as read from disk. Reading never validates. */
export interface Tree {
  name: string;
  /** Absolute path of the directory holding factory.yaml. */
  root: string;
  factory: Record<string, unknown>;
  workers: Record<string, Doc & { dir: string; skills: Skill[] }>;
  skills: Skill[];
  automations: Record<string, Doc>;
  runners: Record<string, unknown>;
  scorers: Record<string, Doc>;
  benchmarks: Record<string, { suite: unknown; tasks: Record<string, unknown> }>;
  webhooks: Record<string, unknown>;
  /** Every regular file in the tree, tree-relative, forward slashes, sorted. Excludes .git and symlinks. */
  files: string[];
  /** Findings raised while reading: `parse` errors, and `tree.symlink` and `tree.ignored` warnings. */
  parseErrors: Finding[];
}
