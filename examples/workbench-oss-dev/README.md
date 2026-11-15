# Workbench + agent-autoloop 开源维护联动模板

把 `workbench-v2` 的项目状态事件和 GitHub Webhook 接进 `agent-autoloop`：可自动处理的 PR 维护事项（`ci_failed`、`conflict`、`review_prepare`）按对象串行交给 Codex 修复，需要本人拍板的事项走只读分诊并推卡片确认，不让外部事件正文决定由谁执行、在哪个目录或用什么权限。

## 规则在做什么

`rules.json` 定义了两个来源、两个 Agent 和三条规则：

- `workbench-auto`：接收 `workbench` 来源的 `workbench.auto` / `workbench.auto.*` 事件，交给 `codex`（`access: "edit"`，对应 Codex 的 `workspace-write`），按对象 `parallel: 1` 排队并开启 `resume: true` 延续会话。
- `workbench-ask`：接收 `workbench` 来源的 `workbench.ask` / `workbench.ask.*` 事件，交给 `triage`（`access: "read"` 只读模式）整理背景与选项，通过 `ask` 卡片请本人决定。
- `github-pr-ci`：接收 `github` 来源（`adapter: "github"`）的 `push`、`pull_request.*`、`check_suite.*` Webhook 事件，利用 `detail` 里的 `head=` / `branch=` / `prs=` 线索做只读分诊。

## 怎么接线

1. **准备密钥与状态目录（不写死在仓库里）**

   初始化一套本地中台（或者复用已有的 `~/.agent-autoloop`）：

   ```bash
   export AGENT_AUTOLOOP_HOME="$HOME/.agent-autoloop-oss"
   agent-autoloop init --agent codex --port 3350 --no-service
   ```

   为 `workbench` 来源签发独立密钥（只把返回值放进环境变量，不要写进 Git）：

   ```bash
   export WORKBENCH_AUTOLOOP_KEY="$(agent-autoloop key new source workbench)"
   ```

   如果还要接 GitHub Webhook，把签名密钥放进 `$AGENT_AUTOLOOP_HOME/secrets.env`（权限 `600`）：

   ```bash
   AGENT_AUTOLOOP_SECRET_GITHUB=你的GitHubWebhook密钥
   ```

2. **合并并检查 `rules.json`**

   把本目录的 `rules.json` 复制到 `$AGENT_AUTOLOOP_HOME/rules.json`，按实际环境修改：
   - 把两处 `worker`（模板里是 `local`）改成 `$AGENT_AUTOLOOP_HOME/config.json` 里的 `worker.name`。
   - 把三条规则里的 `cwd`（模板里是 `~/code/oss-repo`）改成你要维护的开源仓库绝对路径。

   改完校验规则：

   ```bash
   agent-autoloop check
   ```

3. **打开 `workbench-v2` 的主动模式**

   在 `workbench-v2` 配置里把 `attention.mode` 设为 `"active"`（不要用 `"shadow"`，否则只记录、不向中台派发可执行事件），并把中台地址和来源密钥通过环境变量传给 `workbench-v2`：

   ```bash
   export WORKBENCH_ATTENTION_MODE=active
   export WORKBENCH_AUTOLOOP_URL=http://127.0.0.1:3350
   export WORKBENCH_AUTOLOOP_KEY
   ```

4. **启动中台、接单程序与 Workbench**

   `agent-autoloop up` 会在同一进程里同时拉起中台（hub）、接单程序（worker）和已配置的通道；也可以在另一个终端启动 `workbench-v2`：

   ```bash
   # 终端 1：启动中台 + worker
   agent-autoloop up

   # 终端 2：启动 workbench-v2（按你本地的启动命令）
   npm start
   ```

## 一键本地启动脚本

本目录提供了 `start-local-loop.sh`，可以用临时或指定的状态目录把 `agent-autoloop up` 和 `workbench-v2` 一起拉起来，退出时自动清理子进程，且不会打印任何密钥：

```bash
WORKSPACE_DIR=~/code/oss-repo \
WORKBENCH_DIR=~/code/workbench-v2 \
./examples/workbench-oss-dev/start-local-loop.sh
```

常用环境变量：

- `WORKSPACE_DIR`（必填）：要维护的目标开源仓库路径。
- `WORKBENCH_DIR`（可选）：本地 `workbench-v2` 仓库路径；设置了就会一起启动 `workbench-v2`。
- `WORKBENCH_CMD`（可选）：启动 `workbench-v2` 的命令，默认 `npm start`。
- `AGENT_AUTOLOOP_HOME`（可选）：状态目录，默认在临时目录下创建并在退出时提示路径。
- `AGENT_AUTOLOOP_FORCE_RULES=1`（显式启用）：替换已有的 `rules.json`；默认不会覆盖，先备份再启用。
- `AUTOLOOP_PORT`（可选）：中台监听端口，默认 `3350`。
