export type Level = 'error' | 'warning';

export interface Finding {
  rule: string;
  file: string;
  path?: string;
  message: string;
  spec: string;
  level: Level;
}
