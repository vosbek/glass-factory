import { describe, expect, it } from 'vitest';
import { scheduleName, toScheduleExpression } from '../lib/schedules.ts';

describe('toScheduleExpression', () => {
  it('turns a five-field UTC cron into EventBridge cron, with ? in exactly one day field', () => {
    expect(toScheduleExpression('0 9 * * *')).toBe('cron(0 9 * * ? *)');
    expect(toScheduleExpression('*/15 * * * *')).toBe('cron(0,15,30,45 * * * ? *)');
    expect(toScheduleExpression('30 2 1 * *')).toBe('cron(30 2 1 * ? *)');
    expect(toScheduleExpression('0 0 1,15 1-3 *')).toBe('cron(0 0 1,15 1-3 ? *)');
    expect(toScheduleExpression('5 4 * jan,jul *')).toBe('cron(5 4 * 1,7 ? *)');
    expect(toScheduleExpression('0 8-18/2 * * *')).toBe('cron(0 8,10,12,14,16,18 * * ? *)');
  });

  it('names the days of the week, so cron 0-7 (Sunday 0 and 7) never meets EventBridge 1-7 (Sunday 1)', () => {
    expect(toScheduleExpression('0 9 * * 1-5')).toBe('cron(0 9 ? * MON-FRI *)');
    expect(toScheduleExpression('0 9 * * 0')).toBe('cron(0 9 ? * SUN *)');
    expect(toScheduleExpression('0 9 * * 7')).toBe('cron(0 9 ? * SUN *)');
    expect(toScheduleExpression('0 9 * * 5-7')).toBe('cron(0 9 ? * SUN,FRI,SAT *)');
    expect(toScheduleExpression('0 9 * * sat,sun')).toBe('cron(0 9 ? * SUN,SAT *)');
    expect(toScheduleExpression('0 9 * * */2')).toBe('cron(0 9 ? * SUN,TUE,THU,SAT *)');
    expect(toScheduleExpression('0 9 * * MON-WED')).toBe('cron(0 9 ? * MON-WED *)');
  });

  it('turns the standard descriptors into cron or rate', () => {
    expect(toScheduleExpression('@hourly')).toBe('cron(0 * * * ? *)');
    expect(toScheduleExpression('@daily')).toBe('cron(0 0 * * ? *)');
    expect(toScheduleExpression('@midnight')).toBe('cron(0 0 * * ? *)');
    expect(toScheduleExpression('@weekly')).toBe('cron(0 0 ? * SUN *)');
    expect(toScheduleExpression('@monthly')).toBe('cron(0 0 1 * ? *)');
    expect(toScheduleExpression('@yearly')).toBe('cron(0 0 1 1 ? *)');
    expect(toScheduleExpression('@annually')).toBe('cron(0 0 1 1 ? *)');
    expect(toScheduleExpression('@every 1h')).toBe('rate(1 hour)');
    expect(toScheduleExpression('@every 90m')).toBe('rate(90 minutes)');
    expect(toScheduleExpression('@every 1h30m')).toBe('rate(90 minutes)');
    expect(toScheduleExpression('@every 120s')).toBe('rate(2 minutes)');
    expect(toScheduleExpression('@every 48h')).toBe('rate(2 days)');
    expect(toScheduleExpression('@every 1m')).toBe('rate(1 minute)');
  });

  it('refuses what EventBridge cannot express, naming the cron', () => {
    const refused: [string, RegExp][] = [
      // Standard cron fires when either day field matches; EventBridge needs ? in one of them.
      ['0 9 1 * 1', /both day-of-month and day-of-week/],
      ['0 9 */2 * */3', /both day-of-month and day-of-week/],
      ['0 9 * *', /five fields/],
      ['0 9 * * * *', /five fields/],
      ['60 9 * * *', /minute/],
      ['0 24 * * *', /hour/],
      ['0 9 32 * *', /day-of-month/],
      ['0 9 * 13 *', /month/],
      ['0 9 * * 8', /day-of-week/],
      ['0 9 L * *', /day-of-month/],
      ['0 9 * * 1#2', /day-of-week/],
      ['0 9 5-1 * *', /day-of-month/],
      ['*/0 * * * *', /minute/],
      ['@reboot', /descriptor/],
      ['@every 30s', /at least a minute/],
      ['@every 90s', /whole minutes/],
      ['@every soon', /duration/],
      ['', /five fields/],
    ];
    for (const [cron, why] of refused) {
      expect(() => toScheduleExpression(cron), cron).toThrow(new RegExp(`^schedule\\.cron: .*"${cron.replace(/[*?+.()$^|[\]{}\\/]/g, '\\$&')}"`));
      expect(() => toScheduleExpression(cron), cron).toThrow(why);
    }
  });

  it('names each schedule within Scheduler\'s rule (at most 64 of [0-9A-Za-z_.-]), distinct for each trigger', () => {
    const a = scheduleName('gf', { tree: 'acme', automation: 'nightly', schedule: null });
    const b = scheduleName('gf', { tree: 'acme', automation: 'nightly', schedule: 'early' });
    const long = scheduleName('gf', { tree: 'x'.repeat(60), automation: 'y'.repeat(60), schedule: 'z'.repeat(60) });
    for (const n of [a, b, long]) expect(n).toMatch(/^[0-9A-Za-z_.-]{1,64}$/);
    expect(a).not.toBe(b);
    expect(a.startsWith('gf-acme-nightly-')).toBe(true);
    expect(scheduleName('gf', { tree: 'acme', automation: 'nightly', schedule: null })).toBe(a);
  });
});
