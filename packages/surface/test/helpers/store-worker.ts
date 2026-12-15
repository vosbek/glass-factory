// A second process for store.test.ts: races an ifAbsent put, then makes `count` updates on one record, and prints
// whether its put won. Run as `node --import tsx store-worker.ts <file> <count>`.
import { FileCollection } from '../../src/store.ts';

const [file, count] = process.argv.slice(2);
const c = new FileCollection<{ id: string; n: number; by?: number }>(file!);
const won = await c.put({ id: 'race', n: 0, by: process.pid }, { ifAbsent: true });
for (let i = 0; i < Number(count); i++) await c.update('x', (r) => ({ ...r, n: r.n + 1 }));
process.stdout.write(JSON.stringify({ won }));
