import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setup } from "./helpers.ts";
import { compactHome, compactHubDatabase } from "../host/compact.ts";
import { eventOutcome } from "../kernel/query.ts";
import { rebuild } from "../kernel/store.ts";

const home = setup("compact");
// Custom rules adding observation/request sources + resume thread so we test every invariant end-to-end.
const customRulesFile = join(home, "custom-rules.json");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-18T03:00:00.000Z");

writeFileSync(
  customRulesFile,
  JSON.stringify(
    {
      timezone: "Asia/Shanghai",
      sources: {
        app: { name: "应用" },
        "gitcode-request": { name: "GitCode 核实请求" },
        "gitcode-observation": { name: "GitCode 观察" },
      },
      agents: {
        a1: { name: "甲", worker: "w1", use: "claude", model: "m1" },
      },
      channels: { chat: { name: "聊天", answerers: ["me"] } },
      rules: [
        {
          name: "意见续聊",
          when: { source: "app", types: ["thread.*"] },
          to: "a1",
          cwd: "~/x",
          prompt: "续聊。",
          resume: true,
        },
        {
          name: "意见",
          when: { source: "app", types: ["feedback.*"] },
          to: "a1",
          cwd: "~/x",
          prompt: "处理。",
          group: "notes",
        },
        {
          name: "核实GitCode",
          when: { source: "gitcode-request", types: ["gitcode.verify.requested"] },
          to: "a1",
          cwd: "~/x",
          prompt: "核实。",
          parallel: 5,
          emits: { source: "gitcode-observation", types: ["gitcode.comment.observed"] },
        },
        {
          name: "巡检",
          when: { cron: "*/5 * * * *" },
          to: "a1",
          cwd: "~/x",
          prompt: "巡检。",
          emits: { source: "gitcode-observation", types: ["gitcode.comment.observed"] },
        },
      ],
      elsewhere: [],
    },
    null,
    2,
  ),
);
process.env.AGENT_AUTOLOOP_RULES = customRulesFile;

const hub = await import("./hub.ts");

const scratch = mkdtempSync(join(tmpdir(), "agent-autoloop-compact-home-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("compactHubDatabase shrinks old facts/observations while preserving open cards, pauses, resume, spending, eventOutcome, why, and rebuild", () => {
  const tOld = NOW - 25 * DAY;
  const tMidObs = NOW - 4 * DAY; // within 14d retainDays, outside 24h observationHours
  const tRecent = NOW - 2 * HOUR;

  hub.addKey("source", "gitcode-request", tOld);

  // 1. Old settled rule + session resume baseline (> 14d ago, only thread run for "意见续聊")
  const resumeAck = hub.ingest("app", { id: "th-resume", type: "thread.new", subject: "thread-1" }, tOld);
  const resumeJob = hub.claimNext("w1", "c-resume", tOld + 1_000)!;
  hub.finish(resumeJob.run, resumeJob.token, { outcome: "done", summary: "ok", session: "sess-keep-me" }, tOld + 2_000);

  // 2. Old open card (> 14d ago) — must survive with its run, event, delivery, and remain answerable
  const openAck = hub.ingest("app", { id: "fb-open", type: "feedback.new", subject: "open-matter" }, tOld + 10_000);
  const openJob = hub.claimNext("w1", "c-open", tOld + 11_000)!;
  hub.finish(
    openJob.run,
    openJob.token,
    {
      outcome: "done",
      summary: "need human",
      ask: [{ title: "保留的问题", text: "老问题", options: ["好", "跳过"], key: "old-open-card" }],
    },
    tOld + 12_000,
  );
  const openCard = hub.nextCard("chat", tOld + 13_000)!;
  assert.equal(openCard.title, "保留的问题");

  // 3. Active pause (> 14d ago) with skipped event — must survive for skipped/replay
  hub.execute("pauseRule", ["意见", "me", "人工暂停", null], tOld + 20_000);
  hub.ingest("app", { id: "fb-skipped", type: "feedback.new", subject: "skipped-old" }, tOld + 21_000);

  // 4. Held claimed run (> 14d ago) using older rules_version — must survive along with config snapshot
  const heldAck = hub.ingest(
    "gitcode-request",
    { id: "req-held", type: "gitcode.verify.requested", subject: "pr-held" },
    tOld + 30_000,
  );
  const heldJob = hub.claimNext("w1", "c-held", tOld + 31_000)!;
  assert.equal(heldAck.routed[0], "核实GitCode");

  // 5. Many old ephemeral observations & closed runs (> 14d ago AND > 24h ago) — should be compacted
  for (let i = 0; i < 40; i++) {
    const at = tOld + (i + 1) * 60_000;
    hub.execute("runRule", ["巡检", "", `old-${i}`], at);
    const job = hub.claimNext("w1", `c-old-${i}`, at + 1_000)!;
    hub.heartbeat("w1", [job.run], at + 2_000);
    hub.finish(
      job.run,
      job.token,
      {
        outcome: "done",
        summary: `obs-${i}`,
        usage: { input: 100, output: 20, cached: 0, cost: 0.01 },
        events: [
          {
            id: `old-obs-${i}`,
            type: "gitcode.comment.observed",
            subject: `pr:${i}`,
            summary: "comment",
            detail: "x".repeat(2048),
          },
        ],
      },
      at + 3_000,
    );
  }

  // 6. Mid-age sent=1 collector request (4d ago: inside 14d, outside 24h) — eventOutcome must stay intact
  const sentReqAck = hub.ingest(
    "gitcode-request",
    { id: "req-mid", type: "gitcode.verify.requested", subject: "pr-mid" },
    tMidObs,
  );
  const midJob = hub.claimNext("w1", "c-mid", tMidObs + 1_000)!;
  hub.finish(
    midJob.run,
    midJob.token,
    {
      outcome: "done",
      summary: "mid verified",
      usage: { input: 300, output: 50, cached: 10, cost: 0.05 },
      events: [{ id: "mid-obs-1", type: "gitcode.comment.observed", subject: "pr-mid", summary: "kept for sent" }],
    },
    tMidObs + 2_000,
  );

  // 7. Mid-age scheduled observation (4d ago: inside 14d, outside 24h) — ephemeral events expire, run stays for 7d spending
  hub.execute("runRule", ["巡检", "", "mid-sched"], tMidObs + 10_000);
  const midSchedJob = hub.claimNext("w1", "c-mid-sched", tMidObs + 11_000)!;
  hub.finish(
    midSchedJob.run,
    midSchedJob.token,
    {
      outcome: "done",
      summary: "mid sched obs",
      usage: { input: 500, output: 100, cached: 0, cost: 0.09 },
      events: [{ id: "mid-sched-obs", type: "gitcode.comment.observed", subject: "pr:sched", summary: "ephemeral" }],
    },
    tMidObs + 12_000,
  );

  // 8. Recent tail events (< 24h ago) — recent tail >= 50 facts guarantees seq > cutoffSeq
  for (let i = 0; i < 30; i++) {
    const at = tRecent + i * 30_000;
    hub.execute("runRule", ["巡检", "", `recent-${i}`], at);
    const job = hub.claimNext("w1", `c-recent-${i}`, at + 1_000)!;
    hub.finish(
      job.run,
      job.token,
      {
        outcome: "done",
        summary: `recent-${i}`,
        usage: { input: 50, output: 10, cached: 0, cost: 0.005 },
        events: [{ id: `recent-obs-${i}`, type: "gitcode.comment.observed", subject: `pr:r:${i}`, summary: "fresh" }],
      },
      at + 2_000,
    );
  }

  const stateBefore = hub.stateOf(NOW);
  const metaBefore = hub.one<{ seq: number; next: string; format: string }>(
    "SELECT seq, next, format FROM projection_meta WHERE id=1",
  )!;

  const result = hub.maintain({
    retainDays: 14,
    observationHours: 24,
    keepLatestRuns: 40,
    keepLatestCards: 40,
    now: NOW,
    vacuum: true,
  });

  assert.ok(result.cutoffSeq !== null && result.cutoffSeq > 0);
  assert.ok(result.deletedFacts > 50, `expected deletedFacts > 50, got ${result.deletedFacts}`);
  assert.ok(result.deletedEvents >= 35, `expected deletedEvents >= 35, got ${result.deletedEvents}`);
  assert.equal(result.vacuumed, true);

  // Meta cursor & counters stay exact.
  const metaAfter = hub.one<{ seq: number; next: string; format: string }>(
    "SELECT seq, next, format FROM projection_meta WHERE id=1",
  )!;
  assert.equal(metaAfter.seq, metaBefore.seq);
  assert.equal(metaAfter.next, metaBefore.next);
  assert.equal(metaAfter.format, metaBefore.format);

  // Active state invariants stay identical.
  const stateAfter = hub.stateOf(NOW);
  assert.deepEqual(stateAfter.spending, stateBefore.spending);
  assert.equal(stateAfter.cards.length, stateBefore.cards.length);
  assert.equal(stateAfter.cards[0].id, openCard.id);
  assert.equal(hub.skipped("意见", new Date(tOld + 20_000).toISOString()).count, 1);

  // Open card & held claimed run remain operable after compaction.
  assert.equal(hub.answer(openCard.id, { choice: 0, by: "me" }, NOW + 1_000).changed, true);
  assert.equal(
    hub.finish(heldJob.run, heldJob.token, { outcome: "done", summary: "held finished" }, NOW + 2_000).rejected.length,
    0,
  );

  // `sent=1` collector request outcome stays queryable with emitted events intact.
  const outcome = eventOutcome(hub.getView(), "gitcode-request", sentReqAck.event);
  assert.ok(outcome);
  assert.equal(outcome.runs.length, 1);
  assert.equal(outcome.runs[0].events?.length, 1);

  // `why()` works both on surviving old open-card run (via checkpoint + preserved rules_version) and recent run.
  const whyOld = hub.why(openJob.run);
  assert.ok(whyOld.length >= 1);
  const whyRecent = hub.why(midJob.run);
  assert.ok(whyRecent.length >= 1);

  // `resume` thread continuity survives even after old runs compacted out except latest per (rule, lane).
  const resumedAck = hub.ingest("app", { id: "th-next", type: "thread.new", subject: "thread-1-next" }, NOW + 4_000);
  assert.equal(resumedAck.routed[0], "意见续聊");
  assert.ok(resumeAck.event > 0);
  const nextJob = hub.claimNext("w1", "c-next", NOW + 5_000)!;
  assert.equal(nextJob.session, "sess-keep-me");

  // Unpause rule with skipped event preserved cleanly.
  hub.execute("resumeRule", ["意见"], NOW + 5_500);

  // Integrity check passes with card_hash index intact.
  const integrity = hub.one<Record<string, unknown>>("PRAGMA integrity_check");
  assert.equal(Object.values(integrity ?? {})[0], "ok");

  // Rebuilding projections from compacted facts preserves surviving projections (excluding intentionally cleared closed history).
  const beforeRebuild = hub.stateOf(NOW + 6_000);
  rebuild(hub.db, metaAfter.format);
  const afterRebuild = hub.stateOf(NOW + 6_000);
  assert.deepEqual(afterRebuild.spending, beforeRebuild.spending);
  assert.equal(afterRebuild.cards.length, beforeRebuild.cards.length);
  assert.equal(afterRebuild.pauses.length, beforeRebuild.pauses.length);

  // Closing the old open card, finishing the held run, and unpausing releases their pinned old events on the next cycle.
  const second = hub.maintain({
    retainDays: 14,
    observationHours: 24,
    keepLatestRuns: 40,
    keepLatestCards: 40,
    now: NOW + 7_000,
    vacuum: false,
  });
  assert.ok(second.deletedEvents >= 2);
  // Immediately running a third compaction makes zero changes.
  const third = hub.maintain({
    retainDays: 14,
    observationHours: 24,
    keepLatestRuns: 40,
    keepLatestCards: 40,
    now: NOW + 7_000,
    vacuum: false,
  });
  assert.equal(third.deletedFacts, 0);
  assert.equal(third.deletedEvents, 0);
});

test("compactHome compacts a stopped home directory with card_hash index and refuses running lock", () => {
  const copyDir = join(scratch, "stopped-home");
  rmSync(copyDir, { recursive: true, force: true });
  // Trigger a checkpoint cleanly by snapshotting home's hub.db + master.key into a stopped folder.
  const srcDb = new DatabaseSync(join(home, "hub.db"));
  srcDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  srcDb.close();

  const tempHome = mkdtempSync(join(scratch, "offline-"));
  copyFileSync(join(home, "hub.db"), join(tempHome, "hub.db"));
  copyFileSync(join(home, "master.key"), join(tempHome, "master.key"));

  const res = compactHome(tempHome, { retainDays: 14, observationHours: 24, now: NOW + 10_000 });
  assert.equal(res.integrity, "ok");
  assert.ok(res.afterBytes > 0);
  assert.equal(readFileSync(join(tempHome, "master.key"), "utf8"), readFileSync(join(home, "master.key"), "utf8"));

  // Exclusive lock by a running Hub stops offline compaction with a clear message.
  const holder = new DatabaseSync(join(tempHome, "hub.db"));
  holder.exec("BEGIN EXCLUSIVE");
  try {
    assert.throws(() => compactHome(tempHome, { now: NOW + 10_000 }), /中台还在跑/);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }

  // CLI rejects invalid negative flags.
  const bad = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      path.join(import.meta.dirname, "../bin/agent-autoloop.ts"),
      "compact",
      "--days",
      "-1",
    ],
    { env: { ...process.env, AGENT_AUTOLOOP_HOME: tempHome }, encoding: "utf8" },
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /非负数字/);
});
