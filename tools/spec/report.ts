// Render a SpecChange as the markdown report a pull request carries: a five-line summary, then what changed,
// statements affected, new normative statements, impact on trees and fixtures, what we must do, and commits.
// @anchor support: renders a spec change as the report a spec-watch pull request carries
import type { Rank, SpecChange } from './watch.ts';

const short = (sha: string) => sha.slice(0, 7);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A table cell: one line, pipes escaped. */
const cell = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
/** A code fence longer than any backtick run inside `lines`. */
const fenceFor = (lines: string[]) => '`'.repeat(Math.max(3, ...lines.map((l) => Math.max(0, ...(l.match(/`+/g) ?? []).map((r) => r.length + 1)))));
const RANK_LABEL: Record<Rank, string> = { breaking: 'Breaking', 'new-feature': 'New feature', wording: 'Wording' };

export function renderReport(change: SpecChange): string {
  const out: string[] = [];
  const count = (r: Rank) => change.actions.filter((a) => a.rank === r).length;
  const { from, to } = change.schemaVersion;

  if (!change.pinnedFound) {
    out.push(`The pinned commit ${change.pinned} is not in upstream history; compared against the current upstream only.`, '');
  }
  out.push(
    `# Spec change report: ${short(change.pinned)} → ${short(change.upstream)}`,
    '',
    `- **Versions:** schemaVersion ${from === to ? `${from} (unchanged)` : `${from} → ${to}`}; pinned ${short(change.pinned)}, upstream ${short(change.upstream)}`,
    `- **Commits:** ${change.pinnedFound ? `${plural(change.commits.length, 'upstream commit')} since the pin` : 'unknown: the pinned commit is not in upstream history'}`,
    `- **Breaking:** ${count('breaking')}`,
    `- **New features:** ${count('new-feature')}`,
    `- **Wording:** ${count('wording')}`,
    '',
  );

  // What changed
  out.push('## What changed', '');
  if (change.newUpstreamPaths.length) {
    const why = change.pinnedFound ? '' : ' (the pin is missing upstream, so every top-level path we do not vendor is listed)';
    out.push(`New upstream files, not vendored: ${change.newUpstreamPaths.map((p) => `\`${p}\``).join(', ')}${why}.`, '');
  }
  if (!change.files.length) out.push('No vendored file changed.', '');
  else {
    out.push('| File | Change |', '| --- | --- |', ...change.files.map((f) => `| \`${f.path}\` | ${f.change} |`), '');
    for (const s of change.sections) {
      const body = [...s.removed.map((l) => `- ${l}`), ...s.added.map((l) => `+ ${l}`)];
      out.push(`### ${s.heading}`, '');
      if (body.length) {
        const fence = fenceFor(body);
        out.push(`${fence}diff`, ...body, fence, '');
      }
      if (s.moved?.length) out.push('Moved, text unchanged:', '', ...s.moved.map((m) => `- ${m}`), '');
    }
    const quiet = change.files.filter((f) => !change.sections.some((s) => s.heading.startsWith(f.path)));
    if (quiet.length) out.push(`Binary or not line-compared: ${quiet.map((f) => `\`${f.path}\``).join(', ')}.`, '');
  }

  // Statements affected
  out.push('## Statements affected', '');
  const touched = change.statements.filter((s) => s.state !== 'unchanged');
  const unchanged = change.statements.length - touched.length;
  if (!touched.length) out.push(`None: all ${change.statements.length} mapped statements read the same upstream.`, '');
  else {
    out.push('| Statement | State | Status | Was | Now |', '| --- | --- | --- | --- | --- |');
    for (const s of touched) {
      const now = s.state === 'removed' ? '—' : `${s.newSource ?? '?'}${s.text ? `: ${s.text}` : ''}`;
      out.push(`| ${s.id} | ${s.state} | ${s.status ?? ''} | ${cell(s.source ?? '')} | ${cell(now)} |`);
    }
    out.push('', `${plural(unchanged, 'other statement')} unchanged.`, '');
  }

  // New normative statements
  out.push('## New normative statements', '');
  if (!change.newNormative.length) out.push('None.', '');
  else out.push(...change.newNormative.map((n) => `- \`${n.source}\`: ${n.text}`), '');

  // Impact on trees and fixtures
  out.push('## Impact on trees and fixtures', '');
  if (!change.treeImpact.length) out.push('No trees checked.', '');
  else {
    out.push('Each tree validated against the upstream schemas; only findings it did not have against the pinned schemas are listed.', '');
    out.push('| Tree | Result | New findings |', '| --- | --- | --- |');
    for (const t of change.treeImpact) {
      const errors = t.findings.filter((f) => f.level === 'error').length;
      const shown = t.findings.slice(0, 3).map((f) => `${f.level} ${f.rule} ${f.file}${f.path ? `[${f.path}]` : ''}: ${f.message}`);
      if (t.findings.length > 3) shown.push(`and ${t.findings.length - 3} more`);
      out.push(`| \`${t.tree}\` | ${errors ? 'fails' : 'ok'} | ${cell(shown.join('; ')) || '—'} |`);
    }
    out.push('');
  }

  // What we must do
  out.push('## What we must do', '');
  change.actions.forEach((a, i) => out.push(`${i + 1}. **${RANK_LABEL[a.rank]}:** ${a.text}`));
  out.push('');

  // Commits
  out.push('## Commits', '');
  if (!change.pinnedFound) out.push(`None listed: the pinned commit ${short(change.pinned)} is not in upstream history, so there is no range to list.`);
  else if (!change.commits.length) out.push('None.');
  else out.push(...change.commits.map((c) => `- \`${short(c.sha)}\` ${c.date.slice(0, 10)} ${c.subject}`));
  out.push('');
  return out.join('\n');
}
