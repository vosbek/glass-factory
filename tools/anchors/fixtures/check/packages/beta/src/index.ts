// The beta package: statement S-T6 names the whole package as its carrier, so its modules need no tag.
import type { Store } from '@glass-factory/alpha';

export class MemoryStore implements Store {
  get(): string | undefined {
    return undefined;
  }
}
