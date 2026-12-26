import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import express from 'express';
import request from 'supertest';
import type { Redis } from 'ioredis';
import type { MeasurementAggregate } from '@wall-e/shared';
import { apiMetricsMiddleware, mountApiRoute } from './middleware.js';
import { startApiMetrics, stopApiMetrics } from './runtime.js';

interface Recorder {
  redis: Redis;
  calls: string[];
}

function createRedisRecorder(): Recorder {
  const calls: string[] = [];
  const redis = {
    eval: async (...args: unknown[]): Promise<string> => {
      calls.push(String(args[4]));
      return 'OK';
    },
  } as unknown as Redis;
  return { redis, calls };
}

async function startAndFlush(redis: Redis): Promise<void> {
  startApiMetrics(redis);
  await stopApiMetrics();
}

function latestBatch(calls: string[]): MeasurementAggregate[] {
  if (calls.length === 0) {
    return [];
  }
  return JSON.parse(calls[calls.length - 1]) as MeasurementAggregate[];
}

function findAggregate(
  batch: MeasurementAggregate[],
  key: string,
): MeasurementAggregate | undefined {
  return batch.find((aggregate) => aggregate.key === key);
}

function bytesFor(batch: MeasurementAggregate[], route: string): number {
  const series = findAggregate(batch, `api.request|method=get&route=${route}&status=2xx`);
  assert.ok(series, `missing api.request series for ${route}`);
  return series.bytes;
}

function listenOn(app: express.Express): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server did not bind an address'));
        return;
      }
      resolve({
        port: address.port,
        close: () => new Promise((done) => {
          server.close(() => done());
        }),
      });
    });
  });
}

function sendRaw(port: number, requestText: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(requestText);
    });
    socket.on('data', (chunk: string) => {
      raw += chunk;
    });
    socket.on('end', () => {
      const separator = raw.indexOf('\r\n\r\n');
      const head = separator === -1 ? raw : raw.slice(0, separator);
      const body = separator === -1 ? '' : raw.slice(separator + 4);
      resolve({ status: Number(head.split(' ')[1]), body });
    });
    socket.on('error', reject);
  });
}

async function withEnv<T>(enabled: boolean, body: () => T | Promise<T>): Promise<T> {
  const previous = process.env.PERF_METRICS_ENABLED;
  process.env.PERF_METRICS_ENABLED = enabled ? 'true' : 'false';
  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env.PERF_METRICS_ENABLED;
    } else {
      process.env.PERF_METRICS_ENABLED = previous;
    }
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('mounted routes record templates, never raw IDs', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    const guilds = express.Router();
    guilds.get('/:guildId/config', (req, res) => {
      res.json({ ok: true });
    });
    mountApiRoute(app, '/api/guilds', guilds);
    const custom = express.Router();
    custom.get('/:commandId', (req, res) => {
      res.json({ ok: true });
    });
    mountApiRoute(app, '/api/guilds/:guildId/custom-commands', custom);
    const outer = express.Router();
    const inner = express.Router();
    inner.get('/thing/:id', (req, res) => {
      res.json({ ok: true });
    });
    outer.use(inner);
    mountApiRoute(app, '/api', outer);
    app.get('/health', (req, res) => {
      res.json({ ok: true });
    });
    const rawId = '123456789012345678';
    await request(app).get(`/api/guilds/${rawId}/config`);
    await request(app).get(`/api/guilds/${rawId}/custom-commands/987654321012345678`);
    await request(app).get('/api/thing/42');
    await request(app).get('/health');
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    assert.ok(
      findAggregate(batch, 'api.request|method=get&route=/api/guilds/:guildId/config&status=2xx'),
    );
    assert.ok(
      findAggregate(
        batch,
        'api.request|method=get&route=/api/guilds/:guildId/custom-commands/:commandId&status=2xx',
      ),
    );
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/api/thing/:id&status=2xx'));
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/health&status=2xx'));
    const json = JSON.stringify(batch);
    assert.ok(!json.includes(rawId), 'the raw guild ID must never appear');
    assert.ok(!json.includes('987654321012345678'), 'the raw command ID must never appear');
  });
});

test('unmatched requests record the __unmatched__ route with a 4xx class', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/known', (req, res) => {
      res.json({ ok: true });
    });
    const notFound = await request(app).get('/nope/123456789012345678');
    assert.equal(notFound.status, 404);
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    const unmatched = findAggregate(batch, 'api.request|method=get&route=__unmatched__&status=4xx');
    assert.ok(unmatched);
    assert.equal(unmatched.count, 1);
    assert.ok(!JSON.stringify(batch).includes('123456789012345678'));
  });
});

test('response bytes are exact for res.json, chunked write+end, and empty responses', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/json', (req, res) => {
      res.json({ ok: true });
    });
    app.get('/stream', (req, res) => {
      res.write('chunk1');
      res.write('chunk2');
      res.end('chunk3');
    });
    app.get('/tail', (req, res) => {
      res.write('x');
      res.end();
    });
    app.get('/only-end', (req, res) => {
      res.end('only');
    });
    app.get('/empty', (req, res) => {
      res.status(204).end();
    });
    assert.equal((await request(app).get('/json')).text, '{"ok":true}');
    assert.equal((await request(app).get('/stream')).text, 'chunk1chunk2chunk3');
    assert.equal((await request(app).get('/tail')).text, 'x');
    assert.equal((await request(app).get('/only-end')).text, 'only');
    const empty = await request(app).get('/empty');
    assert.equal(empty.status, 204);
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    assert.equal(bytesFor(batch, '/json'), 11);
    assert.equal(bytesFor(batch, '/stream'), 18, 'write chunks plus the end chunk, counted once');
    assert.equal(bytesFor(batch, '/tail'), 1);
    assert.equal(bytesFor(batch, '/only-end'), 4, "'only' is four bytes");
    const emptySeries = findAggregate(batch, 'api.request|method=get&route=/empty&status=2xx');
    assert.ok(emptySeries);
    assert.equal(emptySeries.count, 1);
    assert.equal(emptySeries.bytes, 0, 'empty responses record zero bytes');
  });
});
test('statuses map to 2xx|3xx|4xx|5xx|other', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/two', (req, res) => {
      res.status(201).json({ ok: true });
    });
    app.get('/three', (req, res) => {
      res.redirect('/two');
    });
    app.get('/four', (req, res) => {
      res.status(404).json({ error: 'nope' });
    });
    app.get('/five', (req, res) => {
      res.status(500).json({ error: 'boom' });
    });
    app.get('/odd', (req, res) => {
      // 199 is a valid status for the sanitizer (runtime.test.ts pins it), but
      // HTTP clients treat 1xx as informational and never complete, so the
      // end-to-end 'other' class uses 600 — equally outside 2xx..5xx.
      res.status(600).end();
    });
    await request(app).get('/two');
    await request(app).get('/three');
    await request(app).get('/four');
    await request(app).get('/five');
    await request(app).get('/odd');
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/two&status=2xx'));
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/three&status=3xx'));
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/four&status=4xx'));
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/five&status=5xx'));
    assert.ok(findAggregate(batch, 'api.request|method=get&route=/odd&status=other'));
  });
});

test('request bytes use only content-length, never the parsed body', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    app.use(express.json());
    app.post('/echo', (req, res) => {
      res.json({ keys: Object.keys((req.body ?? {}) as object).length });
    });
    const server = await listenOn(app);
    try {
      // Chunked body with no content-length: express.json still parses it,
      // but the metric must count zero request bytes. Chunk sizes are hex:
      // {"a":1,"b":2} is 13 bytes = 0xd.
      const chunked = await sendRaw(
        server.port,
        'POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nd\r\n{"a":1,"b":2}\r\n0\r\n\r\n',
      );
      assert.equal(chunked.status, 200);
      assert.equal(chunked.body, '{"keys":2}', 'the body must still be parsed normally');
      const declared = await sendRaw(
        server.port,
        'POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{"a":1,"b":2}',
      );
      assert.equal(declared.body, '{"keys":2}');
      await startAndFlush(redis);
      const batch = latestBatch(calls);
      const series = findAggregate(batch, 'api.request|method=post&route=/echo&status=2xx');
      assert.ok(series);
      assert.equal(series.count, 2);
      // Responses are 10 bytes each; only the declared 13 request bytes count.
      assert.equal(series.bytes, 10 + (13 + 10));
    } finally {
      await server.close();
    }
  });
});

test('the finish/close race records exactly once', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/race', (req, res) => {
      res.status(200).end('done');
    });
    const server = await listenOn(app);
    try {
      // With Connection: close, Node emits 'finish' and then 'close' on the
      // response in order — the exact sequence the once-guard must survive.
      // (Manually re-emitting 'finish' on a real ServerResponse is not safe:
      // Node's internal resOnFinish would run detachSocket twice.)
      const response = await sendRaw(
        server.port,
        'GET /race HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      );
      assert.equal(response.status, 200);
      assert.equal(response.body, 'done');
      // Let the server-side 'close' event land before flushing, so the count
      // of 1 genuinely proves the guard survived both events.
      await settle();
      await startAndFlush(redis);
      const batch = latestBatch(calls);
      const series = findAggregate(batch, 'api.request|method=get&route=/race&status=2xx');
      assert.ok(series);
      assert.equal(series.count, 1, 'finish plus close must record exactly once');
      assert.equal(series.bytes, 4);
    } finally {
      await server.close();
    }
  });
});

test('close without finish still records exactly once', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    let handlerRan!: () => void;
    const ran = new Promise<void>((resolve) => {
      handlerRan = resolve;
    });
    let closedSeen!: () => void;
    const closed = new Promise<void>((resolve) => {
      closedSeen = resolve;
    });
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/hold', (req, res) => {
      res.write('partial');
      res.on('close', closedSeen);
      handlerRan();
    });
    const server = await listenOn(app);
    const socket = net.connect(server.port, '127.0.0.1');
    try {
      await once(socket, 'connect');
      socket.write('GET /hold HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      await ran;
      socket.destroy();
      // The middleware's close listener was attached first, so the record
      // exists by the time the handler's listener fires.
      await closed;
      await startAndFlush(redis);
      const batch = latestBatch(calls);
      const series = findAggregate(batch, 'api.request|method=get&route=/hold&status=2xx');
      assert.ok(series);
      assert.equal(series.count, 1);
      assert.equal(series.bytes, 7);
    } finally {
      socket.destroy();
      await server.close();
    }
  });
});

test('disabled mode leaves responses byte-identical and records nothing', async () => {
  const buildApp = (withMiddleware: boolean): express.Express => {
    const app = express();
    if (withMiddleware) {
      app.use(apiMetricsMiddleware);
    }
    app.get('/data', (req, res) => {
      res.json({ ok: true });
    });
    app.get('/text', (req, res) => {
      res.type('text/plain').send('hello');
    });
    return app;
  };
  const controlData = await request(buildApp(false)).get('/data');
  const controlText = await request(buildApp(false)).get('/text');
  await withEnv(false, async () => {
    const { redis, calls } = createRedisRecorder();
    const disabledData = await request(buildApp(true)).get('/data');
    const disabledText = await request(buildApp(true)).get('/text');
    assert.equal(disabledData.status, controlData.status);
    assert.equal(disabledData.text, controlData.text);
    assert.equal(disabledText.status, controlText.status);
    assert.equal(disabledText.text, controlText.text);
    await startAndFlush(redis);
    assert.equal(calls.length, 0, 'disabled mode must never flush');
    process.env.PERF_METRICS_ENABLED = 'true';
    await startAndFlush(redis);
    assert.equal(calls.length, 0, 'nothing recorded while disabled may surface later');
  });
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const enabled = await request(buildApp(true)).get('/data');
    assert.equal(enabled.text, controlData.text, 'enabled mode must not change the body');
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    assert.equal(bytesFor(batch, '/data'), 11);
  });
});

test('telemetry never changes status, body, or error identity', async () => {
  const buildApp = (withMiddleware: boolean): express.Express => {
    const app = express();
    if (withMiddleware) {
      app.use(apiMetricsMiddleware);
    }
    app.get('/boom', () => {
      throw new Error('boom');
    });
    app.use((err: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
      res.status(500).json({ error: 'Internal server error' });
    });
    return app;
  };
  const control = await request(buildApp(false)).get('/boom');
  assert.equal(control.status, 500);
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    const measured = await request(buildApp(true)).get('/boom');
    assert.equal(measured.status, control.status);
    assert.deepEqual(measured.body, control.body);
    assert.deepEqual(measured.body, { error: 'Internal server error' });
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    const series = findAggregate(batch, 'api.request|method=get&route=/boom&status=5xx');
    assert.ok(series, 'the failed request must still be recorded once');
    assert.equal(series.count, 1);
  });
});

test('res.write and res.end preserve overloads, callbacks, and return values', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createRedisRecorder();
    let writeReturn: boolean | null = null;
    let firstCallbackFired = false;
    let encodingCallbackFired = false;
    let endCallbackFired = false;
    const app = express();
    app.use(apiMetricsMiddleware);
    app.get('/stream', (req, res) => {
      writeReturn = res.write('a', () => {
        firstCallbackFired = true;
      });
      res.write('b', 'utf8', () => {
        encodingCallbackFired = true;
      });
      res.end('c', () => {
        endCallbackFired = true;
      });
    });
    const response = await request(app).get('/stream');
    assert.equal(response.status, 200);
    assert.equal(response.text, 'abc');
    await settle();
    await settle();
    assert.equal(writeReturn, true);
    assert.equal(firstCallbackFired, true);
    assert.equal(encodingCallbackFired, true);
    assert.equal(endCallbackFired, true);
    await startAndFlush(redis);
    const batch = latestBatch(calls);
    assert.equal(bytesFor(batch, '/stream'), 3);
  });
});
