// CloudWatch alarms on the dead-letter queues: a message in one is a permanent gap (a run event never stored, a
// schedule firing that never started its run), so one message is enough to alarm (final review M-9).
// @anchor support: alarms on the events and schedule dead-letter queues
import { Duration } from 'aws-cdk-lib';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import type { Queue } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** An alarm, in `scope`, when `queue` holds any message (its visible count over 0 in a 5-minute period). */
export function dlqAlarm(scope: Construct, id: string, queue: Queue, what: string): Alarm {
  return new Alarm(scope, id, {
    alarmDescription: `${what} reached the dead-letter queue; it is not retried. Read it, fix the cause, and redrive or delete it.`,
    metric: queue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: 'Maximum' }),
    threshold: 0, comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 1,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
}
