// @anchor support: registers the statements and deviations commands
import { register } from '../gf.ts';
import { runDeviationsApprovals } from './approvals.ts';
import { runDeviations } from './deviations.ts';
import { runStatements } from './statements.ts';

register('statements', (args) => runStatements(args));
register('deviations', (args) => runDeviations(args));
register('deviations-approvals', (args) => runDeviationsApprovals(args));
