import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { makeModelCallInterceptor, modelCallDepsFromEnv } from '../../src/lambdas/model-call.ts';
import type { InterceptorEvent, ModelCallRecord } from '../../src/lambdas/model-call.ts';
import { OFFLINE } from '../fakes.ts';
import { logs } from './support.ts';

// An application profile ARN in the AWS documentation's example account, invented id.
const ARN = 'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc123';
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64');
const PASS = { interceptorOutputVersion: '1.0', http: {} };
const SIGNED = {
  Authorization: 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261212/us-east-1/bedrock-agentcore/aws4_request, Signature=feedface',
  'X-Amz-Security-Token': 'session-token-example',
  'x-gf-run': 'run-0001', 'X-Gf-Session': 'sess%2F1',
};
const ctx = (requestId = 'req-1') => ({ awsRequestId: 'lambda-1', clientContext: { Custom: { REQUEST_ID: requestId, GATEWAY_ARN: 'gw' } } });

function rig(o: { fail?: boolean; hang?: boolean } = {}) {
  const client = new SQSClient(OFFLINE);
  const sqs = mockClient(client);
  sqs.on(SendMessageCommand).callsFake(async () => {
    if (o.hang) return new Promise(() => undefined);
    if (o.fail) throw Object.assign(new Error('throttled'), { name: 'ThrottlingException', $metadata: {} });
    return { MessageId: 'm-1' };
  });
  const l = logs();
  const intercept = makeModelCallInterceptor({ sqs: client, queueUrl: 'https://sqs.example/gf-events.fifo', log: l.log, clock: () => new Date('2026-12-12T10:00:00.000Z'), sendTimeoutMs: 50 });
  const sent = () => sqs.commandCalls(SendMessageCommand).map((c) => c.args[0].input);
  const records = () => sent().map((i) => JSON.parse(i.MessageBody!) as ModelCallRecord);
  return { intercept, sent, records, logs: l };
}

/** A streamed batch of a Bedrock InvokeModelWithResponseStream call, as the gateway decodes it. */
const invokeStream = (events: { event?: string; data: unknown }[], headers: Record<string, string> = SIGNED): InterceptorEvent => ({
  interceptorInputVersion: '1.0',
  http: {
    gatewayRequest: { path: `/model/${encodeURIComponent(ARN)}/invoke-with-response-stream`, httpMethod: 'POST', headers, body: b64({ messages: [{ role: 'user', content: 'secret prompt' }] }) },
    gatewayResponse: { statusCode: 200, headers: { 'Content-Type': 'application/vnd.amazon.eventstream' }, contentType: 'application/vnd.amazon.eventstream', isStreamingResponse: true, events },
  },
});

describe('model-call interceptor', () => {
  it('emits one model.call record per Bedrock stream, from its invocation metrics: model, tokens, latency, run and session from the request headers', async () => {
    const r = rig();
    const start = invokeStream([
      { event: 'chunk', data: { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1200, output_tokens: 1 } } } },
      { event: 'chunk', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } },
    ]);
    // A batch is passed through unchanged, and a batch without the end of the call sends nothing.
    expect(await r.intercept(start, ctx())).toEqual(PASS);
    expect(r.sent()).toEqual([]);
    const end = invokeStream([
      { event: 'chunk', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } } },
      { event: 'chunk', data: { type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 1200, outputTokenCount: 42, invocationLatency: 2345, firstByteLatency: 321 } } },
    ]);
    expect(await r.intercept(end, ctx())).toEqual(PASS);
    expect(r.records()).toEqual([{
      kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'invoke-with-response-stream', model: ARN, status: 200,
      inputTokens: 1200, outputTokens: 42, latencyMs: 2345, firstByteMs: 321, run: 'run-0001', session: 'sess/1', request: 'req-1',
    }]);
    const [msg] = r.sent();
    expect(msg!.QueueUrl).toBe('https://sqs.example/gf-events.fifo');
    expect(msg!.MessageGroupId).toBe('model.call');
    // A retried invocation for the same gateway request is the same message: SQS drops the repeat.
    expect(msg!.MessageDeduplicationId).toMatch(/^[0-9a-f]{64}$/);
    await r.intercept(end, ctx());
    expect(r.sent()[1]!.MessageDeduplicationId).toBe(msg!.MessageDeduplicationId);
  });

  it('never sends a prompt, a signature or a session token', async () => {
    const r = rig();
    await r.intercept(invokeStream([{ event: 'chunk', data: { type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 1, outputTokenCount: 1, invocationLatency: 1 } } }]), ctx());
    const text = JSON.stringify(r.sent()) + r.logs.text();
    for (const s of ['secret prompt', 'feedface', 'AKIDEXAMPLE', 'session-token-example']) expect(text).not.toContain(s);
  });

  it('a messages-API stream emits at its message_delta, with the model from the request body', async () => {
    const r = rig();
    const e: InterceptorEvent = {
      interceptorInputVersion: '1.0',
      http: {
        gatewayRequest: { path: '/v1/messages', httpMethod: 'POST', headers: { 'X-Gf-Run': 'run-2', 'X-Gf-Session': 's-2' }, body: b64({ model: ARN, stream: true, messages: [] }) },
        gatewayResponse: {
          statusCode: 200, contentType: 'text/event-stream', isStreamingResponse: true,
          events: [{ event: 'message_delta', data: { type: 'message_delta', usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 4 } } }, { event: 'message_stop', data: { type: 'message_stop' } }],
        },
      },
    };
    expect(await r.intercept(e, ctx('req-2'))).toEqual(PASS);
    expect(r.records()).toEqual([{
      kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'messages', model: ARN, status: 200,
      inputTokens: 10, outputTokens: 7, cacheReadTokens: 4, latencyMs: null, run: 'run-2', session: 's-2', request: 'req-2',
    }]);
  });

  it('a buffered response emits from its usage, with the latency Bedrock reports in its headers', async () => {
    const r = rig();
    const e: InterceptorEvent = {
      interceptorInputVersion: '1.0',
      http: {
        gatewayRequest: { path: `/model/${encodeURIComponent(ARN)}/invoke`, httpMethod: 'POST', body: b64({ messages: [] }) },
        gatewayResponse: {
          statusCode: 200, contentType: 'application/json', isStreamingResponse: false,
          headers: { 'X-Amzn-Bedrock-Invocation-Latency': '812', 'X-Amzn-Bedrock-Input-Token-Count': '30', 'X-Amzn-Bedrock-Output-Token-Count': '9' },
          body: b64({ type: 'message', model: 'claude-haiku-5-5', usage: { input_tokens: 30, output_tokens: 9 } }),
        },
      },
    };
    expect(await r.intercept(e, ctx('req-3'))).toEqual(PASS);
    // No headers were passed (passRequestHeaders off, or a caller without them): run and session are null.
    expect(r.records()).toEqual([{
      kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'invoke', model: ARN, status: 200,
      inputTokens: 30, outputTokens: 9, latencyMs: 812, run: null, session: null, request: 'req-3',
    }]);
  });

  it('a 200 response whose body is an UnknownOperationException becomes a 400, so the caller sees an error and does not retry', async () => {
    const r = rig();
    const e: InterceptorEvent = {
      interceptorInputVersion: '1.0',
      http: {
        gatewayRequest: { path: '/v1/messages', httpMethod: 'POST', body: b64({ model: ARN }) },
        gatewayResponse: { statusCode: 200, contentType: 'application/json', isStreamingResponse: false, body: b64({ __type: 'UnknownOperationException', message: null }) },
      },
    };
    expect(await r.intercept(e, ctx('req-4'))).toEqual({ interceptorOutputVersion: '1.0', http: { transformedGatewayResponse: { statusCode: 400 } } });
    expect(r.records()).toMatchObject([{ kind: 'model.call', status: 400, error: 'UnknownOperationException', inputTokens: null, outputTokens: null }]);
  });

  it('a failed or hung send never fails the model call: the response passes and the failure is logged', async () => {
    const end = invokeStream([{ event: 'chunk', data: { 'amazon-bedrock-invocationMetrics': { inputTokenCount: 1, outputTokenCount: 1, invocationLatency: 1 } } }]);
    for (const o of [{ fail: true }, { hang: true }]) {
      const r = rig(o);
      expect(await r.intercept(end, ctx())).toEqual(PASS);
      expect(r.logs.lines).toMatchObject([{ lambda: 'model-call', error: expect.stringMatching(/^telemetry\.send-failed/) }]);
    }
    // An event the function cannot read passes too.
    const r = rig();
    expect(await r.intercept({} as InterceptorEvent, ctx())).toEqual(PASS);
    expect(await r.intercept({ interceptorInputVersion: '1.0', http: { gatewayRequest: { path: '/x', httpMethod: 'POST', body: '%%%' }, gatewayResponse: { statusCode: 200, isStreamingResponse: false, body: '%%%' } } }, ctx())).toEqual(PASS);
    expect(r.sent()).toEqual([]);
  });

  it('needs the events queue URL', () => {
    expect(() => modelCallDepsFromEnv({ AWS_REGION: 'us-east-1' })).toThrow(/GF_EVENTS_QUEUE_URL/);
  });
});
