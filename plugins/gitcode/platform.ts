import { pages, type Read } from "./api.ts";
import { commitSha, pullRevision } from "./changes.ts";
import { evidenceParts, type Text } from "./evidence.ts";
import { actorId, decimal, record, type Config, type Target } from "./input.ts";

function relatedLink(value: unknown, kind: Target["kind"], repositories: Config["repositories"], text: Text) {
  const item = record(value);
  const number = decimal(item.number);
  const path = kind === "pr" ? "merge_requests" : "issues";
  const raw = typeof item.html_url === "string" ? item.html_url : "";
  const match = /^https:\/\/gitcode\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/(issues|merge_requests)\/([^/?#]+)\/?$/i.exec(
    raw,
  );
  if (!number || !match || match[2] !== path || match[3] !== number) return null;
  const repository = match[1].toLowerCase();
  const repo = repositories.get(repository);
  return {
    id: `${repository}:${number}`,
    permitted: Boolean(repo),
    repo: repository,
    kind,
    number,
    state: text(item.state, 32).text || null,
    link: `https://gitcode.com/${repo ?? repository}/${path}/${number}`,
    relationship: "platform_related",
  };
}

export async function platformLinks(read: Read, path: string, target: Target, config: Config, text: Text) {
  const isPull = target.kind === "pr";
  const endpoint = isPull ? "issues" : "pull_requests";
  const { items, coverage, reason } = await pages(read, `${path}/${endpoint}`, {}, (value) =>
    relatedLink(value, isPull ? "issue" : "pr", config.repositories, text),
  );
  return {
    meta: {
      facet: "platform-links",
      coverage,
      reason,
      excludedByScope: items.filter((item) => !item.permitted).length,
    },
    links: items.filter(({ permitted }) => permitted).map(({ id, permitted, ...link }) => link),
  };
}

function apiId(value: unknown) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) ? value : decimal(value);
}

function checkFields(item: Record<string, unknown>, text: Text) {
  const timestamp = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : text(value, 40).text || null;
  return {
    name: text(item.workflow_name ?? item.name ?? item.title, 120).text || null,
    status: text(item.status, 48).text || null,
    conclusion: text(item.conclusion, 48).text || null,
    startedAt: timestamp(item.start_time ?? item.started_at ?? item.run_started_at),
    completedAt: timestamp(item.end_time ?? item.completed_at),
    updatedAt: timestamp(item.updated_at),
  };
}

async function workflowRuns(read: Read, path: string, number: string, headSha: string) {
  const matches = new Map<string, Record<string, unknown>>();
  const seen = new Set<string>();
  let total: number | undefined;
  for (let page = 1; page <= 4; page += 1) {
    const reply = await read(path, { pull_request_id: number, page: String(page), per_page: "20" });
    if ("reason" in reply) return { matches, reason: reply.reason };
    const data = record(reply.value);
    if (
      !Array.isArray(data.workflow_runs) ||
      typeof data.total_count !== "number" ||
      !Number.isSafeInteger(data.total_count) ||
      data.total_count < 0 ||
      data.workflow_runs.length > 20
    )
      return { matches, reason: "invalid_response" };
    if (total !== undefined && total !== data.total_count) return { matches, reason: "run_count_changed" };
    total = data.total_count;
    for (const value of data.workflow_runs) {
      const run = record(value);
      const id = apiId(run.workflow_run_id ?? run.id);
      const sha = commitSha(run.head_sha);
      if (!id || !sha || seen.has(id)) return { matches, reason: "invalid_or_repeated_run" };
      seen.add(id);
      if (sha === headSha) matches.set(id, run);
    }
    if (seen.size === total) return { matches };
    if (seen.size > total || !data.workflow_runs.length) return { matches, reason: "run_count_mismatch" };
  }
  return { matches, reason: "run_page_limit" };
}

async function workflowJobs(read: Read, path: string, runId: string, text: Text) {
  const reply = await read(`${path}/${encodeURIComponent(runId)}/jobs`);
  if ("reason" in reply) return { rows: [], reason: reply.reason };
  const data = record(reply.value);
  if (
    !Array.isArray(data.jobs) ||
    typeof data.total_count !== "number" ||
    !Number.isSafeInteger(data.total_count) ||
    data.total_count < 0
  )
    return { rows: [], reason: "invalid_job_response" };
  const seen = new Set<string>();
  const rows = data.jobs.flatMap((value) => {
    const job = record(value);
    const jobId = apiId(job.job_run_id ?? job.id ?? job.job_id);
    if (!jobId || seen.has(jobId)) return [];
    seen.add(jobId);
    return [{ kind: "job", runId, jobId, ...checkFields(job, text) }];
  });
  const reason =
    data.jobs.length !== rows.length || rows.length > data.total_count
      ? "invalid_job_response"
      : rows.length < data.total_count
        ? "job_count_mismatch"
        : undefined;
  return { rows, reason };
}

export async function platformCi(read: Read, target: Target, headSha: string | null, text: Text) {
  const meta = { facet: "current-ci", source: "actions", headSha };
  if (!headSha)
    return { observed: false, meta: { ...meta, coverage: "failed", reason: "missing_pr_revision" }, rows: [] };
  const path = `/v8/repos/${target.repo}/actions/runs`;
  const { matches, reason } = await workflowRuns(read, path, target.number, headSha);
  if (!matches.size)
    return {
      observed: false,
      meta: { ...meta, coverage: reason ? "failed" : "unverified", reason: reason ?? "no_matching_run" },
      rows: [],
    };
  const checked = [...matches].slice(0, 5);
  const byRun = await Promise.all(
    checked.map(async ([runId, run]) => {
      const jobs = await workflowJobs(read, path, runId, text);
      return {
        ...jobs,
        rows: [{ kind: "run", runId, ...checkFields(run, text), jobsReason: jobs.reason }, ...jobs.rows],
      };
    }),
  );
  const gap = reason ?? (checked.length < matches.size ? "run_detail_limit" : byRun.find((run) => run.reason)?.reason);
  return {
    observed: true,
    meta: { ...meta, coverage: gap ? "partial" : "complete", reason: gap, matchedRuns: matches.size },
    rows: byRun.flatMap(({ rows }) => rows),
  };
}

type ClosureRow = { kind: string; at: string; login: string; id: string };

const LOG_PAGE_SIZE = 100;
const LOG_PAGE_LIMIT = 3;

function closureRow(value: unknown, text: Text): ClosureRow | null {
  const log = record(value);
  if (log.action !== "discussion" && log.action !== "merged") return null;
  const user = record(log.user);
  const at = text(log.created_at, 40);
  const login = text(user.login, 64);
  const id = actorId(user.id);
  // A row without an actor or a time cannot say who did what, and a cut login could name
  // a different contributor.
  if (!at.text || !login.text || login.truncated || !id) return null;
  return { kind: log.action, at: at.text, login: login.text, id };
}

async function operateLogs(read: Read, path: string, text: Text) {
  const rows: ClosureRow[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= LOG_PAGE_LIMIT; page += 1) {
    const reply = await read(path, { per_page: String(LOG_PAGE_SIZE), page: String(page) });
    // A read that stops midway cannot say who acted last, so earlier pages are not kept.
    if ("reason" in reply) return { rows: [], coverage: "failed" as const, reason: reply.reason };
    const value = reply.value;
    if (!Array.isArray(value) || value.length > LOG_PAGE_SIZE)
      return { rows: [], coverage: "failed" as const, reason: "invalid_response" };
    for (const entry of value) {
      const row = closureRow(entry, text);
      if (!row) continue;
      const key = decimal(record(entry).id) ?? JSON.stringify(row);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
    // A short page is the end of the log; a full last page may hide more rows behind the limit.
    if (value.length < LOG_PAGE_SIZE) return { rows, coverage: "complete" as const };
  }
  return { rows, coverage: "partial" as const, reason: "operate_log_limit" };
}

// Closure is behaviour evidence: who marked every discussion resolved and who merged. It is
// only a facet of its own and never decides the object's coverage, and it cannot throw.
export async function platformClosure(read: Read, path: string, text: Text) {
  const meta = { facet: "closure", source: "operate_logs" };
  try {
    const { coverage, reason, rows } = await operateLogs(read, `${path}/operate_logs`, text);
    return { meta: { ...meta, coverage, ...(reason ? { reason } : {}) }, rows };
  } catch {
    return { meta: { ...meta, coverage: "failed", reason: "invalid_response" }, rows: [] };
  }
}

function reviewEntry(value: unknown, text: Text) {
  const item = record(value);
  const id = actorId(item.id);
  const reviewer = text(item.login, 64);
  const state = text(item.accept_status, 48);
  if (!id || !reviewer.text || reviewer.truncated || !state.text || state.truncated) return null;
  const decision =
    state.text === "reject"
      ? "CHANGES_REQUESTED"
      : state.text === "true" && item.accept === true
        ? "APPROVED"
        : state.text === "optional" && item.accept === false
          ? "REVIEW_REQUIRED"
          : null;
  return { id, reviewerId: id, reviewer: reviewer.text, state: state.text, decision };
}

export function platformReviews(item: Record<string, unknown>, text: Text) {
  const raw = item.approval_reviewers;
  const reviews = new Map<string, NonNullable<ReturnType<typeof reviewEntry>>>();
  let complete = Array.isArray(raw) && raw.length <= 100;
  if (Array.isArray(raw)) {
    for (const value of raw.slice(0, 100)) {
      const review = reviewEntry(value, text);
      if (!review || reviews.has(review.id)) complete = false;
      else {
        if (!review.decision) complete = false;
        reviews.set(review.id, review);
      }
    }
  }
  const rows = [...reviews.values()];
  const { headSha } = pullRevision(item);
  const gate = record(item.mergeable_state);
  const rejected = rows.some(({ decision }) => decision === "CHANGES_REQUESTED");
  const approved = rows.some(({ decision }) => decision === "APPROVED");
  const pending = rows.some(({ decision }) => decision === "REVIEW_REQUIRED");
  const decision = !complete
    ? undefined
    : rejected
      ? "CHANGES_REQUESTED"
      : approved && gate.approval_reviewers_required_passed === true && gate.approval_approvers_required_passed === true
        ? "APPROVED"
        : pending ||
            gate.approval_reviewers_required_passed === false ||
            gate.approval_approvers_required_passed === false
          ? "REVIEW_REQUIRED"
          : rows.length === 0
            ? null
            : undefined;
  return {
    meta: {
      facet: "reviews",
      scope: "current",
      ...(headSha ? { headSha } : {}),
      coverage: complete ? "complete" : Array.isArray(raw) ? "partial" : "unverified",
      ...(decision !== undefined ? { decision } : {}),
      count: rows.length,
    },
    reviews: rows,
    decision,
  };
}

export function platformParts(
  links: Awaited<ReturnType<typeof platformLinks>>,
  ci: Awaited<ReturnType<typeof platformCi>> | null,
  reviews: Awaited<ReturnType<typeof platformReviews>> | null,
  closure: Awaited<ReturnType<typeof platformClosure>> | null,
  maxParts: number,
) {
  // Closure and reviews each keep one part so that long link or check lists cannot crowd them out.
  const reserved = (ci ? 1 : 0) + (reviews ? 1 : 0) + (closure ? 1 : 0);
  const linksParts = evidenceParts(links.meta, "links", links.links, Math.max(1, maxParts - reserved));
  let remaining = Math.max(0, maxParts - linksParts.length);
  const afterCi = (reviews ? 1 : 0) + (closure ? 1 : 0);
  const ciParts = ci && remaining > 0 ? evidenceParts(ci.meta, "rows", ci.rows, Math.max(1, remaining - afterCi)) : [];
  remaining = Math.max(0, remaining - ciParts.length);
  const reviewParts =
    reviews && remaining > 0
      ? evidenceParts(reviews.meta, "rows", reviews.reviews, Math.max(1, remaining - (closure ? 1 : 0)))
      : [];
  remaining = Math.max(0, remaining - reviewParts.length);
  const closureParts = closure && remaining > 0 ? evidenceParts(closure.meta, "rows", closure.rows, remaining) : [];
  return [...linksParts, ...ciParts, ...reviewParts, ...closureParts];
}
