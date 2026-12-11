// @anchor bogus: not a valid tag
// The widget command.
import { helper } from '../../packages/alpha/src/util/index.ts';
import { Store } from './missing.ts';

export function run(): string {
  return helper('widget');
}
