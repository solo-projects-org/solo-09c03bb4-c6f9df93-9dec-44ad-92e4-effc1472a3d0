'use strict';

// Memory-flatness check: with a fixed chunk size, fixed item size and fixed
// boxes per image, streaming 10x more images must not grow the heap.
//
// Run with --expose-gc:
//   node --experimental-sqlite --expose-gc test/memory.test.js

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');

const BOXES_PER_IMAGE = 5;
const CHUNK_BYTES = 8192;

function detection(imageId, boxIndex) {
  return {
    image_id: imageId,
    category_id: boxIndex % 3,
    bbox: [boxIndex * 4, boxIndex * 3, 12.5, 9.25],
    score: 0.5 + boxIndex / 100,
  };
}

/** Build the byte stream for `images` images, interleaving so that items of
 * one image are not adjacent. */
function buildStream(images) {
  const items = [];
  for (let box = 0; box < BOXES_PER_IMAGE; box++) {
    for (let img = 0; img < images; img++) {
      items.push(detection(img, box));
    }
  }
  return Buffer.from(JSON.stringify(items));
}

function stream(store, roundId, bytes) {
  for (let off = 0; off < bytes.length; off += CHUNK_BYTES) {
    store.ingestChunk(roundId, bytes.subarray(off, off + CHUNK_BYTES));
  }
  return store.completeRound(roundId);
}

function heapMiB() {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed / (1024 * 1024);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prelabel-mem-'));
const file = path.join(dir, 'db.sqlite');
const store = new Store(file);

try {
  const small = buildStream(2000);
  const smallRound = store.startRound().id;
  stream(store, smallRound, small);
  const smallHeap = heapMiB();
  const perImageBytes = small.length / 2000;
  console.log(`2000 images (${(small.length / 1024).toFixed(0)} KiB): heap ${smallHeap.toFixed(1)} MiB`);

  const large = buildStream(20000);
  const largeRound = store.startRound().id;
  stream(store, largeRound, large);
  const largeHeap = heapMiB();
  console.log(
    `20000 images (${(large.length / 1024 / 1024).toFixed(1)} MiB): heap ${largeHeap.toFixed(1)} MiB`
  );

  // Reading images back must also not load the whole round.
  for (let i = 0; i < 20000; i += 997) store.getImage(String(i));
  const readHeap = heapMiB();
  console.log(`after 21 image reads: heap ${readHeap.toFixed(1)} MiB`);

  const growthMiB = Math.max(largeHeap, readHeap) - smallHeap;
  const payloadMiB = (large.length - small.length) / (1024 * 1024);
  console.log(
    `growth ${growthMiB.toFixed(1)} MiB while streaming ${payloadMiB.toFixed(1)} MiB more data ` +
      `(${(perImageBytes).toFixed(0)} B per image)`
  );

  assert.ok(
    growthMiB < 8,
    `heap grew ${growthMiB.toFixed(1)} MiB; expected roughly flat for a 10x image count`
  );

  const view = store.getImage('19999');
  assert.strictEqual(view.suggestions.length, BOXES_PER_IMAGE);
  assert.strictEqual(view.round_id, largeRound);
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('memory test passed');
