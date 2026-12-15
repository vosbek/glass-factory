/// <reference types="vite/client" />
// The repository documents the Guide tab shows. The Markdown files stay where they are, the single source: the build
// reads each one as text (Vite's ?raw), so a build always carries the documents of its own commit and none can go
// stale. A link from one of them to another becomes its /guide/<slug> route; a link to any other file in the
// repository goes to that file on GitHub at main; anything else is text.
// @anchor support: the surface app's list of repository documents for the Guide tab, read as text at build time
import deviations from '../../../DEVIATIONS.md?raw';
import readme from '../../../README.md?raw';
import aws from '../../../docs/aws.md?raw';
import awsWorkerRoles from '../../../docs/aws-worker-roles.md?raw';
import conformance from '../../../docs/conformance.md?raw';
import migrationPrompt from '../../../docs/migration-prompt.md?raw';
import pocketCity from '../../../docs/pocket-city.md?raw';
import sandboxVerification from '../../../docs/sandbox-verification.md?raw';
import startHere from '../../../docs/start-here.md?raw';
import surface from '../../../docs/surface.md?raw';
import { REPO_URL, SPEC_URL } from './ui.ts';

export type Audience = 'use' | 'operate';

export interface GuideDoc {
  slug: string;
  /** The file's path from the repository root. */
  path: string;
  audience: Audience;
  /** One plain line on what the document is for. */
  blurb: string;
  text: string;
}

export const AUDIENCES: readonly [Audience, string, string][] = [
  ['use', 'Use and understand', 'For everyone: what Glass Factory is, how the room works and how we keep to the spec.'],
  ['operate', 'Install and operate', 'For engineers: deploying to AWS, checking a sandbox and running it day to day.'],
];

export const DOCS: readonly GuideDoc[] = [
  { slug: 'start-here', path: 'docs/start-here.md', audience: 'use', blurb: 'The order to do things in, how long each part takes, and what a team can do once the factory is up.', text: startHere },
  { slug: 'readme', path: 'README.md', audience: 'use', blurb: 'Glass Factory on one page: what it is and where everything lives.', text: readme },
  { slug: 'surface', path: 'docs/surface.md', audience: 'use', blurb: 'The shared room and its tabs: talk, start runs, answer gates and read the evidence.', text: surface },
  { slug: 'pocket-city', path: 'docs/pocket-city.md', audience: 'use', blurb: 'The demo recipe: a place name becomes a small drawn town, and a person approves it.', text: pocketCity },
  { slug: 'conformance', path: 'docs/conformance.md', audience: 'use', blurb: 'How we check, rule by rule, that Glass Factory follows the Open Factory Spec.', text: conformance },
  { slug: 'deviations', path: 'DEVIATIONS.md', audience: 'use', blurb: 'Every way Glass Factory differs from the spec, each with its reason and approval.', text: deviations },
  { slug: 'aws', path: 'docs/aws.md', audience: 'operate', blurb: 'How a deployment is laid out on AWS, how one run moves through it, and what it costs.', text: aws },
  { slug: 'aws-worker-roles', path: 'docs/aws-worker-roles.md', audience: 'operate', blurb: 'Giving a worker its own AWS role, and what the runtime does with it.', text: awsWorkerRoles },
  { slug: 'migration-prompt', path: 'docs/migration-prompt.md', audience: 'operate', blurb: 'The prompts that install Glass Factory in a work sandbox with Claude Code, part by part.', text: migrationPrompt },
  { slug: 'sandbox-verification', path: 'docs/sandbox-verification.md', audience: 'operate', blurb: 'The checks only real AWS can prove, to run in the sandbox after it is deployed.', text: sandboxVerification },
];

export const docBySlug = (slug: string): GuideDoc | undefined => DOCS.find((d) => d.slug === slug);
export const guidePath = (slug?: string): string => (slug ? `/guide/${slug}` : '/guide');

/** A document's title: its first level-one heading, or its file name. */
export function docTitle(doc: GuideDoc): string {
  const m = /^#\s+(.+?)\s*#*\s*$/m.exec(doc.text);
  return m ? m[1]!.replace(/[`*_]/g, '') : doc.path;
}

/**
 * Where a link written in `doc` goes: a heading on the same page, another listed document's route, the spec at its
 * pinned commit, or a file of this repository on GitHub. Null leaves the link as text.
 */
export function resolveLink(doc: GuideDoc, target: string): string | null {
  if (target === '') return null;
  if (target.startsWith('#')) return /^#[\w-]+$/.test(target) ? target : null;
  if (target.startsWith(SPEC_URL) || target.startsWith(REPO_URL)) return target;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null;
  let url: URL;
  try {
    url = new URL(target, `https://repo.invalid/${doc.path}`);
  } catch {
    return null;
  }
  if (url.host !== 'repo.invalid') return null;
  const file = decodeURIComponent(url.pathname.slice(1));
  const hash = /^#[\w-]+$/.test(url.hash) ? url.hash : '';
  const listed = DOCS.find((d) => d.path === file);
  if (listed) return `${guidePath(listed.slug)}${hash}`;
  if (file === '' || /[^\w./-]/.test(file)) return null;
  return `${REPO_URL}${file}${hash}`;
}
