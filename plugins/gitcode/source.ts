// GitCode webhooks, checked against the repository's secret token or HMAC-SHA256 signature and turned into events:
// `merge_request.open`, `pull_request.opened`, `issue.open`, `push`, `note`, etc.
// In rules.json: "sources": { "gitcode": { "name": "GitCode", "adapter": "gitcode" } }, and AGENT_AUTOLOOP_SECRET_GITCODE in secrets.env.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fit } from "../../worker/contract.ts";
import { decimal, record } from "./input.ts";

type Input = { headers: Record<string, string | string[] | undefined>; body: string; secret: string };
type RecordValue = Record<string, unknown>;

function safeEqual(given: unknown, expected: string) {
  if (typeof given !== "string" || !given || !expected) return false;
  const received = Buffer.from(given);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && timingSafeEqual(received, wanted);
}

function verifySignature(headers: Input["headers"], body: string, secret: string) {
  if (!secret) throw new Error("signature");
  if (safeEqual(headers["x-gitcode-token"], secret)) return;
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  if (!safeEqual(headers["x-gitcode-signature-256"], expected)) throw new Error("signature");
}

const hookKinds: Record<string, string> = {
  "merge request hook": "merge_request",
  "push hook": "push",
  "tag push hook": "tag_push",
  "issue hook": "issue",
  "note hook": "note",
};
const supportedKinds = new Set(["merge_request", "pull_request", "push", "tag_push", "issue", "note"]);

function webLink(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed()) return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    const link = url.toString();
    return link.length <= 500 ? link : "";
  } catch {
    return "";
  }
}

function headClue(kind: string, payload: RecordValue) {
  if (kind !== "push" && kind !== "tag_push") return "";
  const sha = payload.after ?? payload.checkout_sha;
  if (typeof sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) || /^0+$/.test(sha)) return "";
  const branch = String(payload.ref ?? "").replace(/^refs\/(?:heads|tags)\//, "");
  const branchClue = branch ? `branch=${branch.replace(/[^A-Za-z0-9._/-]/g, "-").slice(0, 200)}` : "";
  return [`head=${sha}`, branchClue].filter(Boolean).join(" ");
}

export default function gitcode({ headers, body, secret }: Input) {
  verifySignature(headers, body, secret);
  const rawEvent = typeof headers["x-gitcode-event"] === "string" ? headers["x-gitcode-event"].toLowerCase() : "";
  if (rawEvent === "ping") return [];
  const payload = record(JSON.parse(body));
  const kind = String(payload.object_kind ?? payload.event_type ?? hookKinds[rawEvent] ?? rawEvent).toLowerCase();
  if (!supportedKinds.has(kind)) return [];
  const attributes = record(payload.object_attributes);
  const action = payload.action ?? attributes.action;
  const type =
    typeof action === "string" && /^[a-z][a-z0-9_-]{0,40}$/i.test(action) ? `${kind}.${action.toLowerCase()}` : kind;
  const repository = record(payload.repository);
  const project = record(payload.project);
  const target =
    kind === "note"
      ? record(payload.merge_request ?? payload.pull_request ?? payload.issue)
      : record(payload.pull_request ?? payload.merge_request ?? payload.issue ?? payload.object_attributes);
  const targetProject = kind === "merge_request" || kind === "pull_request" ? record(target.target) : {};
  const repo = targetProject.path_with_namespace ?? project.path_with_namespace ?? repository.full_name;
  if (typeof repo !== "string" || !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) return [];
  const number = decimal(target.iid ?? target.number);
  if (["merge_request", "pull_request", "issue"].includes(kind) && !number) return [];
  const subject = number ? `${repo}#${number}` : repo;
  if (subject.length > 100) return [];
  const comment = record(payload.comment);
  const commit = record(Array.isArray(payload.commits) ? payload.commits[0] : null);
  const summary = String(comment.body ?? attributes.note ?? target.title ?? commit.message ?? payload.message ?? "");
  const detail = String(comment.body ?? attributes.note ?? target.body ?? target.description ?? "");
  const link =
    [
      comment.html_url,
      attributes.url,
      target.html_url,
      target.url,
      targetProject.web_url,
      project.web_url,
      repository.html_url,
    ]
      .map(webLink)
      .find(Boolean) ?? "";
  const delivery = headers["x-gitcode-delivery"];
  return [
    {
      id:
        typeof delivery === "string" && delivery && delivery.length <= 200 && delivery.isWellFormed()
          ? delivery
          : createHash("sha256").update(body).digest("hex"),
      type,
      subject,
      summary: fit(summary.toWellFormed(), 200),
      detail: fit([headClue(kind, payload), detail.toWellFormed()].filter(Boolean).join("\n"), 4000),
      link,
    },
  ];
}
