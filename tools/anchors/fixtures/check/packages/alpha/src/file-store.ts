// A store that keeps widgets in a file. It carries S-T1, so it needs no tag.
import type { Store } from './port.ts';
import { helper } from './util/index.ts';

export class FileStore implements Store {
  constructor(private readonly file: string) {}
  get(key: string): string | undefined {
    return helper(`${this.file}:${key}`);
  }
}
