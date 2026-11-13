// GitHub webhooks, checked against the repository's secret and turned into events: `issues.opened`,
// `pull_request.labeled`, `issue_comment.created` and so on, the object's number as the subject. In rules.json:
//   "sources": { "github": { "name": "GitHub", "adapter": "github" } }, and AGENT_AUTOLOOP_SECRET_GITHUB in secrets.env.
//
// Events that carry no object number (check_run, check_suite, status, workflow_run, push) put a trusted clue line in
// `detail`: `head=<sha>` plus the branch and, only when the signed payload lists them, the associated PR numbers.
// The workbench registry matches that head against the PR heads it has registered; the clue never invents a PR
// number and never changes a subject, type or summary an older version would have produced.
import { createHmac, timingSafeEqual } from "node:crypto";

type Input = { headers: Record<string, string | string[] | undefined>; body: string; secret: string };

const CI_EVENTS = new Set(["check_run", "check_suite", "status", "workflow_run"]);

export default function github({ headers, body, secret }: Input) {
  const sign = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const given = String(headers["x-hub-signature-256"] ?? "");
  const signed = secret && given.length === sign.length && timingSafeEqual(Buffer.from(given), Buffer.from(sign));
  if (!signed) throw new Error("signature");
  const kind = String(headers["x-github-event"] ?? "");
  if (kind === "ping") return [];
  const payload = JSON.parse(body);
  const object = payload.pull_request ?? payload.issue ?? payload.discussion ?? payload.release ?? null;
  const type = (payload.action ? `${kind}.${payload.action}` : kind).toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  const repo = String(payload.repository?.full_name ?? "");
  const number = object?.number ? `#${object.number}` : "";
  return [
    {
      id: String(headers["x-github-delivery"] ?? ""),
      type,
      subject: `${repo}${number}`.replace(/[^A-Za-z0-9#._:/@-]/g, "-").slice(0, 100),
      summary: String(payload.comment?.body ?? object?.title ?? payload.head_commit?.message ?? "").slice(0, 200),
      detail: detail(kind, payload, object),
      link: encodeURI(
        String(payload.comment?.html_url ?? object?.html_url ?? payload.repository?.html_url ?? ""),
      ).slice(0, 500),
    },
  ];
}

function detail(kind: string, payload: Record<string, unknown>, object: Record<string, unknown> | null) {
  const clue = headClue(kind, payload);
  const text = String(object?.body ?? "");
  if (!clue) return text.slice(0, 4000);
  return [clue, text].filter(Boolean).join("\n").slice(0, 4000);
}

function headClue(kind: string, payload: Record<string, unknown>): string {
  const ci = record(payload[kind]);
  const sha =
    kind === "push"
      ? String(payload.after ?? "")
      : kind === "status"
        ? String(payload.sha ?? "")
        : String(ci.head_sha ?? "");
  if (!sha) return "";
  const parts = [`head=${clean(sha, 40)}`];
  const branch =
    kind === "push"
      ? String(payload.ref ?? "").replace(/^refs\/heads\//, "")
      : kind === "status"
        ? String(Array.isArray(payload.branches) ? (record(payload.branches[0]).name ?? "") : "")
        : String(ci.head_branch ?? "");
  if (branch) parts.push(`branch=${clean(branch, 200)}`);
  const prs = Array.isArray(ci.pull_requests)
    ? ci.pull_requests
        .map((entry) => record(entry).number)
        .filter((value) => Number.isInteger(value) && (value as number) > 0)
    : [];
  if (prs.length) parts.push(`prs=${prs.join(",")}`);
  return parts.join(" ");
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function clean(value: string, max: number) {
  return value
    .replace(/[^A-Za-z0-9._/-]/g, "-")
    .replace(/\s+/g, "")
    .slice(0, max);
}
