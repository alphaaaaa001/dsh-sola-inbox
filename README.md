# dsh-sola-inbox

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的小插件：在本机开一个 HTTP 入口，把**外部事件**（比如 Prometheus Alertmanager 的 webhook）投给**指定的那个会话**。

绑的是 **sessionId**，不是「目录里最新的会话」；触发来自外部 HTTP 请求，不是时间也不是 cron。

## 它做什么

- 插件跟 DSH 进程一起启动，在 `bindHost:port` 上监听（建议只绑本机或内网/Tailscale 地址，不要暴露公网）。
- 收到 POST（校验 Bearer token）后，调 DSH 自己的 `ctx.sessionController.prompt(...)` 把消息送进配置里写死的 `sessionId`：
  - 目标会话空闲 → 开一轮；
  - 正在忙 → `mode: steer` 在下一步插入 / `queue` 下一轮；
  - 冷会话 → 先恢复再接收。
- `/alert` 把 Alertmanager 的 webhook JSON 格式化成人能读的中文摘要；同一告警（`alertname + host`）一轮 firing 只叫醒一次，收到 `resolved` 会放行并清账（去重状态在内存里，重启插件后清空）。

## 接口

| 方法 | 路径 | 体 | 说明 |
|---|---|---|---|
| GET | `/health` | — | 返回 `ok` |
| POST | `/event` | `{"text":"..."}` | 通用事件 |
| POST | `/alert` | Alertmanager webhook JSON | 格式化成摘要 |

所有 POST 都要 `Authorization: Bearer <token>`（`tokenFile` 里的内容，每次请求现读）。

## 配置（`cordis.patch.yml` 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `bindHost` | `127.0.0.1` | 监听地址。要跨机接收就填本机内网地址（如 Tailscale 地址），别填 `0.0.0.0` |
| `port` | `18790` | 端口 |
| `tokenFile` | 必填 | 存 token 的文件，权限只给自己；别提交进 git |
| `sessionId` | 必填 | 目标会话 id。在目标会话的终端里读 `$env:DSH_SESSION_ID` |
| `mode` | `steer` | 目标会话忙时的投递方式 |

## 安装

1. clone 本仓库到任意目录，把 `cordis.patch.yml` 里的 `tokenFile`、`sessionId`（需要时还有 `bindHost`）改成自己的值。
   - 生成 token（写到 `tokenFile` 指向的文件，别提交）：`-join ((1..32) | % { '{0:x2}' -f (Get-Random -Min 0 -Max 256) })`，或 `openssl rand -hex 32`。
2. DSH → Plugins → Add plugin → 选这个本地目录（或用 `plugin_manager` 的 `install_bundle`，target 给目录绝对路径）。
3. 让插件加载/重启 DSH 后，`curl http://<bindHost>:<port>/health` 应返回 `ok`。

> 包名 `@local/sola-inbox` 是为了本地 link 安装；不发布到 npm。

## 接 Alertmanager

在 Alertmanager 的 receiver 下加一个 webhook（`send_resolved: true` 才能收到恢复通知）；token 用 `credentials_file` 引用容器里能读到的文件，例如：

```yaml
    webhook_configs:
      - url: "http://<本机内网地址>:18790/alert"
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials_file: /etc/alertmanager/sola-inbox.token
```

## 已验证与注意

- DSH Desktop 0.3.0-rc.2 / desktop profile：作为 local link bundle 安装后，Alertmanager 的 firing / resolved 都能走到目标会话。
- 改完已激活的本地 link 插件文件后，`plugin_manager set_plugin` 重载可能报 `HMR transactions cannot be nested`；此时重启 DSH 即可生效。
- 插件不内置 Config schema（本地 link 插件 import 随附包会失败），配置在 `apply` 里读原始值并填默认值。
- 限制：只投一个 sessionId；去重状态在内存，DSH 重启后清空；DSH 不在运行时没人监听，那段时间的 webhook 会失败（外部应有日志/重试兜底）。

## 安全

- token 只在本地文件里，不进 git、不进记忆。
- 只监听指定地址；跨机用就走内网（如 Tailscale），不要把端口暴露到公网。
- 收到的事件会以普通用户消息的形式进入目标会话——等同于有人在该会话里打字，请控制好谁能访问这个入口。

## License

MIT
