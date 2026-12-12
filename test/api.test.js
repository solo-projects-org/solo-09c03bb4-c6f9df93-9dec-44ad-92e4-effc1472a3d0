'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../src/server');
const { Store } = require('../src/store');

async function start(options) {
  const store = new Store(':memory:', options);
  const server = createServer(store, { logger: { error() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  async function call(method, pathname, body) {
    const res = await fetch(base + pathname, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : Buffer.from(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  return {
    store,
    call,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}

const det = (image_id, category_id, bbox, score) => ({ image_id, category_id, bbox, score });

async function streamBits(app, roundId, parts) {
  for (const part of parts) {
    const res = await app.call('POST', `/rounds/${roundId}/chunks`, Buffer.from(part));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  }
}

/** Stream one array as `chunks` byte-range pieces. */
async function streamArray(app, roundId, items, chunks = 1) {
  const bytes = Buffer.from(JSON.stringify(items));
  const step = Math.max(1, Math.ceil(bytes.length / chunks));
  for (let off = 0; off < bytes.length; off += step) {
    const res = await app.call(
      'POST',
      `/rounds/${roundId}/chunks`,
      bytes.subarray(off, off + step)
    );
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  }
}

test('chunking, byte-splitting and token-splitting are equivalent', async (t) => {
  const cases = [
    [det(1, 1, [0, 0, 10, 10], 0.9), det(2, 1, [5, 5, 20, 20], 0.4)],
    [det(7, 3, [1, 2, 30, 40], 0.75), det(7, 3, [1, 2, 30, 40], 0.6)],
    [det('车身划痕', '剐蹭', [0, 0, 3, 4], 0.5)],
  ];
  for (const items of cases) {
    const bytes = Buffer.from(JSON.stringify(items));
    const results = [];

    for (const mode of ['whole', 'bytes', 'halves', 'tokens']) {
      const app = await start();
      t.after(() => app.close());
      const roundId = (await app.call('POST', '/rounds')).body.round_id;

      if (mode === 'whole') {
        await app.call('POST', `/rounds/${roundId}/chunks`, bytes);
      } else if (mode === 'bytes') {
        for (let i = 0; i < bytes.length; i++) {
          await app.call('POST', `/rounds/${roundId}/chunks`, bytes.subarray(i, i + 1));
        }
      } else if (mode === 'halves') {
        const mid = Math.floor(bytes.length / 2);
        await app.call('POST', `/rounds/${roundId}/chunks`, bytes.subarray(0, mid));
        await app.call('POST', `/rounds/${roundId}/chunks`, bytes.subarray(mid));
      } else {
        const parts = ['[ '];
        items.forEach((item, i) => {
          parts.push(JSON.stringify(item, null, 2));
          parts.push(i === items.length - 1 ? ' ]' : ' , ');
        });
        await streamBits(app, roundId, parts);
      }

      const done = await app.call('POST', `/rounds/${roundId}/complete`);
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));

      const views = [];
      for (const id of [...new Set(items.map((i) => i.image_id))]) {
        const view = await app.call('GET', `/images/${encodeURIComponent(id)}`);
        assert.strictEqual(view.status, 200);
        views.push(view.body);
      }
      results.push(views);
    }
    for (const result of results) assert.deepStrictEqual(result, results[0]);
  }
});

test('open round is visible per image once its first object closes', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const r1 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r1, [
    det(1, 1, [0, 0, 10, 10], 0.9),
    det(1, 1, [0, 0, 10, 10], 0.8),
    det(1, 2, [50, 50, 10, 10], 0.95),
    det(2, 1, [0, 0, 10, 10], 0.5),
  ]);
  assert.strictEqual((await app.call('POST', `/rounds/${r1}/complete`)).status, 200);

  const before = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(before.round_status, 'closed');
  assert.deepStrictEqual(
    before.suggestions.map((s) => [s.category_id, s.bbox]),
    [
      [2, [50, 50, 10, 10]],
      [1, [0, 0, 10, 10]],
    ]
  );

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  await streamBits(app, r2, [`[${JSON.stringify(det(3, 1, [0, 0, 10, 10], 0.3))}`]);

  const untouched = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(untouched.round_id, r1);
  assert.deepStrictEqual(untouched.suggestions, before.suggestions);

  await streamBits(app, r2, [`,${JSON.stringify(det(1, 1, [500, 500, 10, 10], 0.1))}`]);
  const partial = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(partial.round_id, r2);
  assert.strictEqual(partial.round_status, 'open');
  assert.deepStrictEqual(partial.suggestions.map((s) => s.bbox), [[500, 500, 10, 10]]);

  // Completing without closing the array is a truncation.
  const cut = await app.call('POST', `/rounds/${r2}/complete`);
  assert.strictEqual(cut.status, 400);
  assert.strictEqual(cut.body.error.code, 'truncated_json');

  const rolledBack = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(rolledBack.round_id, r1);
  assert.deepStrictEqual(rolledBack.suggestions, before.suggestions);
  assert.strictEqual((await app.call('GET', `/rounds/${r2}`)).body.status, 'aborted');
});

test('images absent from a completed round lose their suggestions', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const r1 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r1, [det(1, 1, [0, 0, 10, 10], 0.9)]);
  await app.call('POST', `/rounds/${r1}/complete`);
  assert.strictEqual((await app.call('GET', '/images/1')).body.suggestions.length, 1);

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r2, [det(2, 1, [0, 0, 10, 10], 0.9)]);
  await app.call('POST', `/rounds/${r2}/complete`);

  const gone = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(gone.round_id, r2);
  assert.deepStrictEqual(gone.suggestions, []);
});

test('invalid UTF-8 or JSON aborts the round and restores last success', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const r1 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r1, [det(1, 1, [0, 0, 10, 10], 0.9)]);
  await app.call('POST', `/rounds/${r1}/complete`);
  const good = (await app.call('GET', '/images/1')).body;

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  await app.call(
    'POST',
    `/rounds/${r2}/chunks`,
    Buffer.from(`[${JSON.stringify(det(1, 1, [99, 99, 10, 10], 0.9))}`)
  );
  assert.strictEqual((await app.call('GET', '/images/1')).body.round_id, r2);

  const bad = await app.call(
    'POST',
    `/rounds/${r2}/chunks`,
    Buffer.concat([Buffer.from(','), Buffer.from([0xff, 0xfe])])
  );
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error.code, 'invalid_utf8');

  const back = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(back.round_id, r1);
  assert.deepStrictEqual(back.suggestions, good.suggestions);
  assert.strictEqual((await app.call('GET', `/rounds/${r2}`)).body.status, 'aborted');

  const r3 = (await app.call('POST', '/rounds')).body.round_id;
  const badJson = await app.call('POST', `/rounds/${r3}/chunks`, Buffer.from('[{"a":}]'));
  assert.strictEqual(badJson.status, 400);
  assert.strictEqual(badJson.body.error.code, 'invalid_json');
  assert.strictEqual((await app.call('GET', `/rounds/${r3}`)).body.status, 'aborted');

  // A round that received nothing cannot be completed.
  const r4 = (await app.call('POST', '/rounds')).body.round_id;
  const empty = await app.call('POST', `/rounds/${r4}/complete`);
  assert.strictEqual(empty.status, 400);
  assert.strictEqual(empty.body.error.code, 'truncated_json');
});

test('a single item over the configured limit aborts the round', async (t) => {
  const app = await start({ maxItemBytes: 32 });
  t.after(() => app.close());

  const roundId = (await app.call('POST', '/rounds')).body.round_id;
  const res = await app.call(
    'POST',
    `/rounds/${roundId}/chunks`,
    Buffer.from(`[${JSON.stringify(det(1, 1, [0, 0, 10, 10], 0.9))}`)
  );
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.code, 'item_too_large');
});

test('dedupe: IoU >= 0.5, high score first, ties by arrival order', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const roundId = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, roundId, [
    det(1, 1, [0, 0, 10, 10], 0.8), // idx 0
    det(1, 1, [1, 0, 10, 10], 0.9), // idx 1, IoU ~0.82 with idx 0
    det(1, 1, [0, 0, 10, 10], 0.9), // idx 2, ties with idx 1 -> order wins
    det(1, 2, [0, 0, 10, 10], 0.1), // idx 3, other category, kept
    det(1, 1, [5, 0, 10, 10], 0.7), // idx 4, duplicates idx 2
    det(1, 1, [20, 20, 10, 10], 0.2), // idx 5, unrelated, kept
  ]);
  await app.call('POST', `/rounds/${roundId}/complete`);

  const view = (await app.call('GET', '/images/1')).body;
  assert.deepStrictEqual(
    view.suggestions.map((s) => [s.index, s.category_id]),
    [
      [2, 1],
      [5, 1],
      [6, 1],
      [4, 2],
    ]
  );
});

test('a rejected candidate does not suppress later ones', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const roundId = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, roundId, [det(1, 1, [0, 0, 10, 10], 0.6)]);
  await app.call('POST', `/rounds/${roundId}/complete`);
  const only = (await app.call('GET', '/images/1')).body.suggestions[0];
  assert.strictEqual(
    (await app.call('POST', `/images/1/suggestions/${only.index}/adopt`)).status,
    200
  );

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r2, [
    det(1, 1, [0, 0, 10, 10], 0.6), // duplicates the manual annotation
    det(1, 1, [1, 0, 10, 10], 0.95), // would duplicate the rejected one, but it
    // was rejected, so this overlaps the annotation too
    det(1, 1, [101, 101, 10, 10], 0.4),
  ]);
  await app.call('POST', `/rounds/${r2}/complete`);

  const next = (await app.call('GET', '/images/1')).body;
  assert.deepStrictEqual(next.suggestions.map((s) => s.bbox), [[101, 101, 10, 10]]);
});

test('adoption mirrors the box, conflicts on repeat and is atomic', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const roundId = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, roundId, [
    det(1, 1, [0, 0, 10, 10], 0.9),
    det(1, 1, [1, 1, 10, 10], 0.8), // IoU 0.68 with the top suggestion
    det(1, 1, [100, 100, 10, 10], 0.5),
  ]);
  await app.call('POST', `/rounds/${roundId}/complete`);

  const view = (await app.call('GET', '/images/1')).body;
  const chosen = view.suggestions[0];

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      i % 2
        ? app.call('POST', `/images/1/suggestions/${chosen.index}/adopt`)
        : app.call('POST', '/images/1/adopt', JSON.stringify({ index: chosen.index }))
    )
  );
  assert.strictEqual(results.filter((r) => r.status === 200).length, 1);
  assert.strictEqual(results.filter((r) => r.status === 409).length, 7);
  for (const r of results.filter((x) => x.status === 409)) {
    assert.strictEqual(r.body.error.code, 'suggestion_conflict');
  }

  const after = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(after.annotations.length, 1);
  assert.deepStrictEqual(after.annotations[0].bbox, [0, 0, 10, 10]);
  assert.deepStrictEqual(after.suggestions.map((s) => s.bbox), [[100, 100, 10, 10]]);

  const missing = await app.call('POST', '/images/1/suggestions/999999/adopt');
  assert.strictEqual(missing.status, 404);
});

test('adoption is rejected once its round is superseded', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const r1 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r1, [det(1, 1, [0, 0, 10, 10], 0.9), det(9, 1, [0, 0, 1, 1], 0.9)]);
  await app.call('POST', `/rounds/${r1}/complete`);
  const staleIndex = (await app.call('GET', '/images/1')).body.suggestions[0].index;

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r2, [det(1, 1, [100, 100, 10, 10], 0.9)]);
  await app.call('POST', `/rounds/${r2}/complete`);

  const res = await app.call('POST', `/images/1/suggestions/${staleIndex}/adopt`);
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.error.code, 'suggestion_conflict');
});

test('manual annotations survive an aborted round and keep suppressing', async (t) => {
  const app = await start();
  t.after(() => app.close());

  const r1 = (await app.call('POST', '/rounds')).body.round_id;
  await streamArray(app, r1, [det(1, 1, [0, 0, 10, 10], 0.9), det(1, 1, [50, 50, 10, 10], 0.8)]);
  await app.call('POST', `/rounds/${r1}/complete`);
  const adopted = (await app.call('GET', '/images/1')).body.suggestions[0];
  assert.strictEqual((await app.call('POST', `/images/1/suggestions/${adopted.index}/adopt`)).status, 200);

  const r2 = (await app.call('POST', '/rounds')).body.round_id;
  const res = await app.call(
    'POST',
    `/rounds/${r2}/chunks`,
    Buffer.from(`[${JSON.stringify(det(1, 1, [1, 1, 10, 10], 0.99))},]`)
  );
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.code, 'invalid_json');
  assert.strictEqual((await app.call('GET', `/rounds/${r2}`)).body.status, 'aborted');

  const view = (await app.call('GET', '/images/1')).body;
  assert.strictEqual(view.annotations.length, 1);
  assert.deepStrictEqual(view.annotations[0].bbox, [0, 0, 10, 10]);
  assert.deepStrictEqual(view.suggestions.map((s) => s.bbox), [[50, 50, 10, 10]]);

  const again = await app.call('POST', `/images/1/suggestions/${adopted.index}/adopt`);
  assert.strictEqual(again.status, 409);
});

test('only one round may be open, and bad routes are reported', async (t) => {
  const app = await start();
  t.after(() => app.close());

  assert.strictEqual((await app.call('POST', '/rounds')).status, 201);
  const second = await app.call('POST', '/rounds');
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.body.error.code, 'round_already_open');

  assert.strictEqual((await app.call('GET', '/healthz')).status, 200);
  assert.strictEqual((await app.call('GET', '/nope')).status, 404);
  assert.strictEqual((await app.call('DELETE', '/rounds')).status, 405);
  const unknown = await app.call('POST', '/rounds/999/chunks', Buffer.from('[]'));
  assert.strictEqual(unknown.status, 404);
  assert.strictEqual(unknown.body.error.code, 'round_not_found');
});

test('annotations survive a restart of a persistent store', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prelabel-'));
  const file = path.join(dir, 'db.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = new Store(file);
  const roundId = first.startRound().id;
  first.ingestChunk(roundId, Buffer.from(JSON.stringify([det(1, 1, [0, 0, 10, 10], 0.9)])));
  first.completeRound(roundId);
  const [suggestion] = first.getImage('1').suggestions;
  first.adoptSuggestion('1', suggestion.index);
  first.close();

  const second = new Store(file);
  t.after(() => second.close());
  const view = second.getImage('1');
  assert.strictEqual(view.annotations.length, 1);
  assert.deepStrictEqual(view.suggestions, []);
});
