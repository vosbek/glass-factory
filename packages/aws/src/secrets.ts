// A tree's secrets in Secrets Manager (S-041): a tree's factory.yaml lists secret names only, and the values live
// here, at `<prefix>/<tree>/<name>`, managed by the deployment and read at run time; they never enter a tree file.
// @anchor support: reads a tree's secret values from Secrets Manager by name, and all of them for redaction
import { BatchGetSecretValueCommand, GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
// The env module alone: the package entry would load the Agent SDK into every Lambda that reads a secret.
import { reservedSecretName } from '@glass-factory/harness-claude/env';

/** The characters Secrets Manager allows in a name, without `/`: a secret name is one segment under its tree. */
const SEGMENT = /^[A-Za-z0-9_+=.@-]+$/;
const segment = (s: string): boolean => SEGMENT.test(s) && s !== '.' && s !== '..';
const PREFIX = /^[A-Za-z0-9_+=.@-]+(\/[A-Za-z0-9_+=.@-]+)*$/;

export class SecretsManagerSecrets {
  private readonly base: string;

  constructor(
    prefix: string,
    tree: string,
    private readonly client: SecretsManagerClient,
  ) {
    if (!PREFIX.test(prefix) || prefix.split('/').some((p) => !segment(p))) throw new Error(`secret.bad-prefix: bad prefix "${prefix}"`);
    if (!segment(tree)) throw new Error(`secret.bad-tree: bad tree name "${tree}"`);
    this.base = `${prefix}/${tree}/`;
  }

  /**
   * The value of each named secret. Refuses a name that is not one plain segment (`secret.bad-name`), a name the
   * harness sets itself or never lets into a session (`secret.reserved-name`), a secret that does not exist
   * (`secret.missing`) and one with no text value (`secret.not-text`). Names are checked before anything is read.
   */
  async values(names: string[]): Promise<Record<string, string>> {
    for (const name of names) {
      if (!segment(name)) throw new Error(`secret.bad-name: "${name}" is not a secret name`);
      if (reservedSecretName(name)) throw new Error(`secret.reserved-name: secret "${name}" has the name of a variable the harness sets itself`);
    }
    const out: Record<string, string> = {};
    for (const name of names) {
      let res;
      try {
        res = await this.client.send(new GetSecretValueCommand({ SecretId: this.base + name }));
      } catch (e) {
        if (e instanceof Error && e.name === 'ResourceNotFoundException') throw new Error(`secret.missing: no secret "${name}" for this tree (${this.base}${name})`);
        throw e;
      }
      if (typeof res.SecretString !== 'string') throw new Error(`secret.not-text: secret "${name}" has no text value`);
      out[name] = res.SecretString;
    }
    return out;
  }

  /**
   * Every secret value under the tree's prefix, for redaction. The service's name filter is looser than a prefix,
   * so every returned name is checked against the prefix again. A secret the service lists but cannot return (an
   * `Errors` entry on any page) refuses the whole call (`secret.unreadable`): redaction must not fail open.
   */
  async all(): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(new BatchGetSecretValueCommand({ Filters: [{ Key: 'name', Values: [this.base] }], NextToken: token }));
      // A secret the batch could not read would go unredacted: refuse rather than return a partial list.
      const errors = page.Errors ?? [];
      if (errors.length > 0) {
        throw new Error(`secret.unreadable: ${errors.map((e) => `${e.SecretId ?? '?'} (${e.ErrorCode ?? 'error'})`).join(', ')}; the secrets of this tree cannot all be read for redaction`);
      }
      for (const s of page.SecretValues ?? []) {
        if (s.Name?.startsWith(this.base) && typeof s.SecretString === 'string' && s.SecretString !== '') out.push(s.SecretString);
      }
      token = page.NextToken;
    } while (token !== undefined);
    return out;
  }
}
