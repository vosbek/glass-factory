import { register } from '../gf.ts';
import { runStatements } from './statements.ts';

register('statements', (args) => runStatements(args));
