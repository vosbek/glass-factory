// The widget store port: what acmecorp's widget code talks to.
export interface Store {
  get(key: string): string | undefined;
}

export type Key = string;

interface Hidden {
  x: number;
}
