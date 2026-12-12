'use strict';
const assert = require('node:assert');
const { JsonArrayStreamParser, StreamError } = require('../src/parser');

function runAll(bytes, sizes) {
  const p = new JsonArrayStreamParser();
  const out = [];
  let off = 0;
  for (const n of sizes) {
    p.push(bytes.subarray(off, off + n), (v) => out.push(v));
    off += n;
  }
  if (off < bytes.length) p.push(bytes.subarray(off), (v) => out.push(v));
  p.finish((v) => out.push(v));
  return out;
}

const src = '[ {"a":"x]y","b":[1,2,{"c":"}"}]}, 5 , "hi", [1,[2]] , {"d":1}\n]';
const bytes = Buffer.from(src);
const whole = runAll(bytes, [bytes.length]);
assert.deepStrictEqual(whole, [
  { a: 'x]y', b: [1, 2, { c: '}' }] },
  5,
  'hi',
  [1, [2]],
  { d: 1 },
]);

for (let k = 1; k <= bytes.length; k++) {
  const got = runAll(bytes, [k]);
  assert.deepStrictEqual(got, whole, `split at ${k}`);
}
assert.deepStrictEqual(runAll(bytes, Array(bytes.length).fill(1)), whole);

// Multi-byte UTF-8 split across chunks.
const utf = Buffer.from('[{"x":"车身划痕"},{"y":"剐蹭"}]');
const utfWhole = runAll(utf, [utf.length]);
for (let k = 1; k <= utf.length; k++) {
  assert.deepStrictEqual(runAll(utf, [k]), utfWhole, `utf split ${k}`);
}

for (const ok of ['[]', ' [ ] ', '[1]', '[1,2]', '\n[]\n']) {
  assert.doesNotThrow(() => runAll(Buffer.from(ok), [1]));
}
assert.deepStrictEqual(runAll(Buffer.from('[]'), [1]), []);

for (const [bad, code] of [
  ['[1,', 'truncated_json'],
  ['[1', 'truncated_json'],
  ['', 'truncated_json'],
  ['[', 'truncated_json'],
  ['[1,]', 'invalid_json'],
  ['[1 2]', 'invalid_json'],
  ['x', 'invalid_json'],
  ['[1]]', 'invalid_json'],
  ['[,1]', 'invalid_json'],
  ['[{"a":}]', 'invalid_json'],
  ['{"a":1}', 'invalid_json'],
]) {
  assert.throws(
    () => runAll(Buffer.from(bad), [1]),
    (err) => err instanceof StreamError && err.code === code,
    `${JSON.stringify(bad)} should fail with ${code}`
  );
}

assert.throws(
  () => runAll(Buffer.from([0x5b, 0xff]), [2]),
  (e) => e.code === 'invalid_utf8'
);
assert.throws(() => {
  const p = new JsonArrayStreamParser();
  p.push(Buffer.from([0x5b, 0x22, 0xe4, 0xb8]), () => {});
  p.finish(() => {});
}, (e) => e.code === 'invalid_utf8');

// Item size limit.
assert.throws(
  () => {
    const p = new JsonArrayStreamParser({ maxItemBytes: 4 });
    p.push(Buffer.from('[{"aaaa":'), () => {});
    p.finish(() => {});
  },
  (e) => e.code === 'item_too_large'
);

// BOM is tolerated, like JSON.parse.
assert.deepStrictEqual(runAll(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('[]')]), [1]), []);

console.log('parser tests passed');
