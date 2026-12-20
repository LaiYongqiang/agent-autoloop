// A filtered list can include someone else's work or stop midway; neither an unfinished page walk nor a bot comment is proof of coverage or CI.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseConfig, runCollector } from "../plugins/gitcode/collector.ts";
import { readCommentCache } from "../plugins/gitcode/evidence.ts";
import { platformClosure, platformParts } from "../plugins/gitcode/platform.ts";
import gitcodeWebhook from "../plugins/gitcode/source.ts";
import { parseEvent } from "../protocol/validate.ts";

const repo = "Team/Repo";
const own = { login: "me" };
const token = "test-token-not-for-output";
const now = () => "2026-11-19T09:00:00.000Z";
const target = (suffix: string) => `gitcode:team/repo:${suffix}`;
const request = (suffix: string, type = "gitcode.verify.requested") => ({
  source: "gitcode-request",
  type,
  subject: target(suffix),
});
const data = (number: string | number, user = own) => ({ number, title: `Item ${number}`, state: "open", user });
const settings = { account: "me", repositories: [repo], targets: [target("pr:7")], botIds: ["42"] };

function fake(reply: (path: string, query: URLSearchParams) => unknown) {
  const calls: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal(url.origin, "https://api.gitcode.com");
    assert.equal(init?.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("private-token"), token);
    assert.ok(!url.href.includes(token));
    const path = url.pathname.replace(/^\/api\/v5/, "");
    const result = path === "/user" ? own : reply(path, url.searchParams);
    return result instanceof Response ? result : Response.json(result);
  };
  return { fetcher, calls };
}

const run = (fetcher: typeof fetch, events: unknown[], credential = token, mode: "schedule" | "collect" = "collect") =>
  runCollector(mode, parseConfig(settings), events, "17", { token: credential, fetcher, now });

test("configuration admits only bounded, local GitCode coordinates", () => {
  for (const invalid of [
    null,
    { ...settings, account: "wrong&account" },
    { ...settings, repositories: [] },
    { ...settings, repositories: ["Team/../Repo"], targets: [] },
    { ...settings, repositories: ["not-a-repository"], targets: [] },
    { ...settings, repositories: [`Team/${"r".repeat(80)}`], targets: [] },
    { ...settings, repositories: ["Team/Repo", null] },
    { ...settings, targets: [target("pr:90071992547409999"), "gitcode:evil/repo:pr:7"] },
    { ...settings, botIds: ["0"] },
    { ...settings, targets: false },
    { ...settings, botIds: false },
  ])
    assert.throws(() => parseConfig(invalid), /GitCode/);
  assert.equal(
    parseConfig({ ...settings, targets: [target("issue:90071992547409999")] }).targets[0].number,
    "90071992547409999",
  );
  assert.throws(
    () => parseConfig({ ...settings, targets: Array.from({ length: 51 }, () => target("pr:7")) }),
    /targets/,
  );
  const longRepo = `team/${"r".repeat(60)}`;
  const longSubject = `gitcode:${longRepo}:issue:${"9".repeat(20)}`;
  assert.equal(longSubject.length, 100);
  assert.equal(
    parseConfig({ ...settings, repositories: [longRepo], targets: Array.from({ length: 50 }, () => longSubject) })
      .targets[0].subject,
    longSubject,
  );
});

test("cron produces discovery and verification requests but does not read GitCode", async () => {
  const { calls, fetcher } = fake(() => assert.fail("schedule must not fetch"));
  const events = await run(fetcher, [], "", "schedule");
  assert.deepEqual(
    events.map(({ type, subject, summary }) => [type, subject, summary]),
    [
      ["gitcode.sweep.requested", target("pr:own"), "发现本人事项"],
      ["gitcode.sweep.requested", target("issue:own"), "发现本人事项"],
      ["gitcode.verify.requested", target("pr:7"), "核实 GitCode 事项"],
    ],
  );
  assert.deepEqual(await run(fetcher, [], "", "schedule"), events);
  assert.equal(calls.length, 0);
});

test("discover keeps only the verified account's work and does not stop at a short nonempty page", async () => {
  const { fetcher } = fake((path, query) => {
    assert.equal(path, "/repos/Team/Repo/issues");
    assert.equal(query.get("creator"), "me");
    assert.equal(query.get("state"), "all");
    assert.equal(query.get("per_page"), "20");
    if (query.get("page") === "1")
      return Array.from({ length: 20 }, (_, index) => data(String(index + 7), index === 0 ? own : { login: "other" }));
    if (query.get("page") === "2") return [{ ...data("27", { login: "" }), author: own }];
    if (query.get("page") === "3") return [data("28")];
    return [];
  });
  const [event] = await run(fetcher, [request("issue:own", "gitcode.discover.requested")]);
  assert.equal(event.type, "gitcode.discovery.observed");
  assert.deepEqual(JSON.parse(event.detail), {
    version: 1,
    observedAt: now(),
    account: "me",
    coverage: "complete",
    numbers: ["7", "27", "28"],
  });
});

test("malformed, repeated, and capped pages keep known results without claiming complete coverage", async () => {
  for (const [reason, reply] of [
    ["invalid_response", (page: number) => (page === 1 ? [data(7)] : { message: token })],
    ["pagination_overlap", () => [data(7)]],
    ["page_limit", (page: number) => [data(6 + page)]],
    ["page_size_exceeded", () => Array.from({ length: 21 }, (_, index) => data(index + 7))],
    ["invalid_response", () => [data(7), { number: 9, user: {} }]],
    ["invalid_response", () => [data(7), data(Number.MAX_SAFE_INTEGER + 1)]],
    ["http_429", (page: number) => (page === 1 ? [data(7)] : new Response(token, { status: 429 }))],
  ] as const) {
    const { fetcher } = fake((path, query) => {
      assert.equal(path, "/repos/Team/Repo/pulls");
      assert.equal(query.get("author"), "me");
      return reply(Number(query.get("page")));
    });
    const [event] = await run(fetcher, [request("pr:own", "gitcode.discover.requested")]);
    const result = JSON.parse(event.detail);
    assert.equal(result.coverage, "partial");
    assert.equal(result.reason, reason);
    assert.equal(result.numbers[0], "7");
    if (reason === "page_limit") assert.deepEqual(result.numbers, ["7", "8", "9", "10"]);
    if (reason === "invalid_response") assert.deepEqual(result.numbers, ["7"]);
    assert.ok(!JSON.stringify(event).includes(token));
  }
});

test("explicit sweeps queue verified owners and resume at the advertised next page", async () => {
  const { fetcher } = fake((path, query) => {
    assert.equal(path, "/repos/Team/Repo/pulls");
    const page = Number(query.get("page"));
    return page <= 5 ? [data(page + 20), data(100 + page, { login: "other" })] : [];
  });
  const [observed, ...follow] = await run(fetcher, [request("pr:own", "gitcode.sweep.requested")]);
  const { nextRequest, numbers } = JSON.parse(observed.detail);
  assert.deepEqual(numbers, ["21", "22", "23", "24"]);
  assert.deepEqual(
    follow.filter(({ type }) => type === "gitcode.verify.discovered").map(({ subject }) => subject),
    numbers.map((number: string) => target(`pr:${number}`)),
  );
  const next = follow.find(({ type }) => type === "gitcode.sweep.requested");
  assert.ok(next);
  assert.equal(nextRequest.subject, next.subject);
  const [resumed, ...additional] = await run(fetcher, [{ ...next, source: "gitcode-observation", hops: 1 }]);
  assert.deepEqual(JSON.parse(resumed.detail).numbers, ["25"]);
  assert.deepEqual(JSON.parse(resumed.detail).startPage, 5);
  assert.equal(additional[0].subject, target("pr:25"));
  assert.equal(additional.length, 1);
});

test("a manual long discussion can be read on the next page without claiming an exhaustive snapshot", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path.endsWith("/issues/7")) return data(7);
    const page = Number(query.get("page"));
    if (path.endsWith("/issues/7/comments") && page <= 5) return [{ id: page, body: `page ${page}` }];
    return [];
  });
  const [first] = await run(fetcher, [request("issue:7")]);
  const {
    comments: { nextRequest },
  } = JSON.parse(first.detail);
  assert.ok(nextRequest?.subject);
  calls.length = 0;
  const [later, ...evidence] = await run(fetcher, [{ ...nextRequest, source: "gitcode-request" }]);
  assert.equal(JSON.parse(later.detail).comments.startPage, 5);
  assert.equal(JSON.parse(later.detail).scope, "comment-page");
  assert.deepEqual(
    evidence.map(({ detail }) => JSON.parse(detail).id),
    ["5"],
  );
  assert.deepEqual(
    calls.filter((url) => url.pathname.endsWith("/comments")).map((url) => url.searchParams.get("page")),
    ["5", "6"],
  );
});

test("a configured PR scheduled for verification queues discussion continuation", async () => {
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/pulls/7")) return data(7);
    if (path.endsWith("/pulls/7/comments")) return [{ id: Number(query.get("page")), body: "page" }];
    return [];
  });
  const triggers = await run(fetcher, [], "", "schedule");
  const planned = triggers.find(({ type }) => type === "gitcode.verify.requested");
  assert.ok(planned);
  const rows = await run(fetcher, [{ ...planned, source: "gitcode-request" }]);
  const object = rows.find(({ type }) => type === "gitcode.object.observed");
  const continuation = rows.find(({ type }) => type === "gitcode.verify.discovered");
  assert.equal(JSON.parse(object!.detail).comments.continuationQueued, true);
  assert.equal(continuation?.subject, "gc5:team/repo:pr:7");
  assert.equal(JSON.parse(continuation.detail).scanRun, JSON.parse(object!.detail).scanRun);
});

test("same-run verification coalesces the same object; PR facts and comments are not a current CI result", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path.endsWith("/pulls/7")) {
      return {
        ...data(7),
        head: { sha: "a".repeat(40) },
        labels: [{ name: "ci-failed" }],
        mergeable_state: { ci_state_passed: false, conflict_passed: true },
      };
    }
    if (path.endsWith("/files")) return [];
    if (path.endsWith("/pulls/7/issues")) return [];
    if (path.endsWith("/actions/runs")) return { total_count: 0, workflow_runs: [] };
    assert.equal(path, "/repos/Team/Repo/pulls/7/comments");
    return query.get("page") === "1"
      ? [
          { id: 100, user: { id: 42, login: "ci-bot" }, body: "| test | failed |" },
          { id: "101", user: { id: 99, login: "ci-bot" }, body: "| test | passed |" },
        ]
      : [];
  });
  const [object, bot, human] = await run(fetcher, [request("pr:7"), request("pr:7")]);
  assert.equal(calls.filter((url) => url.pathname.endsWith("/pulls/7/comments")).length, 2);
  assert.equal(calls.filter((url) => url.pathname.endsWith("/actions/runs")).length, 1);
  const detail = JSON.parse(object.detail);
  assert.equal(detail.coverage, "complete");
  assert.equal(detail.headSha, "a".repeat(40));
  assert.deepEqual(detail.labels, ["ci-failed"]);
  assert.equal(detail.labelsTruncated, false);
  assert.equal(detail.mergeGate.ciStatePassed, false);
  assert.equal(detail.mergeGate.state, null);
  assert.equal(detail.currentCi, "unverified");
  assert.equal(JSON.parse(bot.detail).reportRevision, "unverified");
  assert.equal(JSON.parse(human.detail).reportRevision, undefined);
  assert.equal(bot.subject, object.subject);
  assert.equal(bot.type, "gitcode.comment.observed");
});

test("one comment keeps one content fingerprint across rounds; run id and observation time stay out of it", async () => {
  const comment = {
    id: 100,
    user: { id: 7, login: "alice" },
    body: "first take",
    created_at: "2026-12-19T08:00:00Z",
    updated_at: "2026-12-19T09:00:00Z",
    comment_type: "diff_comment",
  };
  const round = (runId: string, at: () => string) => {
    const { fetcher } = fake((path, query) => {
      if (path.endsWith("/pulls/7")) return data(7);
      return path.endsWith("/comments") && query.get("page") === "1" ? [comment] : [];
    });
    return runCollector("collect", parseConfig(settings), [request("pr:7")], runId, { token, fetcher, now: at });
  };
  const fingerprintOf = (events: Awaited<ReturnType<typeof runCollector>>) => {
    const [event] = events.filter(({ type }) => type === "gitcode.comment.observed");
    return JSON.parse(event.detail).contentFingerprint;
  };
  const first = fingerprintOf(await round("17", now));
  const second = fingerprintOf(await round("18", () => "2027-01-01T00:00:00.000Z"));
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
});

test("a changed comment body yields a different content fingerprint", async () => {
  const round = async (body: string) => {
    const { fetcher } = fake((path, query) => {
      if (path.endsWith("/pulls/7")) return data(7);
      return path.endsWith("/comments") && query.get("page") === "1"
        ? [{ id: 100, user: { id: 7, login: "alice" }, body }]
        : [];
    });
    const events = await run(fetcher, [request("pr:7")]);
    const [event] = events.filter(({ type }) => type === "gitcode.comment.observed");
    return JSON.parse(event.detail).contentFingerprint;
  };
  assert.notEqual(await round("first take"), await round("revised take"));
});

test("bot comments with a CI report carry the same content fingerprint over the six content fields", async () => {
  const body = "<table><tr><td>build</td><td>passed</td></tr></table>";
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/pulls/7")) return data(7);
    return path.endsWith("/comments") && query.get("page") === "1"
      ? [
          {
            id: 100,
            user: { id: 42, login: "ci-bot" },
            body,
            created_at: "2026-12-19T08:00:00Z",
            updated_at: "2026-12-19T09:00:00Z",
          },
        ]
      : [];
  });
  const [event] = (await run(fetcher, [request("pr:7")])).filter(({ type }) => type === "gitcode.comment.observed");
  const detail = JSON.parse(event.detail);
  const expected = createHash("sha256")
    .update(
      JSON.stringify({
        id: "100",
        authorId: "42",
        body,
        createdAt: "2026-12-19T08:00:00Z",
        updatedAt: "2026-12-19T09:00:00Z",
        commentType: null,
      }),
    )
    .digest("hex");
  assert.equal(detail.reportRevision, "unverified");
  assert.ok(detail.ciReport);
  assert.equal(detail.contentFingerprint, expected);
  assert.match(detail.contentFingerprint, /^[0-9a-f]{64}$/);
});

test("fingerprints ride along without changing event counts or the declared comment total", async () => {
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/issues/7")) return data("7");
    return path.endsWith("/comments") && query.get("page") === "1"
      ? [
          {
            id: 100,
            user: { id: 42, login: "ci-bot" },
            body: "<table><tr><td>build</td><td>passed</td></tr></table>",
          },
          { id: 101, user: { id: 7, login: "alice" }, body: "looks good" },
        ]
      : [];
  });
  const events = await run(fetcher, [request("issue:7")]);
  const commentEvents = events.filter(({ type }) => type === "gitcode.comment.observed");
  const detail = JSON.parse(events[0].detail);
  assert.equal(detail.comments.count, 2);
  assert.equal(detail.comments.coverage, "complete");
  assert.equal(commentEvents.length, 2);
  assert.deepEqual(
    commentEvents.map(({ detail }) => JSON.parse(detail).id),
    ["100", "101"],
  );
  const [bot] = commentEvents.map(({ detail }) => JSON.parse(detail));
  assert.ok(bot.ciReport);
  assert.ok(commentEvents.every(({ detail }) => /^[0-9a-f]{64}$/.test(JSON.parse(detail).contentFingerprint)));
  assert.equal(events.length, 6);
});

test("review threads use replies rather than the author of the root and keep reply text private", async () => {
  const root = { user: own, body: "root", comment_type: "diff_comment" };
  const reply = [
    { id: 3, user: { login: "ME" }, created_at: now(), body: "private reply" },
    { id: 2, user: { login: "other" }, created_at: "2026-11-18T03:12:00Z", updated_at: "2026-11-20T00:00:00Z" },
  ];
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/pulls/7")) return data(7);
    if (!path.endsWith("/comments") || query.get("page") !== "1") return [];
    return [
      { ...root, id: 1, resolved: false, reply },
      { ...root, id: 4 },
      { ...root, id: 5, resolved: true, reply: [] },
      { ...root, id: 6, reply: [reply[1]] },
      { id: 7, body: "1. plain comment" },
    ];
  });
  const events = await run(fetcher, [request("pr:7")]);
  assert.ok(!JSON.stringify(events).includes("private reply"));
  const [, a, b, c, d, ordinary] = events.map(({ detail }) => JSON.parse(detail));
  assert.deepEqual(a.thread, { resolved: false, replies: 2, lastByOwner: true, lastAt: now() });
  assert.deepEqual(b.thread, { resolved: null, replies: null, lastByOwner: null, lastAt: null });
  assert.deepEqual(c.thread, { resolved: true, replies: 0, lastByOwner: null, lastAt: null });
  assert.equal(d.thread.lastByOwner, false);
  assert.equal(ordinary.thread, undefined);
  assert.equal(ordinary.reviewTopics, undefined);
});

test("review topics preserve the outer outline past the body limit without exposing credentials or steps", async () => {
  const body = [
    "  1. health() 无法验证表",
    "x".repeat(1150),
    "  1. 连接池已经就绪；",
    "  2. DBA 删除表；",
    "  3. 复现问题。",
    "  2. FOUND_ROWS 装配路径",
    "    1. nested",
    "  3. KV 契约测试 " + token,
    "  4. 替换测试",
    "  5. " + "长".repeat(60),
    "  6. 更多",
  ].join("\n");
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/pulls/7")) return data(7);
    return path.endsWith("/comments") && query.get("page") === "1"
      ? [{ id: 1, body, comment_type: "diff_comment" }]
      : [];
  });
  const [, comment] = await run(fetcher, [request("pr:7")]);
  const detail = JSON.parse(comment.detail);
  assert.equal(detail.body.length, 1100);
  assert.deepEqual(detail.reviewTopics, [
    "health() 无法验证表",
    "FOUND_ROWS 装配路径",
    "KV 契约测试 [redacted]",
    "替换测试",
    "长".repeat(50),
  ]);
});

test("only explicit prerequisites in the same repository survive beyond the PR preview", async () => {
  const body = [
    "x".repeat(430),
    "本 PR 不依赖 !300",
    "Paired 同步 !301",
    "本 PR 依赖 [!302](https://gitcode.com/Other/Repo/merge_requests/302)",
    "本 PR 依赖 Other/Repo!304",
    "建议先合入 !7",
    "本 PR 依赖 [KV PR !536](https://gitcode.com/team/repo/merge_requests/536)",
    "KV 前置由 !536 评审",
    "关联 [Issue #414](https://gitcode.com/team/repo/issues/414)。KV 前置由 !537 评审。",
    "建议先合入 !538",
    "另见 !539",
  ].join("\n");
  const { fetcher } = fake((path) => (path.endsWith("/pulls/7") ? { ...data(7), body } : []));
  const [object] = await run(fetcher, [request("pr:7")]);
  const detail = JSON.parse(object.detail);
  assert.equal(detail.body.length, 400);
  assert.deepEqual(detail.requiresPrs, ["536", "537", "538"]);
});

test("an Issue with the same number has separate identity and does not acquire PR fields", async () => {
  const { fetcher } = fake((path) => (path.endsWith("/issues/7") ? data("7") : []));
  const [event] = await run(fetcher, [request("issue:7")]);
  assert.equal(event.subject, target("issue:7"));
  assert.match(event.link, /\/issues\/7$/);
  const detail = JSON.parse(event.detail);
  assert.equal(detail.currentCi, undefined);
  assert.equal(detail.labels, null);
  assert.equal(detail.labelsTruncated, false);
});

test("an invalid source, noncanonical subject or unauthorized repository cannot trigger an API call", async () => {
  const { fetcher, calls } = fake(() => assert.fail("no requests"));
  for (const invalid of [
    { ...request("pr:7"), source: "other" },
    { ...request("pr:7"), subject: "gitcode:team/other:pr:7" },
    { ...request("pr:7"), subject: "gitcode:Team/Repo:pr:7" },
    request("pr:own"),
    { ...request("pr:7"), subject: [target("pr:7")] },
  ]) {
    const [event] = await run(fetcher, [invalid]);
    assert.equal(JSON.parse(event.detail).reason, "invalid_request");
  }
  const [mixed] = await run(fetcher, [request("pr:7"), request("issue:7")]);
  assert.equal(JSON.parse(mixed.detail).reason, "invalid_request");
  assert.equal(calls.length, 0);
});

test("missing credentials, incorrect account and repository denial stop before comments without leaking credentials", async () => {
  const forbidden = fake(() => new Response(token, { status: 403 }));
  const wrong: typeof fetch = async () => Response.json({ login: "other" });
  const malformed: typeof fetch = async () => Response.json({ login: 42 });
  const noBody: typeof fetch = async () => new Response(null, { status: 401 });
  for (const [fetcher, credential, reason] of [
    [forbidden.fetcher, "", "missing_token"],
    [wrong, token, "account_mismatch"],
    [malformed, token, "account_mismatch"],
    [noBody, token, "http_401"],
    [forbidden.fetcher, token, "http_403"],
  ] as const) {
    const events = await run(fetcher, [request("pr:7")], credential);
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0].detail).coverage, "failed");
    assert.equal(JSON.parse(events[0].detail).reason, reason);
    assert.ok(!JSON.stringify(events).includes(token));
  }
  assert.equal(forbidden.calls.length, 2);
  const [discovery] = await run(noBody, [request("pr:own", "gitcode.discover.requested")]);
  assert.equal(discovery.type, "gitcode.discovery.observed");
  assert.equal(JSON.parse(discovery.detail).numbers, undefined);
});

test("a bad comment collection does not erase detail, and evidence excerpts are safe and bounded", async () => {
  const { fetcher } = fake((path, query) => {
    if (path.endsWith("/issues/7")) return { ...data(7), body: `example ${token}`, labels: [] };
    if (query.get("page") === "1") return [{ id: 100, body: `${token}\n| row | ${'"🙂'.repeat(3000)}` }];
    return new Response("not json");
  });
  const [object, comment] = await run(fetcher, [request("issue:7")]);
  assert.equal(JSON.parse(object.detail).coverage, "partial");
  assert.equal(JSON.parse(object.detail).comments.coverage, "partial");
  assert.equal(JSON.parse(comment.detail).bodyTruncated, true);
  assert.match(JSON.parse(comment.detail).body, /^\[redacted\]\n\| row \|/);
  assert.ok([...comment.detail].length <= 4000);
  assert.ok(!JSON.stringify([object, comment]).includes(token));
});

test("wrong detail identity and upstream connection failures remain failed observations", async () => {
  const wrong = fake(() => data(8));
  const failure = fake(() => {
    throw new Error(token);
  });
  for (const [source, reason] of [
    [wrong, "invalid_response"],
    [fake(() => ({ ...data(7), number: [7] })), "invalid_response"],
    [fake(() => ({ ...data(7), state: "" })), "invalid_response"],
    [failure, "network_error"],
  ] as const) {
    const [event] = await run(source.fetcher, [request("pr:7")]);
    assert.equal(JSON.parse(event.detail).reason, reason);
    assert.equal(JSON.parse(event.detail).coverage, "failed");
    assert.equal(source.calls.length, 2);
    assert.ok(!JSON.stringify(event).includes(token));
  }
});

test("field omissions and truncation do not invent labels or comment evidence", async () => {
  for (const [labels, expected] of [
    [Array(13).fill("known"), Array(12).fill("known")],
    [
      ["x".repeat(51), "known"],
      ["x".repeat(50), "known"],
    ],
    [[null], []],
  ]) {
    const { fetcher } = fake((path, query) => {
      if (path.endsWith("/pulls/7"))
        return { ...data(7), head: { sha: "a".repeat(12) }, body: "x".repeat(400), labels };
      return query.get("page") === "1" ? [{ id: 1, body: 123 }] : [];
    });
    const [object, ...comments] = await run(fetcher, [request("pr:7")]);
    const detail = JSON.parse(object.detail);
    assert.equal(detail.bodyTruncated, false);
    assert.equal(detail.headSha, null);
    assert.equal(detail.labelsTruncated, true);
    assert.deepEqual(detail.labels, expected);
    assert.equal(detail.comments.reason, "invalid_response");
    assert.equal(comments.filter(({ type }) => type === "gitcode.comment.observed").length, 0);
  }
});

test("the command returns a Hub receipt when credentials are unusable without printing them", () => {
  const directory = mkdtempSync(join(tmpdir(), "gitcode-command-"));
  try {
    const entry = resolve("plugins/gitcode/run.ts");
    const config = join(directory, "config.json");
    const context = join(directory, "context.json");
    const credential = join(directory, "token");
    writeFileSync(config, JSON.stringify(settings));
    writeFileSync(context, JSON.stringify({ events: [request("pr:7")] }));
    writeFileSync(credential, `${token}\ninvalid header`);
    const env = { ...process.env, AGENT_AUTOLOOP_RUN: "17", AGENT_AUTOLOOP_CONTEXT: context };
    const invoke = (args: string[], override: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: { ...env, ...override } });
    const launch = invoke(["collect", config, credential]);
    assert.equal(launch.status, 0, launch.stderr);
    const { events } = JSON.parse(launch.stdout.split("\n")[3]);
    assert.equal(JSON.parse(events[0].detail).reason, "missing_token");
    assert.ok(!`${launch.stdout}${launch.stderr}`.includes(token));
    assert.match(invoke(["collect", config]).stdout, /missing_token/);
    assert.match(invoke(["collect", config, join(directory, "missing")]).stdout, /missing_token/);
    const scheduled = invoke(["schedule", config], { AGENT_AUTOLOOP_CONTEXT: "" });
    assert.equal(scheduled.status, 0, scheduled.stderr);
    assert.match(scheduled.stdout, /^已提交 GitCode 采集请求/);
    assert.match(launch.stdout, /^已记录 GitCode 采集结果/);
    assert.equal(invoke(["unknown", config]).status, 1);
    assert.equal(invoke(["schedule"]).status, 1);
    assert.equal(invoke(["schedule", config], { AGENT_AUTOLOOP_RUN: "" }).status, 1);
    assert.equal(invoke(["collect", config], { AGENT_AUTOLOOP_CONTEXT: "" }).status, 1);
    const fakeApi = join(directory, "fake-api.mjs");
    writeFileSync(
      fakeApi,
      `globalThis.fetch = async (url, request) => new Response(null, {
      status: request.headers['private-token'] === ${JSON.stringify(token)} ? 403 : 500
    });`,
    );
    writeFileSync(credential, `${token}\n`);
    const checked = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(fakeApi).href, entry, "collect", config, credential],
      {
        encoding: "utf8",
        env,
      },
    );
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /http_403/);
    assert.ok(!checked.stdout.includes(token));
    writeFileSync(context, "{}");
    assert.equal(invoke(["collect", config]).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("PR verification uses the platform's current review disposition, including explicit rejections", async () => {
  const { fetcher, calls } = fake((path) => {
    if (path === "/repos/Team/Repo/pulls/7")
      return {
        ...data("7"),
        approval_reviewers: [
          { id: "9", login: "alice", accept: true, accept_status: "true" },
          { id: "10", login: "bob", accept: false, accept_status: "reject" },
        ],
        mergeable_state: { approval_reviewers_required_passed: false, approval_approvers_required_passed: false },
      };
    return [];
  });
  const events = await run(fetcher, [request("pr:7")]);
  const detail = JSON.parse(events.find(({ type }) => type === "gitcode.object.observed")!.detail);
  assert.equal(detail.reviewDecision, "CHANGES_REQUESTED");
  const reviewFacet = events
    .filter(({ type }) => type === "gitcode.evidence.observed")
    .map(({ detail }) => JSON.parse(detail))
    .find(({ facet }) => facet === "reviews");
  assert.equal(reviewFacet.coverage, "complete");
  assert.equal(reviewFacet.decision, "CHANGES_REQUESTED");
  assert.deepEqual(
    reviewFacet.rows.map(({ id, decision }: { id: string; decision: string }) => [id, decision]),
    [
      ["9", "APPROVED"],
      ["10", "CHANGES_REQUESTED"],
    ],
  );
  assert.equal(
    calls.some(({ pathname }) => pathname.endsWith("/reviews")),
    false,
  );
});

test("account-wide verification outside the allowlist verifies ownership before reading related evidence", async () => {
  const cfg = parseConfig({ account: "me", accountWide: true });
  const { fetcher, calls } = fake((path) => {
    assert.equal(path, "/repos/other/project/pulls/7");
    return data("7", { login: "other" });
  });
  const event = { ...request("pr:7"), subject: "gitcode:other/project:pr:7" };
  const results = await runCollector("collect", cfg, [event], "18", { token, fetcher, now });
  assert.equal(calls.length, 2);
  assert.equal(results.length, 1);
  assert.equal(JSON.parse(results[0].detail).reason, "account_scope_mismatch");
});

test("accountWide discovery scans /user/pulls and /user/issues without repository list", async () => {
  const cfg = parseConfig({ account: "me", accountWide: true, repositories: [] });
  const scheduled = await runCollector("schedule", cfg, [], "18", { token, now });
  assert.deepEqual(
    scheduled.map((e) => e.subject),
    ["gitcode:@account:pr:own", "gitcode:@account:issue:own"],
  );
  scheduled.forEach(parseEvent);
  const { fetcher } = fake((path, query) => {
    if (path === "/user/pulls") {
      assert.equal(query.get("scope"), "created_by_me");
      assert.equal(query.get("sort"), "created");
      return query.get("page") === "1" ? [{ ...data("11"), html_url: "https://gitcode.com/OrgA/Repo1/pull/11" }] : [];
    }
    return [];
  });
  const events = await runCollector(
    "collect",
    cfg,
    [{ source: "gitcode-request", type: "gitcode.sweep.requested", subject: "gitcode:@account:pr:own" }],
    "18",
    { token, fetcher, now },
  );
  const discovery = JSON.parse(events[0].detail);
  assert.equal(discovery.scope, "account");
  assert.deepEqual(discovery.subjects, ["gitcode:orga/repo1:pr:11"]);
  assert.equal(events[1].type, "gitcode.verify.discovered");
  assert.equal(events[1].subject, "gitcode:orga/repo1:pr:11");
  events.forEach(parseEvent);
  assert.equal(events[2].subject, "gc2:@account:pr:own");
});

const logs = "/repos/Team/Repo/pulls/7/operate_logs";
const pull = { ...data(7), head: { sha: "a".repeat(40) } };
const label = (id: number) => ({ id, action: "enterprise_label", created_at: now(), user: { id: 5, login: "other" } });
const closureFacet = (events: Awaited<ReturnType<typeof run>>) =>
  events
    .filter(({ type }) => type === "gitcode.evidence.observed")
    .map(({ detail }) => JSON.parse(detail))
    .find(({ facet }) => facet === "closure");
const logCalls = (calls: URL[]) => calls.filter(({ pathname }) => pathname.endsWith("/operate_logs")).length;

test("a discussion resolved by someone else and the merge become closure evidence without touching the object", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path === "/repos/Team/Repo/pulls/7") return pull;
    if (path === logs) {
      assert.equal(query.get("per_page"), "100");
      assert.equal(query.get("page"), "1");
      return [
        label(1),
        {
          id: 2,
          action: "discussion",
          content: "resolved all discussions",
          created_at: "2026-12-18T14:34:04+08:00",
          user: { id: 1872345, login: "RyanYang51" },
        },
        {
          id: 3,
          action: "merged",
          created_at: "2026-12-18T15:02:11+08:00",
          user: { id: "68efbe75d3e71e35266cc152", login: "openJiuwen-bot" },
        },
        { id: 4, action: "commit", created_at: now(), user: { id: 5, login: "other" } },
      ];
    }
    return [];
  });
  const events = await run(fetcher, [request("pr:7")]);
  const closure = closureFacet(events);
  assert.deepEqual(
    [closure.source, closure.coverage, closure.reason, closure.returned, closure.omitted],
    ["operate_logs", "complete", undefined, 2, 0],
  );
  assert.deepEqual(closure.rows, [
    { kind: "discussion", at: "2026-12-18T14:34:04+08:00", login: "RyanYang51", id: "1872345" },
    { kind: "merged", at: "2026-12-18T15:02:11+08:00", login: "openJiuwen-bot", id: "68efbe75d3e71e35266cc152" },
  ]);
  assert.equal(JSON.parse(events[0].detail).coverage, "complete");
  assert.equal(logCalls(calls), 1);
});

test("a failed operate log read is only a failed closure facet and never fails the object", async () => {
  const discussion = {
    id: 7,
    action: "discussion",
    created_at: "2026-12-18T14:34:04+08:00",
    user: { id: 9, login: "other" },
  };
  const row = { kind: "discussion", at: discussion.created_at, login: "other", id: "9" };
  const full = [discussion, ...Array.from({ length: 99 }, (_, index) => label(index + 1))];
  const cases: [reply: (page: string) => unknown, coverage: string, reason?: string, rows?: unknown[]][] = [
    [() => new Response(token, { status: 403 }), "failed", "http_403"],
    [() => ({ message: token }), "failed", "invalid_response"],
    [() => new Response("not json"), "failed", "invalid_response"],
    [(page) => (page === "1" ? full : []), "complete", undefined, [row]],
    // A page that fails after rows were already read cannot say who acted last.
    [(page) => (page === "1" ? full : new Response(null, { status: 502 })), "failed", "http_502"],
  ];
  for (const [reply, coverage, reason, rows = []] of cases) {
    const { fetcher } = fake((path, query) =>
      path === "/repos/Team/Repo/pulls/7" ? pull : path === logs ? reply(query.get("page") ?? "") : [],
    );
    const events = await run(fetcher, [request("pr:7")]);
    const closure = closureFacet(events);
    assert.deepEqual([closure.coverage, closure.reason, closure.rows], [coverage, reason, rows]);
    assert.equal(JSON.parse(events[0].detail).coverage, "complete");
    assert.ok(!JSON.stringify(events).includes(token));
  }
  // A reader that throws is contained inside the facet.
  const thrown = await platformClosure(
    async () => {
      throw new Error(token);
    },
    logs,
    (value, limit) => ({ text: String(value ?? "").slice(0, limit), truncated: false }),
  );
  assert.deepEqual(thrown, {
    meta: { facet: "closure", source: "operate_logs", coverage: "failed", reason: "invalid_response" },
    rows: [],
  });
});

test("a log without discussion or merge rows is a complete empty closure facet read to the first short page", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path === "/repos/Team/Repo/pulls/7") return pull;
    if (path === logs) return Array.from({ length: query.get("page") === "1" ? 100 : 3 }, (_, index) => label(index));
    return [];
  });
  const closure = closureFacet(await run(fetcher, [request("pr:7")]));
  assert.deepEqual([closure.coverage, closure.reason, closure.rows], ["complete", undefined, []]);
  assert.equal(logCalls(calls), 2);
});

test("a log still full at the page limit is partial and names the limit", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path === "/repos/Team/Repo/pulls/7") return pull;
    if (path === logs)
      return Array.from({ length: 100 }, (_, index) =>
        index === 99
          ? { ...label(100 * Number(query.get("page"))), action: "discussion", user: { id: 9, login: "other" } }
          : label(index),
      );
    return [];
  });
  const closure = closureFacet(await run(fetcher, [request("pr:7")]));
  assert.deepEqual([closure.coverage, closure.reason], ["partial", "operate_log_limit"]);
  assert.equal(closure.rows.length, 3);
  assert.equal(logCalls(calls), 3);
});

test("closure is read only for the first page of a PR, and rows without an actor or a time are dropped", async () => {
  const { fetcher, calls } = fake((path, query) => {
    if (path.endsWith("/pulls/7") || path.endsWith("/issues/7")) return pull;
    if (path === logs)
      return [
        { id: 1, action: "discussion", created_at: now(), user: { login: "no-id" } },
        { id: 2, action: "discussion", user: { id: 8, login: "no-time" } },
        { id: 3, action: "discussion", created_at: now(), user: { id: 8 } },
        { id: 4, action: "discussion", created_at: now(), user: { id: 8, login: "x".repeat(65) } },
        { id: 5, action: "merged", created_at: now(), user: { id: 8, login: "ok" } },
      ];
    return query.get("page") === "1" ? Array.from({ length: 20 }, (_, index) => ({ id: index + 1, body: "x" })) : [];
  });
  const pr = closureFacet(await run(fetcher, [request("pr:7")]));
  assert.deepEqual(pr.rows, [{ kind: "merged", at: now(), login: "ok", id: "8" }]);
  for (const subject of ["gc2:team/repo:pr:7", target("issue:7")]) {
    calls.length = 0;
    await run(fetcher, [{ ...request("pr:7"), subject }]);
    assert.equal(logCalls(calls), 0, subject);
  }
});

test("closure keeps one receipt part beside long link, check and review lists", () => {
  const meta = { facet: "x", coverage: "complete" };
  const rows = Array.from({ length: 200 }, (_, index) => ({ id: String(index), pad: "x".repeat(60) }));
  // The fixture lists only need to be long; the production shapes are checked by the collector tests.
  const shape = (value: object) => value as never;
  const parts = platformParts(
    shape({ meta, links: rows }),
    shape({ meta, rows }),
    shape({ meta, reviews: rows }),
    shape({ meta, rows }),
    4,
  );
  assert.deepEqual(
    parts.map(({ facet }) => facet),
    ["x", "x", "x", "x"],
  );
  assert.deepEqual(
    parts.map(({ part, parts }) => [part, parts]),
    [
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 1],
    ],
  );
});

test("GitCode webhook verifies token or hmac-sha256 and extracts push clues", () => {
  const secret = "webhook-secret";
  const mrBody = JSON.stringify({
    object_kind: "merge_request",
    repository: { full_name: "Team/Repo" },
    object_attributes: {
      iid: 42,
      action: "open",
      title: "Add feature",
      description: "Details",
      url: "https://gitcode.com/Team/Repo/merge_requests/42",
    },
  });
  const [mrEvent] = gitcodeWebhook({
    headers: { "x-gitcode-token": secret, "x-gitcode-event": "Merge Request Hook", "x-gitcode-delivery": "deliv-1" },
    body: mrBody,
    secret,
  });
  assert.equal(mrEvent.id, "deliv-1");
  assert.equal(mrEvent.type, "merge_request.open");
  assert.equal(mrEvent.subject, "Team/Repo#42");
  assert.equal(mrEvent.summary, "Add feature");

  const pushBody = JSON.stringify({
    object_kind: "push",
    ref: "refs/heads/main",
    after: "a".repeat(40),
    repository: { full_name: "Team/Repo", html_url: "https://gitcode.com/Team/Repo" },
    commits: [{ message: "chore: release" }],
  });
  const sig = `sha256=${createHmac("sha256", secret).update(pushBody).digest("hex")}`;
  const [pushEvent] = gitcodeWebhook({
    headers: { "x-gitcode-signature-256": sig, "x-gitcode-event": "push" },
    body: pushBody,
    secret,
  });
  assert.equal(pushEvent.type, "push");
  assert.match(pushEvent.detail, /^head=a{40} branch=main/);
  assert.deepEqual(
    gitcodeWebhook({ headers: { "x-gitcode-token": secret, "x-gitcode-event": "ping" }, body: "{}", secret }),
    [],
  );
  assert.throws(() => gitcodeWebhook({ headers: { "x-gitcode-token": "wrong" }, body: "{}", secret }), /signature/);
});

test("single-object verify short-circuits unchanged rounds using a private baseline and re-emits on any change or expiry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gitcode-state-"));
  const stateDir = join(dir, "state");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = parseConfig(settings);
  let commentBody = "initial review";
  let resolved = false;
  let prUpdatedAt = "2026-12-20T08:00:00Z";
  const makeFetcher = () =>
    fake((path, query) => {
      if (path === "/repos/Team/Repo/pulls/7")
        return {
          ...data(7),
          updated_at: prUpdatedAt,
          head: { sha: "a".repeat(40), ref: "feat" },
          base: { sha: "b".repeat(40), ref: "main" },
        };
      if (path === "/repos/Team/Repo/pulls/7/comments" && query.get("page") === "1")
        return [
          {
            id: 100,
            user: { id: 7, login: "alice" },
            body: commentBody,
            comment_type: "diff_comment",
            resolved,
            reply: [],
          },
        ];
      return [];
    }).fetcher;

  // 1. First single-object verify emits full events and persists private baseline.
  const first = await runCollector("collect", config, [request("pr:7")], "101", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:00:00.000Z",
    stateDir,
  });
  assert.ok(first.some(({ type }) => type === "gitcode.comment.observed"));
  assert.ok(first.some(({ type }) => type === "gitcode.evidence.observed"));
  const digest = createHash("sha256").update(target("pr:7")).digest("hex");
  const stateFile = join(stateDir, `gitcode-state-${digest}.json`);
  if (process.platform !== "win32") assert.equal(lstatSync(stateFile).mode & 0o077, 0);

  // 2. Identical round within 24h short-circuits to 1 unchanged object event.
  const second = await runCollector("collect", config, [request("pr:7")], "102", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:10:00.000Z",
    stateDir,
  });
  assert.equal(second.length, 1);
  assert.equal(second[0].type, "gitcode.object.observed");
  assert.equal(second[0].id, `gitcode:102:${target("pr:7")}:result`);
  const secondDetail = JSON.parse(second[0].detail);
  assert.equal(secondDetail.unchanged, true);
  assert.equal(secondDetail.coverage, "complete");
  assert.equal(secondDetail.baselineRun, "101");
  assert.equal(secondDetail.baselineObservedAt, "2026-12-20T09:00:00.000Z");
  assert.equal(secondDetail.comments.unchanged, true);
  assert.equal(secondDetail.comments.count, 0);
  assert.equal(secondDetail.comments.totalCount, 1);
  assert.match(secondDetail.objectFingerprint, /^[0-9a-f]{64}$/);
  assert.doesNotThrow(() => parseEvent(second[0]));

  // 3. Scheduled sweep (with scanRun) NEVER short-circuits even when baseline is fresh.
  const sweep = await runCollector(
    "collect",
    config,
    [
      {
        source: "gitcode-observation",
        type: "gitcode.verify.discovered",
        subject: target("pr:7"),
        detail: JSON.stringify({ scanRun: "99", scheduled: true }),
      },
    ],
    "103",
    {
      token,
      fetcher: makeFetcher(),
      now: () => "2026-12-20T09:12:00.000Z",
      stateDir,
    },
  );
  assert.ok(sweep.length > 1);
  assert.equal(JSON.parse(sweep[0].detail).unchanged, undefined);

  // 4. Changing thread resolved state invalidates object fingerprint -> full emit.
  resolved = true;
  const third = await runCollector("collect", config, [request("pr:7")], "104", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:20:00.000Z",
    stateDir,
  });
  assert.ok(third.some(({ type }) => type === "gitcode.comment.observed"));
  assert.equal(JSON.parse(third[0].detail).unchanged, undefined);

  // 5. Next unchanged round uses run 104 as its baseline.
  const fourth = await runCollector("collect", config, [request("pr:7")], "105", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:30:00.000Z",
    stateDir,
  });
  assert.equal(fourth.length, 1);
  assert.equal(JSON.parse(fourth[0].detail).baselineRun, "104");

  // 6. After 24h maxAge expires, full emit refreshes the baseline.
  const expired = await runCollector("collect", config, [request("pr:7")], "106", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-21T10:00:00.000Z",
    stateDir,
  });
  assert.ok(expired.length > 1);
  assert.equal(JSON.parse(expired[0].detail).unchanged, undefined);

  // 7. Changing comment body also invalidates.
  commentBody = "updated review";
  prUpdatedAt = "2026-12-21T10:05:00Z";
  const changedBody = await runCollector("collect", config, [request("pr:7")], "107", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-21T10:10:00.000Z",
    stateDir,
  });
  assert.ok(changedBody.some(({ type }) => type === "gitcode.comment.observed"));

  // 8. Corrupt or symlink state fails open to full emit without throwing.
  rmSync(stateFile);
  const decoy = join(dir, "decoy.json");
  writeFileSync(decoy, "{}", { mode: 0o600 });
  symlinkSync(decoy, stateFile);
  const fallback = await runCollector("collect", config, [request("pr:7")], "108", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-21T10:20:00.000Z",
    stateDir,
  });
  assert.ok(fallback.some(({ type }) => type === "gitcode.comment.observed"));
});

test("single-object verify short-circuits deterministic page_limit partial PRs and invalidates when updated_at changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gitcode-state-pagelimit-"));
  const stateDir = join(dir, "state");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = parseConfig(settings);
  let updatedAt = "2026-12-20T08:00:00Z";
  const makeFetcher = () =>
    fake((path, query) => {
      if (path === "/repos/Team/Repo/pulls/7")
        return {
          ...data(7),
          updated_at: updatedAt,
          head: { sha: "a".repeat(40), ref: "feat" },
          base: { sha: "b".repeat(40), ref: "main" },
        };
      if (path === "/repos/Team/Repo/pulls/7/comments") {
        const p = Number(query.get("page") ?? "1");
        return Array.from({ length: 20 }, (_, i) => ({
          id: p * 100 + i + 1,
          user: { id: 7, login: "alice" },
          body: `comment ${p}-${i}`,
        }));
      }
      return [];
    }).fetcher;

  const first = await runCollector("collect", config, [request("pr:7")], "201", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:00:00.000Z",
    stateDir,
  });
  const firstDetail = JSON.parse(first[0].detail);
  assert.equal(firstDetail.coverage, "partial");
  assert.equal(firstDetail.comments.reason, "page_limit");
  assert.equal(first.filter(({ type }) => type === "gitcode.comment.observed").length, 80);

  const second = await runCollector("collect", config, [request("pr:7")], "202", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:10:00.000Z",
    stateDir,
  });
  assert.equal(second.length, 1);
  const secondDetail = JSON.parse(second[0].detail);
  assert.equal(secondDetail.unchanged, true);
  assert.equal(secondDetail.coverage, "partial");
  assert.equal(secondDetail.comments.reason, "page_limit");
  assert.equal(secondDetail.comments.count, 0);
  assert.equal(secondDetail.comments.totalCount, 80);
  assert.equal(secondDetail.comments.unchanged, true);

  // If a comment arrives on page 5 (beyond page_limit), PR updated_at changes -> invalidates baseline.
  updatedAt = "2026-12-20T09:15:00Z";
  const third = await runCollector("collect", config, [request("pr:7")], "203", {
    token,
    fetcher: makeFetcher(),
    now: () => "2026-12-20T09:20:00.000Z",
    stateDir,
  });
  assert.equal(third.filter(({ type }) => type === "gitcode.comment.observed").length, 80);
  assert.equal(JSON.parse(third[0].detail).unchanged, undefined);
});

test("commentCacheRef stores comment payloads once by sha256 and emits slim comment references", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gitcode-comment-cache-"));
  const cacheDir = join(dir, "cache");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = parseConfig(settings);
  const longTable =
    "<table>" +
    Array.from({ length: 40 }, (_, i) => `<tr><td>job-${i}</td><td>${i === 0 ? "FAILED" : "SUCCESS"}</td></tr>`).join(
      "",
    ) +
    "</table>";
  const makeFetcher = () =>
    fake((path, query) => {
      if (path === "/repos/Team/Repo/pulls/7") return data(7);
      if (path === "/repos/Team/Repo/pulls/7/comments" && query.get("page") === "1")
        return [
          {
            id: 100,
            user: { id: 7, login: "alice" },
            body: "Please fix lock ordering",
            comment_type: "diff_comment",
            resolved: false,
            reply: [{ id: 101, user: { login: "me" }, created_at: now(), body: "done" }],
          },
          {
            id: 200,
            user: { id: 42, login: "ci-bot" },
            body: longTable,
            created_at: now(),
            updated_at: now(),
          },
        ];
      return [];
    }).fetcher;

  const events = await runCollector("collect", config, [request("pr:7")], "301", {
    token,
    fetcher: makeFetcher(),
    now,
    cacheDir,
    commentCacheRef: true,
  });
  const commentEvents = events.filter(({ type }) => type === "gitcode.comment.observed");
  assert.equal(commentEvents.length, 2);
  assert.equal(
    events.filter(
      ({ type, detail }) => type === "gitcode.evidence.observed" && JSON.parse(detail).facet === "ci-checks",
    ).length,
    0,
  );

  const [human, bot] = commentEvents.map(({ detail }) => JSON.parse(detail));
  assert.equal(human.bodyCached, true);
  assert.equal(human.body, undefined);
  assert.equal(human.cachePath, undefined);
  assert.match(human.bodySha256, /^[0-9a-f]{64}$/);
  assert.match(human.contentFingerprint, /^[0-9a-f]{64}$/);
  const hydratedHuman = readCommentCache(human.bodySha256, cacheDir);
  assert.equal(hydratedHuman?.body, "Please fix lock ordering");
  assert.deepEqual(hydratedHuman?.thread, { resolved: false, replies: 1, lastByOwner: true, lastAt: now() });

  assert.equal(bot.bodyCached, true);
  assert.equal(bot.ciSignal, "report");
  assert.equal(bot.reportRevision, "unverified");
  assert.equal(bot.ciReport, undefined);
  const hydratedBot = readCommentCache(bot.bodySha256, cacheDir) as { ciReport?: { checks: unknown[] } } | null;
  assert.equal(hydratedBot?.ciReport?.checks.length, 40);

  // When cacheDir is invalid (relative path), collector falls back cleanly to inline comments.
  const fallback = await runCollector("collect", config, [request("pr:7")], "302", {
    token,
    fetcher: makeFetcher(),
    now,
    cacheDir: "relative/not-allowed",
    commentCacheRef: true,
  });
  const fallbackHuman = JSON.parse(fallback.filter(({ type }) => type === "gitcode.comment.observed")[0].detail);
  assert.equal(fallbackHuman.bodyCached, undefined);
  assert.equal(fallbackHuman.body, "Please fix lock ordering");
});
