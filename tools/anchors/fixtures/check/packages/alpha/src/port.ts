// The widget store port.
// @anchor deviation D-1 D-1: green widgets are kept behind this port
export interface Store {
  get(key: string): string | undefined;
}
