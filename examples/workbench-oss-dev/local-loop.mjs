import {
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  chmodSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(directory, "../../bin/agent-autoloop.ts");
const environment = process.env;
let generated = false;
let home;
let stopCode;
const children = [];
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const privateJson = (file, value) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
async function command(args) {
  if (stopCode !== undefined) throw new Error("配方初始化已停止。");
  const entry = start(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], undefined, true);
  let output = "";
  entry.child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  try {
    // CLI stdout may contain newly issued credentials.
    if ((await entry.done) !== 0 || stopCode !== undefined)
      throw new Error(`中台命令 ${args[0]} 失败，请检查专用状态目录。`);
    return output.trim();
  } finally {
    children.splice(children.indexOf(entry), 1);
  }
}
function portValue(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new Error("AUTOLOOP_PORT 必须是 1 到 65535 的整数。");
  return Number(value);
}
async function prepare() {
  if (!environment.WORKSPACE_DIR) throw new Error("WORKSPACE_DIR is required.");
  const workspace = realpathSync(environment.WORKSPACE_DIR);
  if (environment.WORKBENCH_DIR) environment.WORKBENCH_DIR = realpathSync(environment.WORKBENCH_DIR);
  const requestedPort = environment.AUTOLOOP_PORT ? portValue(environment.AUTOLOOP_PORT) : undefined;
  if (environment.AGENT_AUTOLOOP_HOME) home = path.resolve(environment.AGENT_AUTOLOOP_HOME);
  else {
    home = mkdtempSync(path.join(tmpdir(), "agent-autoloop-oss-"));
    generated = true;
  }
  const recipe = path.join(home, "workbench-recipe");
  const manifestFile = path.join(recipe, "manifest.json");
  const configFile = path.join(home, "config.json");
  const rulesFile = path.join(home, "rules.json");
  const secretsFile = path.join(home, "secrets.env");
  environment.AGENT_AUTOLOOP_HOME = home;
  environment.AGENT_AUTOLOOP_RULES = rulesFile;
  let port;
  if (existsSync(manifestFile)) {
    const manifest = json(manifestFile);
    if (manifest.workspace !== workspace) throw new Error("该配方目录属于另一个工作区，请使用新的专用目录。");
    const files = ["config.json", "rules.json", "workbench-recipe/connection.json", "workbench-recipe/runtime.json"];
    if (manifest.files["secrets.env"]) files.push("secrets.env");
    else if (existsSync(secretsFile)) throw new Error("secrets.env 是后来添加的，拒绝修改或启动，请使用新的专用目录。");
    for (const file of files) {
      if (
        !manifest.files[file] ||
        !existsSync(path.join(home, file)) ||
        hash(path.join(home, file)) !== manifest.files[file]
      )
        throw new Error(`配方文件已改变，拒绝覆盖：${file}`);
    }
    const config = json(configFile);
    const connection = json(path.join(recipe, "connection.json"));
    port = Number(new URL(config.url).port);
    if (requestedPort !== undefined && requestedPort !== port)
      throw new Error("AUTOLOOP_PORT 与该配方已有端口不同，请使用新的专用目录。");
    if (
      environment.GITHUB_WEBHOOK_SECRET !== undefined &&
      readFileSync(secretsFile, "utf8") !== `AGENT_AUTOLOOP_SECRET_GITHUB=${environment.GITHUB_WEBHOOK_SECRET}\n`
    )
      throw new Error("GitHub 密钥与该配方已有设置不同，拒绝覆盖。");
    if (environment.WORKBENCH_AUTOLOOP_KEY && connection.source.key !== environment.WORKBENCH_AUTOLOOP_KEY)
      throw new Error("来源密钥与该配方已有设置不同，拒绝轮换。");
    // Check the same credential and scope the Hub uses for incoming events, after selecting this recipe's home.
    const { db, whose } = await import("../../host/runtime.ts");
    try {
      if (whose("source", connection.source.key) !== "workbench")
        throw new Error("这个中台不接受已存的 Workbench 来源密钥。请保留旧目录，使用新的专用目录启动配方。");
    } finally {
      db.close();
    }
  } else {
    // Refuse before init, chmod, or credential creation can touch someone else's installation.
    for (const file of [
      rulesFile,
      configFile,
      secretsFile,
      recipe,
      path.join(home, "hub.db"),
      path.join(home, "master.key"),
    ]) {
      if (lstatSync(file, { throwIfNoEntry: false }))
        throw new Error(`refusing to overwrite existing rules/config/secrets: ${file}`);
    }
    if (environment.WORKBENCH_AUTOLOOP_KEY)
      throw new Error("首次启动请取消 WORKBENCH_AUTOLOOP_KEY，由这个中台为 Workbench 签发来源密钥。");
    if (/[\r\n]/.test(environment.GITHUB_WEBHOOK_SECRET ?? "")) throw new Error("GitHub 密钥不能包含换行。");
    const original = environment.PERSONAL_WORKBENCH_CONFIG;
    const raw = original ? json(original) : {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Workbench 配置必须是 JSON 对象。");
    port = requestedPort ?? 3350;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    await command(["init", "--agent", "codex", "--port", String(port), "--no-service"]);
    const config = json(configFile);
    const rules = json(path.join(directory, "rules.json"));
    if (!config.worker?.name) throw new Error("新建配置缺少 worker.name。");
    for (const agent of Object.values(rules.agents)) agent.worker = config.worker.name;
    for (const rule of rules.rules) rule.cwd = workspace;
    // This starter rules file was created by this invocation's init.
    writeFileSync(rulesFile, `${JSON.stringify(rules, null, 2)}\n`);
    chmodSync(rulesFile, 0o600);
    if (environment.GITHUB_WEBHOOK_SECRET !== undefined) {
      writeFileSync(secretsFile, `AGENT_AUTOLOOP_SECRET_GITHUB=${environment.GITHUB_WEBHOOK_SECRET}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    }
    mkdirSync(recipe, { mode: 0o700 });
    const key = await command(["key", "new", "source", "workbench"]);
    const connectionFile = path.join(recipe, "connection.json");
    privateJson(connectionFile, { url: config.url, owner: config.owner, source: { name: "workbench", key } });
    const runtime = {
      ...raw,
      database: raw.database ?? path.join(recipe, "workbench.db"),
      hub: { ...raw.hub, enabled: true, configFile: connectionFile },
      attention: {
        ...raw.attention,
        mode: "active",
        primary: "hub",
        stopFile: raw.attention?.stopFile ?? path.join(recipe, "attention-stop"),
      },
    };
    for (const name of ["gitcode", "github", "sessions", "reports", "notifications"])
      runtime[name] = raw[name] ?? { enabled: false };
    privateJson(path.join(recipe, "runtime.json"), runtime);
    await command(["check"]);
    const files = ["config.json", "rules.json", "workbench-recipe/connection.json", "workbench-recipe/runtime.json"];
    if (existsSync(secretsFile)) files.push("secrets.env");
    privateJson(manifestFile, {
      workspace,
      files: Object.fromEntries(files.map((file) => [file, hash(path.join(home, file))])),
    });
  }
  await command(["check"]);
  environment.PERSONAL_WORKBENCH_CONFIG = path.join(recipe, "runtime.json");
  // Only the explicit private connection is consumed by Workbench.
  for (const name of ["WORKBENCH_AUTOLOOP_KEY", "WORKBENCH_AUTOLOOP_URL", "WORKBENCH_ATTENTION_MODE"])
    delete environment[name];
  return port;
}
function start(program, args, cwd, capture = false) {
  const child = spawn(program, args, {
    cwd,
    env: environment,
    stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit",
    detached: process.platform !== "win32",
  });
  const done = new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
  });
  const entry = { child, done };
  children.push(entry);
  return entry;
}
function signalGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
async function supervise() {
  let requestedStop;
  const interrupted = new Promise((resolve) => {
    requestedStop = resolve;
  });
  let force;
  function stopChildren() {
    if (!children.length || force) return;
    for (const { child } of children) signalGroup(child, "SIGTERM");
    force = setTimeout(() => {
      for (const { child } of children) signalGroup(child, "SIGKILL");
    }, 5000);
    force.unref();
  }
  function stop(code) {
    stopCode = code;
    requestedStop(code);
    stopChildren();
  }
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    const port = await prepare();
    if (stopCode !== undefined) return stopCode;
    console.log(`启动专用中台：http://127.0.0.1:${port}`);
    start(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "up"]);
    if (environment.WORKBENCH_DIR) {
      console.log(`启动 Workbench，私有配置：${environment.PERSONAL_WORKBENCH_CONFIG}`);
      start("bash", ["-c", `exec ${environment.WORKBENCH_CMD || "npm start"}`], environment.WORKBENCH_DIR);
    }
    return await Promise.race([interrupted, ...children.map(({ done }) => done)]);
  } catch (error) {
    if (stopCode !== undefined) return stopCode;
    throw error;
  } finally {
    stopChildren();
    await Promise.all(children.map(({ done }) => done));
    clearTimeout(force);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}
try {
  process.exitCode = await supervise();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (generated && environment.AGENT_AUTOLOOP_KEEP_HOME !== "1") rmSync(home, { recursive: true, force: true });
  else if (generated) console.log(`已保留专用状态目录：${home}`);
}
