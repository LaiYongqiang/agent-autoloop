// Failure modes: a manual subject escapes the configured repository, unrelated events trigger a pull, or a failed read looks like success.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { githubHubRequests, runGitHubHubCollection } from "../plugins/github/hub-collect.ts";
import { githubReceipt, readGitHubReceipt } from "../plugins/github/receipt.ts";
import { parseEvent } from "../protocol/validate.ts";

const config = { repo: "HKUDS/DeepTutor", author: "LaiYongqiang" };
const tick = { source: "schedule", type: "schedule.tick", subject: "" };
const manual = { source: "schedule", type: "run.manual", subject: "github:hkuds/deeptutor:pr:2475" };

test("the same worker command maps a Hub tick to discovery and a manual target to one repository object", () => {
  const { requests, rejected } = githubHubRequests(config, {
    events: [tick, { ...manual, subject: "" }, manual, manual],
  });
  assert.deepEqual(requests, [
    { mode: "discover", repo: "hkuds/deeptutor", author: "laiyongqiang" },
    { mode: "verify", repo: "hkuds/deeptutor", kind: "pr", number: 2475 },
  ]);
  assert.equal(rejected, 0);
});

test("an invalid or non-owner manual event cannot widen collection scope or fall back to discovery", async () => {
  const context = {
    events: [
      { ...manual, subject: "github:another/repo:pr:2475" },
      { ...manual, subject: "invalid" },
      { ...manual, source: "github" },
      { ...tick, source: "github" },
    ],
  };
  assert.deepEqual(githubHubRequests(config, context), { requests: [], rejected: 4 });
  const report = await runGitHubHubCollection(config, context, async () => assert.fail("reject before a remote call"));
  assert.equal(report.status, "rejected");
});

test("Hub result preserves a failed refresh as failed, not empty or unchanged", async () => {
  const report = await runGitHubHubCollection(config, { events: [manual] }, async () => {
    throw new Error("token never logged");
  });
  assert.equal(report.status, "failed");
  assert.equal(report.batches[0].observations[0].change, "unknown");
  assert.doesNotMatch(JSON.stringify(report), /token never logged/);
});

test("a configured request source can verify a single object without owner access", () => {
  const event = { ...manual, source: "github-request", type: "github.verify.requested" };
  const { requests, rejected } = githubHubRequests(config, {
    events: [event, { ...event, source: "github" }, { ...event, subject: "github:another/repo:pr:2475" }],
  });
  assert.deepEqual(requests, [{ mode: "verify", repo: "hkuds/deeptutor", kind: "pr", number: 2475 }]);
  assert.equal(rejected, 2);
});

// The scheduled rounds each own one repository, so single-object verification for the others had
// no command that would answer it. A list-serving command answers all of them in one place.
test("a repository list serves single-object verification for every listed repository", () => {
  const listed = { author: "LaiYongqiang", repos: ["HKUDS/DeepTutor", "LaiYongqiang/SleepSkip"] };
  const request = (subject: string) => ({
    source: "github-request",
    type: "github.verify.requested",
    subject,
  });
  const { requests, rejected } = githubHubRequests(listed, {
    events: [
      request("github:hkuds/deeptutor:pr:2475"),
      request("github:laiyongqiang/sleepskip:pr:11"),
      request("github:someone/unlisted:pr:1"),
    ],
  });
  assert.deepEqual(requests, [
    { mode: "verify", repo: "hkuds/deeptutor", kind: "pr", number: 2475 },
    { mode: "verify", repo: "laiyongqiang/sleepskip", kind: "pr", number: 11 },
  ]);
  assert.equal(rejected, 1);
});

// The scheduled discovery rounds stay on their single-repository commands: one round covering every
// repository would exceed the receipt the round has to carry.
test("a repository list runs no discovery round of its own", async () => {
  const listed = { author: "LaiYongqiang", repos: ["HKUDS/DeepTutor", "LaiYongqiang/SleepSkip"] };
  assert.deepEqual(githubHubRequests(listed, { events: [tick, { ...manual, subject: "" }] }), {
    requests: [],
    rejected: 2,
  });
  const report = await runGitHubHubCollection(listed, { events: [tick] }, async () =>
    assert.fail("reject before a remote call"),
  );
  assert.equal(report.status, "rejected");
});

test("an unusable entry fails the whole repository list instead of being skipped", () => {
  assert.throws(() =>
    githubHubRequests(
      { author: "LaiYongqiang", repos: ["HKUDS/DeepTutor", "not-a-repo"] },
      {
        events: [manual],
      },
    ),
  );
  assert.throws(() => githubHubRequests({ author: "LaiYongqiang", repos: [] }, { events: [manual] }));
});

test("receipt preserves a failed observation and rejects missing or mismatched evidence", async () => {
  const report = await runGitHubHubCollection(config, { events: [manual] }, async () => {
    throw new Error("offline");
  });
  const events = githubReceipt(report, "17");
  events.forEach(parseEvent);
  assert.deepEqual(readGitHubReceipt(events)?.report, JSON.parse(JSON.stringify(report)));
  assert.equal(readGitHubReceipt(events.slice(0, -1)), null);
  const [manifest, ...evidence] = events;
  const wrongEvidence = githubReceipt(report, "19").slice(1);
  assert.equal(readGitHubReceipt([manifest, ...evidence, ...wrongEvidence]), null);
});

test("large observations do not masquerade as complete when the receipt cannot carry them", () => {
  const report = { version: 1, status: "complete", batches: [{ text: "😺".repeat(100_000) }] } as const;
  const events = githubReceipt(report, "18");
  events.forEach(parseEvent);
  assert.equal(events.length, 1);
  assert.deepEqual(readGitHubReceipt(events), { status: "partial", reason: "receipt_capacity", report: null });
});

test("explicit cache preserves large GitHub receipts, validates their hash, and never overwrites a prior observation", (t) => {
  const cache = mkdtempSync(join(tmpdir(), "gitcode-receipt-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const report = { version: 1, status: "complete", batches: [{ text: "😺".repeat(100_000) }] } as const;
  const first = githubReceipt(report, "17", cache);
  const different = githubReceipt({ ...report, batches: [{ text: "changed" }] }, "17", cache);
  first.forEach(parseEvent);
  assert.equal(first.length, 1);
  assert.equal(different.length, 1);
  const manifest = JSON.parse(first[0].detail);
  assert.equal(manifest.cachePath, join(cache, `run-17-${manifest.sha256}.json`));
  assert.deepEqual(readGitHubReceipt(first, cache)?.report, JSON.parse(JSON.stringify(report)));
  assert.equal(readGitHubReceipt(first), null);
  assert.equal(readGitHubReceipt([{ ...first[0], detail: JSON.stringify({ ...manifest, sha256: "" }) }], cache), null);
  assert.equal(
    readGitHubReceipt([{ ...first[0], detail: JSON.stringify({ ...manifest, cachePath: "other.json" }) }], cache),
    null,
  );
});
