// A store that keeps widgets in a file.
// @anchor deviation D-1: caps
import type { Store } from './port.ts';
// @anchor support: a tag after the first import is ignored
import { helper } from './util/index.ts';

export const DEFAULT_FILE = 'widgets.json';

export function open(file: string = DEFAULT_FILE): FileStore {
  return new FileStore(file);
}

export class FileStore implements Store {
  constructor(private readonly file: string) {}
  get(key: string): string | undefined {
    return helper(`${this.file}:${key}`);
  }
}

class Internal {}
