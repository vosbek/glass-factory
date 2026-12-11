import type { Store } from '@glass-factory/alpha';
export * from '@glass-factory/alpha';

export class MemoryStore implements Store {
  get(): string | undefined {
    return undefined;
  }
}
