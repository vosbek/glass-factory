import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { describe, expect, it } from 'vitest';
import { handler, makeModelCallInterceptor, modelCallDepsFromEnv } from '../../src/lambdas/model-call.ts';
import type { InterceptorEvent, ModelCallRecord } from '../../src/lambdas/model-call.ts';
import { OFFLINE } from '../fakes.ts';
import { logs } from './support.ts';

// An application profile ARN in the AWS documentation's example account, invented id.
const ARN = 'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc123';
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64');
const PASS = { interceptorOutputVersion: '1.0', http: {} };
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
const invokeStream = (events: { event?: string; data: unknown }[]): InterceptorEvent => ({
  interceptorInputVersion: '1.0',
  http: {
    gatewayRequest: { path: `/model/${encodeURIComponent(ARN)}/invoke-with-response-stream`, httpMethod: 'POST', body: b64({ messages: [{ role: 'user', content: 'secret prompt' }] }) },
    gatewayResponse: { statusCode: 200, headers: { 'Content-Type': 'application/vnd.amazon.eventstream' }, contentType: 'application/vnd.amazon.eventstream', isStreamingResponse: true, events },
  },
});

describe('model-call interceptor', () => {
  it('emits one model.call record per Bedrock stream, from its invocation metrics: model (from the path), tokens and latency', async () => {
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
      inputTokens: 1200, outputTokens: 42, latencyMs: 2345, firstByteMs: 321, request: 'req-1',
    }]);
    const [msg] = r.sent();
    expect(msg!.QueueUrl).toBe('https://sqs.example/gf-events.fifo');
    // A retried invocation for the same gateway request is the same message: SQS drops the repeat. Order does not
    // matter, so each record is a message group of its own: one that fails never holds the others back.
    expect(msg!.MessageDeduplicationId).toMatch(/^[0-9a-f]{64}$/);
    expect(msg!.MessageGroupId).toBe(msg!.MessageDeduplicationId);
    await r.intercept(end, ctx());
    expect(r.sent()[1]!.MessageDeduplicationId).toBe(msg!.MessageDeduplicationId);
  });

  it('reads the Bedrock chunk as Bedrock sends it, {bytes: <base64 JSON>}, and logs a stream end with no usage once', async () => {
    const r = rig();
    const chunk = (v: unknown) => ({ event: 'chunk', data: { bytes: b64(v) } });
    await r.intercept(invokeStream([
      chunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }),
      chunk({ type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 7, outputTokenCount: 3, invocationLatency: 99, firstByteLatency: 12 } }),
    ]), ctx('req-b'));
    expect(r.records()).toMatchObject([{ operation: 'invoke-with-response-stream', model: ARN, inputTokens: 7, outputTokens: 3, latencyMs: 99, firstByteMs: 12, request: 'req-b' }]);
    // A stream that ends with no metrics sends nothing, and says so once, never silently.
    const quiet = rig();
    expect(await quiet.intercept(invokeStream([chunk({ type: 'message_delta', usage: { output_tokens: 3 } }), chunk({ type: 'message_stop' })]), ctx('req-q'))).toEqual(PASS);
    expect(quiet.sent()).toEqual([]);
    expect(quiet.logs.lines).toEqual([{ lambda: 'model-call', request: 'req-q', error: 'telemetry.no-usage', operation: 'invoke-with-response-stream' }]);
  });

  it('never sends a prompt, a header value or the request body', async () => {
    const r = rig();
    const e = invokeStream([{ event: 'chunk', data: { type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 1, outputTokenCount: 1, invocationLatency: 1 } } }]);
    // Should the gateway pass headers after all, none is read.
    e.http!.gatewayRequest!.headers = { Authorization: 'AWS4-HMAC-SHA256 Signature=feedface', 'X-Amz-Security-Token': 'session-token-example' };
    await r.intercept(e, ctx());
    const text = JSON.stringify(r.sent()) + r.logs.text();
    for (const s of ['secret prompt', 'feedface', 'session-token-example']) expect(text).not.toContain(s);
  });

  it('a messages-API stream emits at its message_delta; the model is in its body, which is never read, so it is null', async () => {
    const r = rig();
    const e: InterceptorEvent = {
      interceptorInputVersion: '1.0',
      http: {
        gatewayRequest: { path: '/v1/messages', httpMethod: 'POST', body: b64({ model: ARN, stream: true, messages: [] }) },
        gatewayResponse: {
          statusCode: 200, contentType: 'text/event-stream', isStreamingResponse: true,
          events: [{ event: 'message_delta', data: { type: 'message_delta', usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 4 } } }, { event: 'message_stop', data: { type: 'message_stop' } }],
        },
      },
    };
    expect(await r.intercept(e, ctx('req-2'))).toEqual(PASS);
    expect(r.records()).toEqual([{
      kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'messages', model: null, status: 200,
      inputTokens: 10, outputTokens: 7, cacheReadTokens: 4, latencyMs: null, request: 'req-2',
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
    expect(r.records()).toEqual([{
      kind: 'model.call', time: '2026-12-12T10:00:00.000Z', operation: 'invoke', model: ARN, status: 200,
      inputTokens: 30, outputTokens: 9, latencyMs: 812, request: 'req-3',
    }]);
  });

  it('a 200 response whose body is an UnknownOperationException becomes a 400 with that body, so the caller sees the error and does not retry', async () => {
    const r = rig();
    const body = b64({ __type: 'UnknownOperationException', message: null });
    const e: InterceptorEvent = {
      interceptorInputVersion: '1.0',
      http: {
        gatewayRequest: { path: '/v1/messages', httpMethod: 'POST', body: b64({ model: ARN }) },
        gatewayResponse: { statusCode: 200, contentType: 'application/json', isStreamingResponse: false, body },
      },
    };
    // The body stays: the harness recognises the fault by its text (harness.gateway-unknown-operation).
    expect(await r.intercept(e, ctx('req-4'))).toEqual({ interceptorOutputVersion: '1.0', http: { transformedGatewayResponse: { statusCode: 400, body, contentType: 'application/json' } } });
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

  it('needs the events queue URL, and a function that cannot start still passes every response', async () => {
    expect(() => modelCallDepsFromEnv({ AWS_REGION: 'us-east-1' })).toThrow(/GF_EVENTS_QUEUE_URL/);
    // This test process has no GF_EVENTS_QUEUE_URL: the live handler failed to start, and still never fails a call.
    expect(process.env.GF_EVENTS_QUEUE_URL).toBeUndefined();
    expect(await handler(invokeStream([]), ctx())).toEqual(PASS);
  });
});
