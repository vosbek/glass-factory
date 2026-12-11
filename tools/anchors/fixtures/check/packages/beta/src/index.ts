// The beta package: statement S-T6 names the whole package as its carrier; each module still needs a tag.
// @anchor support: an in-memory widget store
import type { Store } from '@glass-factory/alpha';

export class MemoryStore implements Store {
  get(): string | undefined {
    return undefined;
  }
}
