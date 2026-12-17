#!/usr/bin/env node
/**
 * connection 鉴权兼容自测：旧版 requestRejection(req) 与新版 admit(request)。
 * 不启动 Harness，用最小的请求/响应假体。
 * 用法：node scripts/selftest-connection.mjs
 */
import { authorize, connectionRejection } from '../host/context.js'

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const req = {
  headers: { host: '127.0.0.1:53306', cookie: 'dsh-session=test' },
  method: 'POST',
  url: '/gufa-code/api/open.watch',
  socket: { remoteAddress: '127.0.0.1' },
}

// 旧版：requestRejection(req) 仍然存在时保持原行为。
let legacyInput
const legacy = {
  requestRejection(input) {
    legacyInput = input
    return undefined
  },
}
check('legacy allow returns undefined', connectionRejection(legacy, req) === undefined)
check('legacy receives the request', legacyInput === req)
check('legacy rejection passes through', connectionRejection({ requestRejection: () => 401 }, req) === 401)

// 新版：requestRejection 已移除，admit(request) 返回 { peer } 或 { rejection }。
let facts
const modern = {
  admit(input) {
    facts = input
    return { peer: { kind: 'browser' } }
  },
}
check('admit allow returns undefined', connectionRejection(modern, req) === undefined)
check(
  'admit receives headers/method/url/socket',
  facts !== undefined
    && facts.headers === req.headers
    && facts.method === req.method
    && facts.url === req.url
    && facts.socket === req.socket,
  JSON.stringify(facts),
)
check('admit rejection passes through', connectionRejection({ admit: () => ({ rejection: 401 }) }, req) === 401)
check('admit 503 passes through', connectionRejection({ admit: () => ({ rejection: 503 }) }, req) === 503)
check('admit missing peer is denied', connectionRejection({ admit: () => undefined }, req) === 403)
check('admit empty answer is denied', connectionRejection({ admit: () => ({}) }, req) === 403)
check('admit throw is denied', connectionRejection({ admit: () => { throw new Error('without inject') } }, req) === 403)
check('missing connection is denied', connectionRejection(null, req) === 403)
check('connection without gate is denied', connectionRejection({}, req) === 403)

// HTTP 入口：放行返回 true，拒绝时写回状态码。
const res = {
  status: 0,
  body: '',
  writeHead(status) { this.status = status },
  end(body) { this.body = body ?? '' },
  headersSent: false,
}
check('authorize allows legacy gate', authorize(req, res, legacy) === true)
check('authorize denies via admit', authorize(req, res, { admit: () => ({ rejection: 401 }) }) === false)
check('authorize sends 401', res.status === 401 && res.body.includes('unauthorized'), `${res.status} ${res.body}`)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
