import assert from "node:assert/strict";
import { test } from "node:test";
import { SearchQueueError, SearchScheduler } from "../dist/search-scheduler.js";

test("serializes bursts in FIFO order and recovers after a failure", async () => {
  const scheduler = new SearchScheduler();
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const order = [];
  let active = 0;
  const task = (id, fail = false) => scheduler.run(async () => {
    assert.equal(++active, 1);
    order.push(id);
    try {
      if (id === 1) await barrier;
      if (fail) throw new Error("search failed");
      return id;
    } finally {
      active--;
    }
  });
  const first = task(1);
  const failed = assert.rejects(task(2, true), /search failed/);
  const third = task(3);
  assert.equal(scheduler.pending, 2);
  release();
  assert.equal(await first, 1);
  await failed;
  assert.equal(await third, 3);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(await task(4), 4);
});

test("rejects excess requests without running them", async () => {
  const scheduler = new SearchScheduler(1);
  let release;
  const first = scheduler.run(() => new Promise((resolve) => { release = resolve; }));
  const second = scheduler.run(async () => 2);
  await assert.rejects(scheduler.run(async () => assert.fail("must not run")), SearchQueueError);
  release();
  await first;
  assert.equal(await second, 2);
});

test("expired waiting requests never run and leave room for new requests", async () => {
  const scheduler = new SearchScheduler(1, 20);
  let release;
  const first = scheduler.run(() => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(scheduler.run(async () => assert.fail("expired task ran")), SearchQueueError);
  assert.equal(scheduler.pending, 0);
  const next = scheduler.run(async () => "ok");
  release();
  await first;
  assert.equal(await next, "ok");
});

test("shutdown rejects pending and future requests", async () => {
  const scheduler = new SearchScheduler();
  let release;
  const active = scheduler.run(() => new Promise((resolve) => { release = resolve; }));
  const pending = assert.rejects(scheduler.run(async () => assert.fail("shutdown task ran")), SearchQueueError);
  scheduler.stop();
  await pending;
  await assert.rejects(scheduler.run(async () => assert.fail("new task ran")), SearchQueueError);
  release();
  await active;
  assert.equal(scheduler.pending, 0);
});
