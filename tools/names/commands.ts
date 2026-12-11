// @anchor support: registers the forbidden-names and tree-names commands
import { register } from '../gf.ts';
import { runForbiddenNames } from './forbidden.ts';
import { runTreeNames } from './tree-names.ts';

register('forbidden-names', (args) => runForbiddenNames(args));
register('tree-names', (args) => runTreeNames(args));
