import { createHash } from "node:crypto";
import { author, checkAccount, owned, ownedAccount, pages, reader, type Options, type Read } from "./api.ts";
import { changes, pullRevision } from "./changes.ts";
import { evidenceParts, pack, writeCommentCache, type Evidence, type Text } from "./evidence.ts";
import {
  ACCOUNT_SCOPE,
  actorId,
  decimal,
  DISCOVER,
  FOLLOW,
  parseConfig,
  readTarget,
  record,
  scanSubject,
  SWEEP,
  VERIFY,
  type Config,
  type Target,
} from "./input.ts";
import { platformCi, platformClosure, platformLinks, platformParts, platformReviews } from "./platform.ts";
import { references } from "./references.ts";
import { ciReport, reviewSummary } from "./reports.ts";
import { DEFAULT_STATE_MAX_AGE_MS, readBaselineState, writeBaselineState } from "./state.ts";

export { parseConfig };

type Event = { id: string; type: string; subject: string; summary: string; detail: string; link: string };
type Emit = (type: string, summary: string, data: object, suffix?: string) => Event;
type Scan = NonNullable<ReturnType<typeof readTarget>> & { run: string };

function textReader(token: string): Text {
  return (value, limit) => {
    const input = typeof value === "string" ? value.replaceAll(token, "[redacted]") : "";
    const clean = input
      .replace(/((?:access[_-]token|private[_-]token)=)[^&#\s"'<>]+/gi, "$1[redacted]")
      .toWellFormed()
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
      .trim();
    const chars = [...clean];
    return { text: chars.slice(0, limit).join(""), truncated: chars.length > limit };
  };
}

const collection = (target: Target) => (target.kind === "pr" ? "pulls" : "issues");
function linkFor({ repo, kind, number }: Target) {
  if (repo === ACCOUNT_SCOPE)
    return kind === "pr" ? "https://gitcode.com/dashboard/pulls" : "https://gitcode.com/dashboard/issues";
  const repoUrl = `https://gitcode.com/${repo}`;
  if (number === "own") return repoUrl;
  return `${repoUrl}/${kind === "pr" ? "merge_requests" : "issues"}/${number}`;
}

function schedule(config: Config, run: string): Event[] {
  const make = (type: string, subject: string): Event => ({
    id: `gitcode:${run}:${subject}`,
    type,
    subject,
    summary: type === SWEEP ? "发现本人事项" : "核实 GitCode 事项",
    detail: JSON.stringify({ scheduled: true, scanRun: run }),
    link: "",
  });
  const repos = config.accountWide ? [ACCOUNT_SCOPE] : [...config.repositories.keys()];
  const found = repos.flatMap((repo) => ["pr", "issue"].map((kind) => make(SWEEP, `gitcode:${repo}:${kind}:own`)));
  return [...found, ...config.targets.map(({ subject }) => make(VERIFY, subject))];
}

function scanEvent(scan: Scan, type: string, subject: string): Event {
  return {
    id: `gitcode:scan:${scan.scanRun ?? scan.run}:${type}:${subject}`,
    type,
    subject,
    summary: "继续核实 GitCode 事项",
    detail: JSON.stringify({ scanRun: scan.scanRun ?? scan.run, scheduled: scan.scheduled }),
    link: "",
  };
}

async function discover(scan: Scan, config: Config, read: Read, emit: Emit) {
  const { target } = scan;
  const filter = target.kind === "pr" ? "author" : "creator";
  if (target.repo === ACCOUNT_SCOPE) {
    const { items, nextPage, ...coverage } = await ownedAccount(read, target.kind, config.account, target.page);
    const ownedItems = items.filter(
      ({ owned: isOwned, repo }) =>
        isOwned && (config.repositories.size === 0 || config.repositories.has(repo.toLowerCase())),
    );
    const subjects = ownedItems.map(({ repo, number }) => scanSubject({ ...target, repo }, 1, number));
    const nextRequest = nextPage && { type: scan.auto ? SWEEP : DISCOVER, subject: scanSubject(target, nextPage) };
    const queued =
      scan.auto && scan.canFollow
        ? subjects.flatMap((subject) =>
            scan.scheduled && config.targets.some((item) => item.subject === subject)
              ? []
              : [scanEvent(scan, FOLLOW, subject)],
          )
        : [];
    const continued = scan.auto && scan.canContinue && nextRequest;
    return [
      emit("gitcode.discovery.observed", "GitCode 本人事项发现", {
        ...coverage,
        scope: "account",
        subjects,
        ...(target.page > 1 ? { startPage: target.page, canonicalSubject: scanSubject(target) } : {}),
        ...(nextRequest ? { nextRequest } : {}),
        ...(scan.auto
          ? { queued: queued.length, continuationQueued: Boolean(continued), followLimit: !scan.canFollow }
          : {}),
      }),
      ...queued,
      ...(continued ? [scanEvent(scan, continued.type, continued.subject)] : []),
    ];
  }
  const { items, nextPage, ...coverage } = await owned(
    read,
    `/repos/${target.repo}/${collection(target)}`,
    filter,
    config.account,
    target.page,
  );
  const numbers = items.filter(({ owned }) => owned).map(({ id }) => id);
  const nextRequest = nextPage && { type: scan.auto ? SWEEP : DISCOVER, subject: scanSubject(target, nextPage) };
  const queued =
    scan.auto && scan.canFollow
      ? numbers.flatMap((number) => {
          const subject = scanSubject(target, 1, number);
          return scan.scheduled && config.targets.some((item) => item.subject === subject)
            ? []
            : [scanEvent(scan, FOLLOW, subject)];
        })
      : [];
  const continued = scan.auto && scan.canContinue && nextRequest;
  return [
    emit("gitcode.discovery.observed", "GitCode 本人事项发现", {
      ...coverage,
      numbers,
      ...(target.page > 1 ? { startPage: target.page, canonicalSubject: scanSubject(target) } : {}),
      ...(nextRequest ? { nextRequest } : {}),
      ...(scan.auto
        ? { queued: queued.length, continuationQueued: Boolean(continued), followLimit: !scan.canFollow }
        : {}),
    }),
    ...queued,
    ...(continued ? [scanEvent(scan, continued.type, continued.subject)] : []),
  ];
}

function prFacts(item: Record<string, unknown>, text: Text) {
  const gate = record(item.mergeable_state);
  const bool = (value: unknown) => (typeof value === "boolean" ? value : null);
  const integer = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);
  const base = text(record(item.base).ref, 120);
  const head = text(record(item.head).ref, 120);
  return {
    ...pullRevision(item),
    baseRef: base.text || null,
    baseRefTruncated: base.truncated,
    headRef: head.text || null,
    headRefTruncated: head.truncated,
    mergedAt: text(item.merged_at, 40).text || null,
    closeRelatedIssuesOnMerge: bool(item.close_related_issue),
    draft: bool(item.draft),
    mergeable: bool(item.mergeable),
    canMergeCheck: bool(item.can_merge_check),
    mergeGate: {
      state: bool(gate.state),
      ciStatePassed: bool(gate.ci_state_passed),
      discussionPassed: bool(gate.resolve_discussion_passed),
      conflictPassed: bool(gate.conflict_passed),
    },
    approvalGate: {
      reviewersPassed: bool(gate.approval_reviewers_required_passed),
      approversPassed: bool(gate.approval_approvers_required_passed),
      testersPassed: bool(gate.approval_testers_required_passed),
      approversResult: integer(gate.approval_approvers_result),
      testersResult: integer(gate.approval_testers_result),
    },
  };
}

function issueFacts(item: Record<string, unknown>, text: Text) {
  return {
    issueState: text(item.issue_state, 64).text || null,
    issueType: text(item.issue_type, 64).text || null,
    priority: typeof item.priority === "number" && Number.isSafeInteger(item.priority) ? item.priority : null,
    priorityName: text(record(item.issue_priority_detail).title, 64).text || null,
    finishedAt: text(item.finished_at, 40).text || null,
    stateName: text(record(item.issue_state_detail).title, 64).text || null,
  };
}

function labels(raw: unknown, text: Text) {
  if (!Array.isArray(raw)) return { labels: null, labelsTruncated: false };
  const shown = raw.slice(0, 12).map((label) => text(typeof label === "string" ? label : record(label).name, 50));
  return {
    labels: shown.map((label) => label.text).filter(Boolean),
    labelsTruncated: raw.length > shown.length || shown.some((label) => label.truncated || !label.text),
  };
}

function thread(item: Record<string, unknown>, account: string, text: Text) {
  const reply = Array.isArray(item.reply) ? item.reply : null;
  let lastAt: string | null = null;
  let lastByOwner: boolean | null = null;
  let latest = -Infinity;
  let lastId = 0n;
  for (const response of reply ?? []) {
    const row = record(response);
    // Editing an older reply does not give its author the last word.
    const at = [row.created_at, row.updated_at].find(
      (value): value is string =>
        typeof value === "string" && /^\d{4}-\d\d-\d\d[T ]/.test(value) && Number.isFinite(Date.parse(value)),
    );
    if (!at) continue;
    const timestamp = Date.parse(at);
    const id = BigInt(decimal(row.id) ?? 0);
    if (timestamp < latest || (timestamp === latest && id <= lastId)) continue;
    latest = timestamp;
    lastId = id;
    lastAt = text(at, 40).text;
    const login = author(row)?.trim();
    lastByOwner = login ? login.toLowerCase() === account.toLowerCase() : null;
  }
  return {
    resolved: typeof item.resolved === "boolean" ? item.resolved : null,
    replies: reply?.length ?? null,
    lastByOwner,
    lastAt,
  };
}

function* prose(body: string) {
  let fence = "";
  for (const line of body.split(/\r?\n/)) {
    const marker = line.trimStart().match(/^(?:~~~|```)/)?.[0];
    if (marker) fence = fence === marker ? "" : fence || marker;
    else if (!fence && !line.trimStart().startsWith(">")) yield line;
  }
}

function reviewTopics(body: string, text: Text) {
  const topics: string[] = [];
  let depth = Infinity;
  for (const line of prose(body)) {
    const match = /^([ \t]*)([1-5])[.、)]\s*(\S.*)$/.exec(line.trimEnd());
    if (!match || /[；;。]$/.test(match[3])) continue;
    const indent = match[1].length;
    if (match[2] === "1" && indent < depth) {
      depth = indent;
      topics.length = 0;
    }
    if (indent === depth && Number(match[2]) === topics.length + 1) topics.push(text(match[3], 50).text);
  }
  return topics;
}

function requiresPrs(body: unknown, target: Target) {
  const found = new Set<string>();
  if (typeof body !== "string") return [];
  for (const line of Array.from(prose(body)).flatMap((row) => row.split("。"))) {
    const declaration =
      /^(?:[-*]\s+)?(?:(?:本\s*PR\s*)?依赖|(?:[\w-]{1,30}\s*)?前置由|(?:建议|请)?先合入)\s*[：:]?\s*(.+)$/i.exec(
        line.trim(),
      );
    if (!declaration) continue;
    const ref = declaration[1];
    const linked =
      /^\[[^!\]]*!([1-9]\d{0,19})\]\(https:\/\/gitcode\.com\/([^/\s]+\/[^/\s]+)\/merge_requests\/\1\)/i.exec(ref);
    const number =
      linked?.[2].toLowerCase() === target.repo.toLowerCase() ? linked[1] : /^!([1-9]\d{0,19})(?![\w/])/.exec(ref)?.[1];
    if (number && number !== target.number) found.add(number);
    if (found.size === 5) break;
  }
  return [...found];
}

function comment(value: unknown, text: Text, { botIds, account }: Config) {
  const item = record(value);
  const id = decimal(item.id);
  if (!id || typeof item.body !== "string") return null;
  const publisher = actorId(record(item.user).id);
  const body = text(item.body, 1100);
  const report = publisher && botIds.has(publisher);
  const entry = {
    id,
    authorId: publisher,
    author: text(author(item), 64).text,
    createdAt: text(item.created_at, 40).text,
    updatedAt: text(item.updated_at, 40).text,
    commentType: text(item.comment_type, 32).text || null,
    body: body.text,
    bodyTruncated: body.truncated,
    reviewSummary: reviewSummary(item.body),
    ...(item.comment_type === "diff_comment"
      ? { thread: thread(item, account, text), reviewTopics: reviewTopics(item.body, text) }
      : {}),
  };
  // The fingerprint covers content only, so downstream consumers can tell an unchanged comment from a new one;
  // the collector itself still emits every comment each round.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        id: entry.id,
        authorId: entry.authorId,
        body: entry.body,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        commentType: entry.commentType,
      }),
    )
    .digest("hex");
  return {
    id,
    entry: report ? { ...entry, reportRevision: "unverified" } : entry,
    fingerprint,
    report: report ? ciReport(item.body, text) : undefined,
  };
}

function splitReport(entry: object, report: NonNullable<ReturnType<typeof ciReport>>) {
  const budget = Math.min(1000, 3500 - JSON.stringify(entry).length);
  let size = 2;
  let inline = 0;
  for (const check of report.checks) {
    size += JSON.stringify(check).length + 1;
    if (size > budget) break;
    inline += 1;
  }
  return { ...report, checks: report.checks.slice(0, inline), overflow: report.checks.slice(inline) };
}

function discussionEvents(
  items: NonNullable<ReturnType<typeof comment>>[],
  maxParts: number,
  emit: Emit,
  cache?: { cacheDir?: string; commentCacheRef?: boolean },
) {
  const comments = items.map(({ id, entry, fingerprint, report }) => {
    let cached: { bodySha256: string } | null = null;
    if (cache?.commentCacheRef && cache.cacheDir) {
      const payload: Record<string, unknown> = {
        body: entry.body,
        reviewSummary: entry.reviewSummary,
        ...("thread" in entry ? { thread: entry.thread, reviewTopics: entry.reviewTopics } : {}),
        ...(report ? { ciReport: report } : {}),
      };
      cached = writeCommentCache(payload, cache.cacheDir);
    }
    return {
      id,
      entry,
      fingerprint,
      rawReport: report,
      cached,
      report: !cached && report ? splitReport(entry, report) : undefined,
    };
  });
  const rows = comments.flatMap(({ id: commentId, report }) =>
    report ? report.overflow.map((check, index) => ({ ...check, commentId, index: index + report.checks.length })) : [],
  );
  const parts =
    rows.length && maxParts > 0
      ? evidenceParts({ facet: "ci-checks", coverage: "complete" }, "rows", rows, maxParts)
      : [];
  const counts = new Map<string, number>();
  for (const { rows: checks } of parts)
    for (const { commentId } of checks) counts.set(commentId, (counts.get(commentId) ?? 0) + 1);
  const events = comments.map(({ id, entry, fingerprint, rawReport, cached, report }) => {
    if (cached) {
      return emit(
        "gitcode.comment.observed",
        "GitCode 评论证据",
        {
          id: entry.id,
          authorId: entry.authorId,
          author: entry.author,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          commentType: entry.commentType,
          bodyTruncated: entry.bodyTruncated,
          contentFingerprint: fingerprint,
          ...(rawReport ? { reportRevision: "unverified", ciSignal: rawReport.signal } : {}),
          bodyCached: true,
          bodySha256: cached.bodySha256,
        },
        id,
      );
    }
    if (!report)
      return emit("gitcode.comment.observed", "GitCode 评论证据", { ...entry, contentFingerprint: fingerprint }, id);
    const { overflow, ...inline } = report;
    const continued = counts.get(id) ?? 0;
    const ciReport = { ...inline, continued, omitted: overflow.length - continued };
    return emit(
      "gitcode.comment.observed",
      "GitCode 评论证据",
      { ...entry, ciReport, contentFingerprint: fingerprint },
      id,
    );
  });
  return [...events, ...emitEvidence(parts, emit)];
}

function logins(raw: unknown, text: Text) {
  if (!Array.isArray(raw)) return { names: null, incomplete: true };
  const entries = raw.slice(0, 12).map((entry) => text(typeof entry === "string" ? entry : record(entry).login, 64));
  return {
    names: [...new Set(entries.map(({ text }) => text).filter(Boolean))].sort(),
    incomplete: entries.length < raw.length || entries.some(({ text, truncated }) => !text || truncated),
  };
}

function people(target: Target, item: Record<string, unknown>, text: Text) {
  const assignees = logins(item.assignees, text);
  const testers = target.kind === "pr" ? logins(item.testers, text) : null;
  const data = {
    facet: "people",
    coverage: assignees.incomplete || testers?.incomplete ? "partial" : "complete",
    assignees: assignees.names,
    ...(testers ? { testers: testers.names } : {}),
  };
  if (target.kind !== "pr") return data;
  const raw = item.approval_reviewers;
  if (!Array.isArray(raw)) return { ...data, approvalReviewers: null, approvalCoverage: "unverified" };
  const reviewers = raw.slice(0, 12).flatMap((value) => {
    const reviewer = record(value);
    const login = text(reviewer.login ?? record(reviewer.user).login, 64);
    const state = text(reviewer.accept_status ?? reviewer.state ?? reviewer.status, 48);
    return login.text && !login.truncated && !state.truncated
      ? [
          {
            id: actorId(reviewer.id ?? record(reviewer.user).id),
            login: login.text,
            accepted: typeof reviewer.accept === "boolean" ? reviewer.accept : null,
            state: state.text || null,
          },
        ]
      : [];
  });
  const { chunks } = pack(reviewers, 3500 - JSON.stringify(data).length, 1);
  const approvalReviewers = chunks[0];
  return {
    ...data,
    approvalReviewers,
    approvalCoverage: approvalReviewers.length === raw.length ? "complete" : "partial",
  };
}

async function related(
  target: Target,
  item: Record<string, unknown>,
  read: Read,
  token: string,
  account: string,
  text: Text,
  maxFileParts: number,
) {
  const evidence =
    target.kind === "pr"
      ? await changes(read, target, item, token, maxFileParts)
      : await references(read, target, account, text);
  return [people(target, item, text), ...evidence];
}

function emitEvidence(values: Evidence[], emit: Emit) {
  return values.map((data, index) =>
    emit("gitcode.evidence.observed", "GitCode 补充证据", data, `evidence:${data.facet}:${index + 1}`),
  );
}

async function verify(scan: Scan, read: Read, config: Config, options: Options, emit: Emit) {
  const { target } = scan;
  const { token } = options;
  const path = `/repos/${target.repo}/${collection(target)}/${target.number}`;
  const reply = await read(path);
  if ("reason" in reply) return [failed(emit, target, reply.reason)];
  const item = record(reply.value);
  if (decimal(item.number) !== target.number || typeof item.state !== "string" || !item.state)
    return [failed(emit, target, "invalid_response")];
  if (
    config.accountWide &&
    !config.repositories.has(target.repo.toLowerCase()) &&
    !config.targets.some(
      ({ repo, number, kind }) => repo === target.repo && number === target.number && kind === target.kind,
    ) &&
    author(item)?.toLowerCase() !== config.account.toLowerCase()
  )
    return [failed(emit, target, "account_scope_mismatch")];
  const text = textReader(token);
  const body = text(item.body, 400);
  const { items, nextPage, ...comments } = await pages(
    read,
    `${path}/comments`,
    {},
    (value) => comment(value, text, config),
    20,
    target.page,
  );
  const nextRequest = nextPage && { type: VERIFY, subject: scanSubject(target, nextPage) };
  const continued = scan.auto && scan.canFollow && nextRequest;
  const follow = continued ? [scanEvent(scan, FOLLOW, continued.subject)] : [];
  const firstPage = target.page === 1;
  const maxFileParts = Math.min(8, Math.floor((100 - items.length - 6 - follow.length) / 2));
  const reviews = firstPage && target.kind === "pr" ? platformReviews(item, text) : null;
  const [evidence, links, ci, closure] = await Promise.all(
    firstPage
      ? [
          related(target, item, read, token, config.account, text, maxFileParts),
          platformLinks(read, path, target, config, text),
          target.kind === "pr" ? platformCi(read, target, pullRevision(item).headSha, text) : null,
          target.kind === "pr" ? platformClosure(read, path, text) : null,
        ]
      : [[], null, null, null],
  );
  const available = 100 - 1 - items.length - evidence.length - follow.length;
  const structured = links ? platformParts(links, ci, reviews, closure, Math.min(10, available - 1)) : [];
  const objectPayload = {
    coverage: (comments.coverage === "complete" ? "complete" : "partial") as "complete" | "partial",
    ...(firstPage ? {} : { scope: "comment-page", canonicalSubject: scanSubject(target) }),
    title: text(item.title, 150).text,
    state: text(item.state, 32).text,
    author: text(author(item), 64).text,
    updatedAt: text(item.updated_at, 40).text,
    createdAt: text(item.created_at ?? item.issue_created_at, 40).text || null,
    closedAt: text(item.closed_at ?? item.issue_closed_at, 40).text || null,
    body: body.text,
    bodyTruncated: body.truncated,
    ...labels(item.labels, text),
    ...(target.kind === "pr"
      ? {
          ...prFacts(item, text),
          requiresPrs: requiresPrs(item.body, target),
          currentCi: ci?.observed ? "observed" : "unverified",
          ...(reviews?.decision !== undefined ? { reviewDecision: reviews.decision } : {}),
        }
      : issueFacts(item, text)),
    comments: {
      ...comments,
      count: items.length,
      ...(firstPage ? {} : { startPage: target.page }),
      ...(nextRequest ? { nextRequest, continuationQueued: Boolean(continued) } : {}),
    },
  };
  const allEvidence = [...evidence, ...structured];
  const singleObject = !scan.scanRun && firstPage;
  const stableCoverage =
    comments.coverage === "complete" || (comments.coverage === "partial" && comments.reason === "page_limit");
  if (singleObject && stableCoverage && options.stateDir) {
    const observedAt = (options.now ?? (() => new Date().toISOString()))();
    const objectFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          object: objectPayload,
          comments: items.map(({ id, fingerprint, entry }) => ({
            id,
            fingerprint,
            ...("thread" in entry ? { thread: entry.thread } : {}),
          })),
          evidence: allEvidence,
        }),
      )
      .digest("hex");
    const prior = readBaselineState(options.stateDir, target.subject, config.account);
    const maxAgeMs = options.stateMaxAgeMs ?? DEFAULT_STATE_MAX_AGE_MS;
    const nowMs = Date.parse(observedAt);
    const priorMs = prior ? Date.parse(prior.baselineObservedAt) : Number.NaN;
    const fresh =
      prior !== null &&
      Number.isFinite(nowMs) &&
      Number.isFinite(priorMs) &&
      nowMs >= priorMs &&
      nowMs - priorMs <= maxAgeMs;
    if (fresh && prior.objectFingerprint === objectFingerprint && prior.coverage === objectPayload.coverage) {
      const revision = target.kind === "pr" ? pullRevision(item) : null;
      return [
        emit("gitcode.object.observed", "GitCode 事项核实（无变化）", {
          coverage: objectPayload.coverage,
          unchanged: true,
          objectFingerprint,
          baselineRun: prior.baselineRun,
          baselineObservedAt: prior.baselineObservedAt,
          state: objectPayload.state,
          ...(revision ? { headSha: revision.headSha, baseSha: revision.baseSha } : {}),
          comments: {
            ...comments,
            count: 0,
            totalCount: items.length,
            unchanged: true,
            ...(nextRequest ? { nextRequest, continuationQueued: Boolean(continued) } : {}),
          },
        }),
      ];
    }
    writeBaselineState(options.stateDir, {
      version: 1,
      subject: target.subject,
      account: config.account,
      objectFingerprint,
      coverage: objectPayload.coverage,
      baselineRun: scan.run,
      baselineObservedAt: observedAt,
    });
  }
  const object = emit("gitcode.object.observed", "GitCode 事项核实", objectPayload);
  const discussion = discussionEvents(items, available - structured.length, emit, {
    cacheDir: options.cacheDir,
    commentCacheRef: options.commentCacheRef,
  });
  return [object, ...discussion, ...emitEvidence(allEvidence, emit), ...follow];
}

function failed(emit: Emit, target: Target | null, reason: string) {
  const type = target?.number === "own" ? "discovery" : target ? "object" : "request";
  return emit(`gitcode.${type}.observed`, "GitCode 未取得观察", { coverage: "failed", reason });
}

function emitter(
  run: string,
  account: string,
  target: Target | null,
  now = () => new Date().toISOString(),
  scanRun?: string | null,
): Emit {
  const subject = target ? target.subject : "gitcode:invalid";
  return (type, summary, data, suffix = "result") => ({
    id: `gitcode:${run}:${subject}:${suffix}`,
    type,
    subject,
    summary,
    detail: JSON.stringify({
      version: 1,
      observedAt: now(),
      account,
      ...(scanRun ? { scanRun } : {}),
      ...data,
    }),
    link: target ? linkFor(target) : "",
  });
}

export async function runCollector(
  mode: "schedule" | "collect",
  config: Config,
  events: unknown[],
  run: string,
  options: Options,
): Promise<Event[]> {
  if (!decimal(run)) throw new Error("采集轮次无效");
  if (mode === "schedule") return schedule(config, run);
  const input = readTarget(events, config);
  const target = input?.target ?? null;
  const scanRun = input?.auto ? (input.scanRun ?? run) : null;
  const emit = emitter(run, config.account, target, options.now, scanRun);
  if (!input || !target) return [failed(emit, null, "invalid_request")];
  if (!options.token) return [failed(emit, target, "missing_token")];
  const read = reader(options);
  const error = await checkAccount(read, config.account);
  if (error) return [failed(emit, target, error)];
  const scan = { ...input, scanRun, run };
  if (target.number === "own") return discover(scan, config, read, emit);
  return verify(scan, read, config, options, emit);
}
