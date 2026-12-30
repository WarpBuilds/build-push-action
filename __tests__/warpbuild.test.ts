import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';
import * as http from 'node:http';

const hoistedMocks = vi.hoisted(() => ({
  savedStates: {} as Record<string, string>
}));

vi.mock('@actions/core', () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  group: vi.fn(async <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn()),
  saveState: vi.fn((name: string, value: unknown) => {
    hoistedMocks.savedStates[name] = String(value);
  }),
  getState: vi.fn((name: string) => hoistedMocks.savedStates[name] ?? '')
}));

import {WarpBuildApiError, WarpBuildRemoteBuilders} from '../src/warpbuild.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

interface MockRouteStep {
  status: number;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

const DEFAULT_BUILDER_INSTANCE = {
  id: 'builder-1',
  request_id: 'req-1',
  arch: 'amd64',
  metadata: {
    host: '127.0.0.1:2376',
    ca: '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----',
    client_cert: '-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----',
    client_key: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----'
  },
  status: 'assigned'
};

describe('WarpBuildRemoteBuilders', () => {
  let server: http.Server;
  let baseUrl: string;
  let requests: RecordedRequest[] = [];
  let assignSteps: MockRouteStep[] = [];
  let detailsSteps: MockRouteStep[] = [];
  let completeSteps: MockRouteStep[] = [];
  let virtualNow = 0;
  let recordedSleeps: number[] = [];
  let originalApiDomain: string | undefined;
  let originalRunnerToken: string | undefined;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  function installVirtualSleepClock(): void {
    virtualNow = 0;
    recordedSleeps = [];
    vi.spyOn(Date, 'now').mockImplementation(() => virtualNow);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const delay = typeof ms === 'number' ? ms : 0;
      const stack = new Error().stack || '';
      if (stack.includes('warpbuild.ts')) {
        recordedSleeps.push(delay);
        virtualNow += delay;
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) {
            fn(...args);
          }
        });
        return {
          __virtualCancel: () => {
            cancelled = true;
          }
        } as unknown as NodeJS.Timeout;
      }
      return realSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer => {
      if (timer && typeof timer === 'object' && '__virtualCancel' in timer) {
        (timer as {__virtualCancel: () => void}).__virtualCancel();
        return;
      }
      realClearTimeout(timer as NodeJS.Timeout);
    }) as typeof clearTimeout);
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsedBody: unknown = raw;
        if (raw) {
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            parsedBody = raw;
          }
        }

        requests.push({
          method: req.method || '',
          url: req.url || '',
          headers: req.headers,
          body: parsedBody
        });

        let step: MockRouteStep | undefined;
        if (req.url === '/api/v1/builders/assign') {
          step = assignSteps.shift() ?? {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}};
        } else if (req.url?.endsWith('/details')) {
          step = detailsSteps.shift() ?? {status: 200, body: {...DEFAULT_BUILDER_INSTANCE, status: 'ready'}};
        } else if (req.url === '/api/v1/builder-session-requests/complete') {
          step = completeSteps.shift() ?? {status: 200, body: {ok: true}};
        } else {
          step = {status: 404, body: {message: 'Route not found'}};
        }

        res.writeHead(step.status, {'Content-Type': 'application/json', ...(step.headers || {})});
        if (step.rawBody !== undefined) {
          res.end(step.rawBody);
        } else {
          res.end(JSON.stringify(step.body ?? {}));
        }
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local simulation HTTP server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests = [];
    assignSteps = [];
    detailsSteps = [];
    completeSteps = [];
    hoistedMocks.savedStates = {};
    originalApiDomain = process.env.WARPBUILD_API_DOMAIN;
    originalRunnerToken = process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN;
    process.env.WARPBUILD_API_DOMAIN = baseUrl;
    delete process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalApiDomain === undefined) {
      delete process.env.WARPBUILD_API_DOMAIN;
    } else {
      process.env.WARPBUILD_API_DOMAIN = originalApiDomain;
    }
    if (originalRunnerToken === undefined) {
      delete process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN;
    } else {
      process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN = originalRunnerToken;
    }
  });

  describe('input validation', () => {
    test('rejects empty or whitespace-only profile names before making network requests', () => {
      expect(() => new WarpBuildRemoteBuilders({profileNames: '', apiKey: 'test-key'})).toThrow('Profile name is required');
      expect(() => new WarpBuildRemoteBuilders({profileNames: ' ,  ', apiKey: 'test-key'})).toThrow('Profile name is required');
      expect(requests).toHaveLength(0);
    });

    test('rejects missing API key on non-WarpBuild runners', () => {
      expect(() => new WarpBuildRemoteBuilders({profileNames: 'default'})).toThrow('API key is required for non-WarpBuild runners');
      expect(requests).toHaveLength(0);
    });
  });

  describe('permanent vs transient assignment error classification', () => {
    test.each([400, 401, 403, 404, 422, 501])('fails immediately without retry on permanent HTTP %i', async status => {
      installVirtualSleepClock();
      assignSteps = [
        {status, body: {message: `permanent ${status}`}},
        {status, body: {message: `permanent ${status}`}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'bad-key', timeout: 30000});

      const error = await client.assignBuilder().catch(e => e);
      expect(error).toBeInstanceOf(WarpBuildApiError);
      expect((error as WarpBuildApiError).statusCode).toBe(status);
      expect((error as WarpBuildApiError).retryable).toBe(false);
      expect((error as Error).message).toBe(`HTTP ${status}: permanent ${status}`);
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
      expect(client.isAssigned()).toBe(false);
    });

    test('handles non-JSON and JSON null permanent error bodies without retrying', async () => {
      installVirtualSleepClock();
      assignSteps = [{status: 401, rawBody: 'not-json'}];

      const client1 = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'bad-key', timeout: 30000});
      await expect(client1.assignBuilder()).rejects.toThrow('HTTP 401: Unknown error');
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);

      requests = [];
      assignSteps = [{status: 403, rawBody: 'null'}];

      const client2 = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'bad-key', timeout: 30000});
      await expect(client2.assignBuilder()).rejects.toThrow('HTTP 403: Unknown error');
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
    });

    test.each([409, 429, 500, 502, 503, 504])('retries transient HTTP %i with the same external_unique_id and succeeds', async status => {
      installVirtualSleepClock();
      assignSteps = [
        {status, body: {message: `transient ${status}`}},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      await client.assignBuilder();

      expect(requests).toHaveLength(2);
      expect(recordedSleeps).toEqual([10000]);
      expect(client.isAssigned()).toBe(true);
      expect(client.getBuilderIds()).toEqual(['builder-1']);

      const firstKey = (requests[0].body as {external_unique_id: string}).external_unique_id;
      const secondKey = (requests[1].body as {external_unique_id: string}).external_unique_id;
      expect(firstKey).toBeTruthy();
      expect(secondKey).toBe(firstKey);
    });

    test('honors Retry-After header on HTTP 429 and stops if Retry-After exceeds remaining timeout', async () => {
      installVirtualSleepClock();
      assignSteps = [
        {status: 429, headers: {'Retry-After': '3'}, body: {message: 'rate limited'}},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      await client.assignBuilder();
      expect(requests).toHaveLength(2);
      expect(recordedSleeps).toEqual([3000]);

      requests = [];
      recordedSleeps = [];
      virtualNow = 0;
      assignSteps = [{status: 429, headers: {'Retry-After': '120'}, body: {message: 'rate limited'}}];

      const boundedClient = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 15000});
      await expect(boundedClient.assignBuilder()).rejects.toThrow('Exceeded global timeout waiting for builder assignment for all profiles');
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
    });

    test('retries transport failure and preserves global timeout boundary on persistent 503', async () => {
      installVirtualSleepClock();
      const realFetch = globalThis.fetch;
      let failedOnce = false;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new TypeError('fetch failed');
        }
        return realFetch(input, init);
      });

      assignSteps = [{status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}];
      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      await client.assignBuilder();
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([10000]);
      expect(client.isAssigned()).toBe(true);

      vi.mocked(globalThis.fetch).mockRestore();
      requests = [];
      recordedSleeps = [];
      virtualNow = 0;
      assignSteps = [{status: 503}, {status: 503}, {status: 503}];
      const timeoutClient = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 15000});
      await expect(timeoutClient.assignBuilder()).rejects.toThrow('Exceeded global timeout waiting for builder assignment for all profiles');
      expect(requests).toHaveLength(2);
      expect(recordedSleeps).toEqual([10000, 10000]);
    });

    test('falls back to second profile when first profile times out on transient errors', async () => {
      installVirtualSleepClock();
      assignSteps = [
        {status: 503, body: {message: 'no capacity on primary'}},
        {status: 503, body: {message: 'no capacity on primary'}},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'primary, fallback', apiKey: 'valid-key', timeout: 15000});
      await client.assignBuilder();

      expect(requests).toHaveLength(3);
      expect((requests[0].body as {profile_name: string}).profile_name).toBe('primary');
      expect((requests[1].body as {profile_name: string}).profile_name).toBe('primary');
      expect((requests[2].body as {profile_name: string}).profile_name).toBe('fallback');
      expect(client.isAssigned()).toBe(true);
    });
  });

  describe('ambiguous outcomes and duplicate-allocation protection', () => {
    test('does not retry when HTTP 200 returns malformed/truncated JSON body', async () => {
      installVirtualSleepClock();
      assignSteps = [
        {status: 200, rawBody: '{"builder_instances":['},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      const error = await client.assignBuilder().catch(e => e);

      expect(error).toBeInstanceOf(WarpBuildApiError);
      expect((error as WarpBuildApiError).statusCode).toBe(200);
      expect((error as WarpBuildApiError).retryable).toBe(false);
      expect((error as Error).message).toContain('Failed to parse builder assignment response');
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
      expect(client.isAssigned()).toBe(false);
    });

    test('does not retry when HTTP 200 returns empty builder_instances', async () => {
      installVirtualSleepClock();
      assignSteps = [
        {status: 200, body: {builder_instances: []}},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      const error = await client.assignBuilder().catch(e => e);

      expect(error).toBeInstanceOf(WarpBuildApiError);
      expect((error as WarpBuildApiError).retryable).toBe(false);
      expect((error as Error).message).toBe('No builder instances assigned');
      expect(requests).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
    });

    test('deduplicates concurrent assignBuilder() calls on the same instance', async () => {
      assignSteps = [{status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}];
      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});

      const p1 = client.assignBuilder();
      const p2 = client.assignBuilder();
      expect(p2).toBe(p1);
      await p1;

      expect(requests).toHaveLength(1);
      expect(client.getBuilderIds()).toEqual(['builder-1']);
    });
  });

  describe('asynchronous provisioning and cancellation', () => {
    test('observes early assignment rejection without unhandledRejection before setupBuilders awaits it', async () => {
      const unhandled: unknown[] = [];
      const handler = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', handler);

      try {
        assignSteps = [{status: 401, body: {message: 'invalid token'}}];
        const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'bad-key', timeout: 30000});

        client.assignBuilder();
        await new Promise(resolve => realSetTimeout(resolve, 60));

        await expect(client.setupBuilders()).rejects.toThrow('HTTP 401: invalid token');
        expect(unhandled).toEqual([]);
        expect(requests).toHaveLength(1);
      } finally {
        process.off('unhandledRejection', handler);
      }
    });

    test('cancelAssignment does not abandon an in-flight assignment and keeps cleanup state', async () => {
      assignSteps = [{status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}];
      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 60000});
      client.assignBuilder();
      await client.cancelAssignment();

      expect(client.isAssigned()).toBe(true);
      expect(requests).toHaveLength(1);
      expect(JSON.parse(hoistedMocks.savedStates['warpbuild-state']).builderInstances).toHaveLength(1);
    });

    test('cancelAssignment stops pending retry sleeps immediately', async () => {
      assignSteps = [
        {status: 503, body: {message: 'temporarily unavailable'}},
        {status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}
      ];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 60000});
      const promise = client.assignBuilder();

      for (let i = 0; i < 50 && requests.length < 1; i++) {
        await new Promise(resolve => realSetTimeout(resolve, 5));
      }

      const start = Date.now();
      client.cancelAssignment();

      await expect(promise).rejects.toThrow('Builder assignment cancelled');
      expect(Date.now() - start).toBeLessThan(500);
      expect(requests).toHaveLength(1);
    });
  });

  describe('builder initialization and cleanup lifecycle', () => {
    test('fails fast when waitForBuilderDetails sees status=failed or permanent HTTP error', async () => {
      installVirtualSleepClock();
      assignSteps = [{status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}];
      detailsSteps = [{status: 200, body: {...DEFAULT_BUILDER_INSTANCE, status: 'failed'}}];

      const client = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      await client.assignBuilder();
      await expect(client.setupBuilders()).rejects.toThrow('Builder builder-1 failed to initialize');
      expect(requests.filter(r => r.url.endsWith('/details'))).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);

      requests = [];
      recordedSleeps = [];
      virtualNow = 0;
      assignSteps = [{status: 200, body: {builder_instances: [DEFAULT_BUILDER_INSTANCE]}}];
      detailsSteps = [{status: 404, body: {message: 'builder not found'}}];

      const client2 = new WarpBuildRemoteBuilders({profileNames: 'test-profile', apiKey: 'valid-key', timeout: 30000});
      await client2.assignBuilder();
      await expect(client2.setupBuilders()).rejects.toThrow('HTTP 404: builder not found');
      expect(requests.filter(r => r.url.endsWith('/details'))).toHaveLength(1);
      expect(recordedSleeps).toEqual([]);
    });
  });
});
