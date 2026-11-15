# Workbench + agent-autoloop 开源维护联动模板

这份配方把 Workbench 的维护事项交给中台，自动处理类交给可编辑的 Codex，需要本人决定的事项交给只读分诊。事件正文只是资料；Agent、工作目录和权限来自规则。

## 规则

- `workbench-auto`：`workbench.auto` / `workbench.auto.*`，Codex 可编辑，`parallel: 1`，同对象续接会话。
- `workbench-ask`：`workbench.ask` / `workbench.ask.*`，只读分诊，生成本人确认卡片。
- `github-pr-ci`：GitHub `push`、`pull_request.*`、`check_suite.*`，只读跟进。

模板有两个来源、两个 Agent、三条规则。`askFirst` 包括强推、合并 PR、对外发消息、修改权限、密钥变更等操作。规则不是安全隔离的替代品；执行权限仍由已安装 Codex 的运行环境约束。

## 本地启动

需要 Node 24+、已安装并登录的 Codex，以及支持 `hub.configFile` 的 Workbench。脚本固定运行本仓库的中台 CLI，避免 PATH 里的其他版本。

```bash
WORKSPACE_DIR=~/code/oss-repo \
WORKBENCH_DIR=~/code/workbench-v2 \
AGENT_AUTOLOOP_HOME=~/.agent-autoloop-oss \
AUTOLOOP_PORT=3351 \
./examples/workbench-oss-dev/start-local-loop.sh
```

使用新的专用状态目录。已有 `rules.json`、`config.json`、`secrets.env` 或中台数据的目录会在初始化前拒绝，不修改、不覆盖。`AGENT_AUTOLOOP_FORCE_RULES` 不再是覆盖入口；已有安装需要手工合并规则，不能让这个启动器接管。

第一次启动会走真实 `init --no-service`，把本次创建的 starter rules 换成配方规则，并绑定目标目录和本机 worker。来源密钥只签发一次，保存在私有连接文件中，不打印。正常退出后保留自选状态目录；再次运行同一命令会核对配方记录的文件摘要并复用配置和密钥。文件被改过、工作区改变或显式端口冲突时拒绝启动，需使用新的专用目录。

任一子进程退出就停止另一个，保留先退出进程的退出码；Ctrl+C / TERM 同样清理本次启动的进程组。中台已经派出的、由其接单程序单独管理的 Agent 轮次仍遵循中台本身的停止与恢复约定。

## Workbench 私有配置

状态目录中的 `workbench-recipe/` 包含权限为 600 的文件：

- `connection.json`：中台地址、本人密钥、独立的 `workbench` 来源密钥。
- `runtime.json`：`attention.mode=active`、`primary=hub`，`hub.configFile` 指向该连接文件。
- `manifest.json`：配方文件摘要及目标工作区，用于安全复用。

只给本次 Workbench 子进程设置 `PERSONAL_WORKBENCH_CONFIG=.../runtime.json`。原先的三个 `WORKBENCH_*` 环境变量不能配置当前 Workbench；脚本不会依靠它们。

默认数据库和主动通知停止文件都在这个私有目录内；GitCode、GitHub、本机会话、日报、本地通知采集默认关闭，避免直接读取个人环境。需要保留自己的显式设置时可传 `PERSONAL_WORKBENCH_CONFIG=/path/to/original.json`：启动器只在首次创建时读取原文件，生成副本并设置中台接线，不改原文件。原配置显式指定的数据库、停止文件和采集设置会保留，请自行确认其目标；修改原配置后应使用新专用目录生成副本。

## 常用参数

| 环境变量                     | 用途                                                    |
| ---------------------------- | ------------------------------------------------------- |
| `WORKSPACE_DIR`              | 必填，目标仓库目录                                      |
| `WORKBENCH_DIR`              | 可选；设置后同时启动 Workbench                          |
| `WORKBENCH_CMD`              | 默认 `npm start`，在 Workbench 目录运行                 |
| `AGENT_AUTOLOOP_HOME`        | 自选专用状态目录；省略则生成私有临时目录，退出时删除    |
| `AGENT_AUTOLOOP_KEEP_HOME=1` | 保留脚本生成的临时目录，退出时显示路径                  |
| `AUTOLOOP_PORT`              | 首次默认 3350；重启默认复用已存端口，显式冲突会拒绝     |
| `PERSONAL_WORKBENCH_CONFIG`  | 首次只读复制的显式 Workbench 原始配置                   |
| `WORKBENCH_AUTOLOOP_KEY`     | 可选，已有的 workbench 来源密钥；重启不得与已存密钥不同 |
| `GITHUB_WEBHOOK_SECRET`      | 可选，首次写入私有 secrets.env；重启不得改变已有值      |

没有 `WORKBENCH_DIR` 时只启动中台和接单程序。GitHub Webhook 入口为中台 `/v1/in/github`；是否暴露外网由你自己的反向代理和验签配置决定。
