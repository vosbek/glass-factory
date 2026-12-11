import { register } from '../gf.ts';
import { runDeviations } from './deviations.ts';
import { runStatements } from './statements.ts';

register('statements', (args) => runStatements(args));
register('deviations', (args) => runDeviations(args));
