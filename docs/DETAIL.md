# Sola inbox

一个本机 HTTP 入口：外部事件推进来，变成某个固定 DSH 会话里的一条用户消息。
绑的是 **sessionId**，不是"目录里最新的会话"；触发来自外部 HTTP 请求，不是时间也不是 cron。

## 接口

所有 POST 都要 `Authorization: Bearer <config.tokenFile 里的 token>`。

| 方法 | 路径 | 体 | 作用 |
|---|---|---|---|
| GET | `/health` | — | 存活检查，返回 `ok` |
| POST | `/event` | `{ "text": "..." }` | 把 `text` 投给 `config.sessionId` 指向的会话 |
| POST | `/alert` | Alertmanager webhook JSON | 格式化成一条可读告警后投给同一个会话 |

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `bindHost` | `127.0.0.1` | 监听地址；要从 Tailscale 上的其他机器访问就填本机 Tailscale 地址，别填 `0.0.0.0` |
| `port` | `18790` | 监听端口 |
| `tokenFile` | 必填 | 存着共享 token 的文件（不入库、不进 git） |
| `sessionId` | 必填 | 所有事件都投给这个会话（在目标会话终端里读 `$env:DSH_SESSION_ID`） |
| `mode` | `steer` | 目标会话忙时：`steer` 下一步插入，`queue` 下一轮插入 |

## 行为

- 投递走 `sessionController.prompt`（和 Web 界面发消息同一条路）：目标空闲会开一轮，冷会话会先恢复。
- Alertmanager 的 `status`、每条 alert 的 `labels.alertname` / `labels.host` / `labels.instance` / `labels.severity` / `annotations.summary` 会被拼成中文摘要；超过 20 条只列前 20 条。
- `/alert` 对同一告警（`alertname + host`）一轮 firing 只叫醒一次：已经发过的 firing 再来就只回 `{"ok":true,"suppressed":N}`、不再发消息；收到 `resolved` 会放行、并把它从记录里清掉。记录在内存里，插件重启后清空。
- token 文件每次请求现读，换 token 不用重启。
- 服务关闭（DSH 退出或插件卸载）时监听器一起收掉。

## 安全

- 只监听配置的地址；默认建议只放本机或内网（如 Tailscale），不要占公网。
- 所有 POST 都校验 Bearer token；token 文件放在仓库外或 gitignore 掉的位置。
- 收到的事件会以普通用户消息的形式进入目标会话——等同于有人在该会话里打字，请控制好谁能访问这个入口。
