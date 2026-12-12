// The anchor of every CDK resource: which spec statements or DEVIATIONS.md entries it carries, or `support`. The
// anchors graph (Task 11) reads it from the synthesized templates, so every resource has it as resource Metadata
// (`glass-factory:anchor`, any resource type) and, where the resource takes tags, as a tag AWS shows as well.
// @anchor support: tags every CDK resource with the statements or deviations it carries
import { Annotations, CfnResource, TagManager } from 'aws-cdk-lib';
import type { IAspect } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';

export const ANCHOR_TAG = 'glass-factory:anchor';

const ID = /^(S-\d{3}|[DL]-[1-9]\d*)$/;
const anchors = new WeakMap<IConstruct, string>();

/**
 * Anchors `construct` and every resource under it (an anchor further down wins): to statement or deviation ids (`S-042`,
 * `D-1`, `L-12`), joined by a space, or to `support` for a resource no statement asks for itself.
 */
export function anchor<T extends IConstruct>(construct: T, ids: string[] | 'support'): T {
  if (ids !== 'support') {
    if (ids.length === 0) throw new Error(`anchor: ${construct.node.path} names no statement or deviation; use 'support'`);
    const bad = ids.filter((i) => !ID.test(i));
    if (bad.length > 0) throw new Error(`anchor: ${construct.node.path} names ${bad.join(', ')}, not statement or deviation ids`);
  }
  anchors.set(construct, ids === 'support' ? 'support' : [...new Set(ids)].join(' '));
  return construct;
}

/** The anchor that applies to a construct: its own, or the nearest scope's. */
export function anchorOf(c: IConstruct): string | undefined {
  for (const s of [...c.node.scopes].reverse()) {
    const a = anchors.get(s);
    if (a !== undefined) return a;
  }
  return undefined;
}

/**
 * Writes each resource's anchor into the template: Metadata on every `CfnResource`, and a tag on those that take tags.
 * A resource with no anchor is an error annotation (the app test fails on it).
 */
export class AnchorAspect implements IAspect {
  visit(node: IConstruct): void {
    if (!CfnResource.isCfnResource(node)) return;
    const a = anchorOf(node);
    if (a === undefined) {
      Annotations.of(node).addError(`${ANCHOR_TAG}: ${node.node.path} (${node.cfnResourceType}) has no anchor; call anchor() on it or a scope`);
      return;
    }
    node.addMetadata(ANCHOR_TAG, a);
    if (TagManager.isTaggable(node)) node.tags.setTag(ANCHOR_TAG, a, 1000, true);
    else if (TagManager.isTaggableV2(node)) node.cdkTagManager.setTag(ANCHOR_TAG, a, 1000, true);
  }
}
