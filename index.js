// sola-inbox：外部 HTTP 事件 → 固定 sessionId 的 DSH 会话。
// 两条入口共用同一套鉴权与投递：
//   POST /event   { "text": "..." }                      —— 通用事件
//   POST /alert   Alertmanager webhook JSON              —— 格式化成一条可读的告警
// /alert 对同一告警（alertname + host）一轮 firing 只叫醒一次；收到 resolved 才再放行并清账。
// 只监听 config.bindHost（默认 Tailscale 地址），token 从 config.tokenFile 读。
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const name = '@local/sola-inbox'
export const inject = ['sessionController']

const MAX_BODY = 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Alertmanager webhook → 一条能直接读的中文摘要。 */
function formatAlertmanager(payload) {
  const alerts = Array.isArray(payload?.alerts) ? payload.alerts : []
  const status = payload?.status ?? 'unknown'
  if (alerts.length === 0) return `[Prometheus · ${status}] 收到一条没有 alerts 的 webhook`
  const lines = [`[Prometheus · ${status}] ${alerts.length} 条告警`]
  for (const alert of alerts.slice(0, 20)) {
    const labels = alert?.labels ?? {}
    const annotations = alert?.annotations ?? {}
    const host = labels.host ?? labels.instance ?? 'unknown'
    const severity = labels.severity ? ` [${labels.severity}]` : ''
    lines.push(`- ${alert?.status ?? 'unknown'} ${labels.alertname ?? 'unknown'} · ${host}${severity}`)
    const summary = annotations.summary ?? annotations.description
    if (summary) lines.push(`  ${summary}`)
  }
  if (alerts.length > 20) lines.push(`…还有 ${alerts.length - 20} 条`)
  return lines.join('\n')
}

/** 正在 firing 且已经通知过的告警：alertname|host → true。resolved 到了就删。 */
const openAlerts = new Map()

function alertKey(alert) {
  const labels = alert?.labels ?? {}
  return `${labels.alertname ?? '?'}|${labels.host ?? labels.instance ?? '?'}`
}

function filterFreshAlerts(alerts) {
  const fresh = []
  for (const alert of alerts) {
    const key = alertKey(alert)
    const status = alert?.status ?? 'firing'
    if (status === 'resolved') {
      openAlerts.delete(key)
      fresh.push(alert)
    } else if (status === 'firing') {
      if (openAlerts.has(key)) continue
      openAlerts.set(key, true)
      fresh.push(alert)
    } else {
      fresh.push(alert)
    }
  }
  return fresh
}

export function apply(ctx, rawConfig) {
  const config = {
    bindHost: typeof rawConfig?.bindHost === 'string' ? rawConfig.bindHost : '127.0.0.1',
    port: Number.isInteger(rawConfig?.port) ? rawConfig.port : 18790,
    tokenFile: typeof rawConfig?.tokenFile === 'string' ? rawConfig.tokenFile : '',
    sessionId: typeof rawConfig?.sessionId === 'string' ? rawConfig.sessionId : '',
    mode: rawConfig?.mode === 'queue' ? 'queue' : 'steer',
  }
  const log = (msg) => {
    try { ctx.logger.info(`[sola-inbox] ${msg}`) } catch { /* 日志失败不影响投递 */ }
  }
  const warn = (msg) => {
    try { ctx.logger.warn(`[sola-inbox] ${msg}`) } catch { /* ignore */ }
  }
  if (!config.tokenFile || !config.sessionId) {
    warn('missing tokenFile or sessionId in config; ingress not started')
    return
  }

  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }
      if (req.method !== 'POST') return reply(405, { ok: false, error: 'method not allowed' })

      let expected = ''
      try { expected = readFileSync(config.tokenFile, 'utf8').trim() } catch { expected = '' }
      const auth = String(req.headers.authorization ?? '')
      if (!expected || auth !== `Bearer ${expected}`) return reply(401, { ok: false, error: 'unauthorized' })

      const raw = await readBody(req)
      let payload = {}
      try { payload = JSON.parse(raw || '{}') } catch { return reply(400, { ok: false, error: 'invalid JSON' }) }

      let text = ''
      if (req.url === '/alert') {
        const alerts = Array.isArray(payload?.alerts) ? payload.alerts : []
        const fresh = filterFreshAlerts(alerts)
        if (alerts.length > 0 && fresh.length === 0) {
          log(`suppressed duplicate alert webhook (${alerts.length})`)
          return reply(200, { ok: true, suppressed: alerts.length })
        }
        text = formatAlertmanager({ ...payload, alerts: fresh })
      } else if (req.url === '/event') {
        text = typeof payload.text === 'string' ? payload.text : ''
      } else {
        return reply(404, { ok: false, error: 'not found' })
      }

      if (!text.trim()) return reply(400, { ok: false, error: 'empty message' })

      // 和 Web 界面发消息同一条路：按 sessionId 找会话，空闲会开一轮、冷会话先恢复。
      await ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: config.sessionId,
        mode: config.mode,
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(30000))

      log(`delivered ${text.length} chars to ${config.sessionId}`)
      reply(200, { ok: true })
    } catch (error) {
      warn(`event failed: ${error?.message ?? error}`)
      try {
        if (!res.headersSent) reply(500, { ok: false, error: String(error?.message ?? error) })
        else res.end()
      } catch { /* ignore */ }
    }
  })

  ctx.effect(() => {
    server.on('error', (error) => warn(`server error: ${error.message}`))
    server.listen(config.port, config.bindHost, () => log(`listening on ${config.bindHost}:${config.port}`))
    return () => new Promise((resolve) => {
      try { server.close(() => resolve()) } catch { resolve() }
    })
  })
}
