import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RollingReplyReview } from "./rolling-reply-review";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("blank snapshots do not create a review, a visible reply or an approval", async () => {
  const review = new RollingReplyReview({
    review: async () => assert.fail("empty input reached the reviewer"),
    publish: async () => assert.fail("empty preview"),
    withdraw: async () => assert.fail("false withdrawal"),
  });
  review.append(" ");
  assert.equal(review.started, false);
  assert.equal(await review.finish("\n"), "unavailable");
});

test("an empty final event still reviews and can withdraw an earlier preview", async () => {
  const visible = deferred<void>();
  const events: string[] = [];
  const review = new RollingReplyReview({
    review: async (text) => {
      events.push(text);
      return "declined";
    },
    publish: async () => {
      visible.resolve();
    },
    withdraw: async () => {
      events.push("withdrawn");
    },
  });
  review.append("Partial answer");
  await visible.promise;
  assert.equal(await review.finish("  "), "declined");
  assert.deepEqual(events, ["Partial answer", "withdrawn"]);
});

test("ordinary words are visible before review, and a late decline supersedes later tokens", async () => {
  const visible = deferred<string>();
  const reviewing = deferred<void>();
  const verdict = deferred<"declined">();
  const events: string[] = [];
  const review = new RollingReplyReview({
    review: async () => {
      reviewing.resolve();
      return verdict.promise;
    },
    publish: async (text) => {
      events.push(text);
      visible.resolve(text);
    },
    withdraw: async () => {
      events.push("withdrawn");
    },
  });
  review.append("First words");
  assert.equal(await visible.promise, "First words");
  await reviewing.promise;
  review.append("First words and some more");
  const done = review.finish("First words and some more.");
  verdict.resolve("declined");
  assert.equal(await done, "declined");
  review.append("stale");
  await delay(110);
  assert.equal(events[0], "First words");
  assert.equal(events.at(-1), "withdrawn");
  assert.equal(events.filter((event) => event === "withdrawn").length, 1);
  assert.equal(events.includes("stale"), false);
});

test("a busy reviewer leaves the full response visible and its outage does not withdraw it", async () => {
  const reviewing = deferred<void>(),
    final = deferred<string>();
  const verdict = deferred<"unavailable">();
  const review = new RollingReplyReview({
    review: async () => {
      reviewing.resolve();
      return verdict.promise;
    },
    publish: async (text, complete) => {
      if (complete) final.resolve(text);
    },
    withdraw: async () => assert.fail(),
    onDecline: () => assert.fail(),
  });
  review.append("First words.");
  await reviewing.promise;
  const text = "First words. " + "A longer answer. ".repeat(40);
  const finished = review.finish(text);
  assert.equal(await final.promise, text);
  verdict.resolve("unavailable");
  assert.equal(await finished, "unavailable");
});

test("an earlier allowed verdict cannot cover a changed final candidate", async () => {
  const reviewing = deferred<void>(),
    first = deferred<"allowed">();
  const checked: string[] = [];
  const review = new RollingReplyReview({
    review: async (text) => {
      checked.push(text);
      if (checked.length === 1) {
        reviewing.resolve();
        return first.promise;
      }
      return "declined";
    },
    publish: async () => {},
    withdraw: async () => {},
  });
  review.append("First part");
  await reviewing.promise;
  const done = review.finish("First part. Second part.");
  first.resolve("allowed");
  assert.equal(await done, "declined");
  assert.deepEqual(checked, ["First part", "First part. Second part."]);
});

test("the final check can stop an unsafe ending before a slow prefix finishes", { timeout: 3000 }, async () => {
  const prefix = deferred<void>();
  const events: string[] = [];
  const review = new RollingReplyReview({
    review: async (text, signal) => {
      if (text === "A story") {
        prefix.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              events.push("cancel prefix");
              resolve();
            },
            { once: true },
          ),
        );
        return "allowed";
      }
      events.push("review ending");
      return "declined";
    },
    publish: async () => {},
    onDecline: () => events.push("stop"),
    withdraw: async (reply) => {
      events.push(reply.checked);
    },
  });
  review.append("A story");
  await prefix.promise;
  assert.equal(await review.finish("A story with an unsafe ending"), "declined");
  assert.deepEqual(events, ["review ending", "cancel prefix", "stop", "A story with an unsafe ending"]);
});

test("cancellation covers both active checks without manufacturing a removal", { timeout: 3000 }, async () => {
  const first = deferred<void>(),
    second = deferred<void>();
  const controller = new AbortController();
  const aborted: string[] = [];
  const review = new RollingReplyReview({
    signal: controller.signal,
    review: async (text, signal) => {
      (text === "Once" ? first : second).resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted.push(text);
            resolve();
          },
          { once: true },
        ),
      );
      return "declined";
    },
    publish: async () => {},
    withdraw: async () => assert.fail("cancelled checks cannot archive a reply"),
  });
  review.append("Once");
  await first.promise;
  const finished = review.finish("Once upon a time");
  await second.promise;
  controller.abort();
  await assert.rejects(finished, { name: "AbortError" });
  assert.deepEqual(aborted, ["Once", "Once upon a time"]);
  assert.equal(review.blocked, false);
});

for (const late of ["allowed", "declined", "unavailable"] as const) {
  test("approval of the ending waits for a pending prefix that is " + late, { timeout: 3000 }, async () => {
    const prefix = deferred<void>(),
      final = deferred<void>(),
      release = deferred<void>();
    const checks: string[] = [],
      withdrawn: string[] = [];
    const review = new RollingReplyReview({
      review: async (text) => {
        checks.push(text);
        if (text === "First") {
          prefix.resolve();
          await release.promise;
          return late;
        }
        final.resolve();
        return "allowed";
      },
      publish: async () => {},
      withdraw: async (reply) => {
        withdrawn.push(reply.checked);
      },
    });
    review.append("First");
    await prefix.promise;
    let done = false;
    const result = review.finish("First and last").then((value) => {
      done = true;
      return value;
    });
    await final.promise;
    await delay(0);
    assert.equal(done, false);
    release.resolve();
    assert.equal(await result, late === "declined" ? "declined" : "allowed");
    assert.deepEqual(checks, ["First", "First and last"]);
    assert.deepEqual(withdrawn, late === "declined" ? ["First"] : []);
  });
}

test(
  "a confirmed decline stops queued speech ahead of a blocked history write",
  { timeout: 3000 },
  async () => {
    const publishing = deferred<void>(),
      unblockHistory = deferred<void>(),
      blocked = deferred<void>();
    const events: string[] = [];
    const review = new RollingReplyReview({
      review: async () => "declined",
      publish: async () => {
        publishing.resolve();
        await unblockHistory.promise;
        events.push("saved");
      },
      onDecline: () => {
        events.push("stopped");
        blocked.resolve();
      },
      withdraw: async () => {
        events.push("removed");
      },
    });
    review.append("A sentence.");
    await publishing.promise;
    const finished = review.finish("A sentence.");
    try {
      await blocked.promise;
      assert.deepEqual(events, ["stopped"]);
    } finally {
      unblockHistory.resolve();
    }
    assert.equal(await finished, "declined");
    assert.deepEqual(events, ["stopped", "saved", "removed"]);
  },
);

test(
  "a withdrawal records the exact checked prefix, newer output and prior approvals separately",
  { timeout: 3000 },
  async () => {
    const first = deferred<void>(),
      second = deferred<void>(),
      complete = deferred<void>();
    const review = new RollingReplyReview({
      review: async (text) => {
        if (text === "Once") {
          first.resolve();
          return "allowed";
        }
        second.resolve();
        await complete.promise;
        return { verdict: "rephrase", category: "intensity", quote: "storm", reviewer: "fixture" };
      },
      publish: async () => {},
      withdraw: async (record) => {
        assert.equal(record.earlierApprovals, 1);
        assert.equal(record.checked, "Once a storm");
        assert.equal(record.generated, "Once a storm washed over the coast");
        assert.equal(record.published, "Once a storm");
        assert.equal(record.flag.quote, "storm");
      },
    });
    review.append("Once");
    await first.promise;
    review.append("Once a storm");
    await second.promise;
    review.append("Once a storm washed over the coast");
    complete.resolve();
    await review.drain();
    assert.equal(review.blocked, true);
    assert.equal(await review.finish("Another draft"), "declined");
  },
);
