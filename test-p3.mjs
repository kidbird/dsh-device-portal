// P3 自检：用生产模块拉远端工作区与会话。
import { fetchRemoteCookie, fetchRemoteWorkspaces, fetchRemoteSessions } from './remote-client.mjs'

// 目标与 PIN 从环境变量读，避免把凭据写进仓库。
// 例：DSP_HOST=172.16.200.10 DSP_PIN=<对方 pocket PIN> ./run-tests.sh
const HOST = process.env.DSP_HOST ?? ''
const PORT = Number(process.env.DSP_PORT ?? 3081)
const PIN = process.env.DSP_PIN ?? ''
const ctx = { host: HOST, port: PORT }

if (HOST === '' || PIN === '') {
  console.log('SKIP  test-p3 需要 DSP_HOST 与 DSP_PIN 环境变量')
  process.exit(0)
}

let pass = 0, fail = 0
const check = (l, c, d = '') => { c ? (pass++, console.log(`PASS  ${l}`)) : (fail++, console.log(`FAIL  ${l}${d ? ` — ${d}` : ''}`)) }

console.log('=== 换 cookie ===')
const { cookie, cookies } = await fetchRemoteCookie({ ...ctx, pin: PIN })
check('拿到 cookie', cookies.length >= 1, `${cookies.length} 条`)
check('含 DSH 会话 cookie', cookies.some(c => c.startsWith('dsh-auth-')), cookies.map(c => c.split('=')[0]).join(','))
const auth = { ...ctx, cookie }

console.log('\n=== 错误 PIN ===')
try {
  await fetchRemoteCookie({ ...ctx, pin: '00000000' })
  check('错误 PIN 应被拒', false, '居然成功了')
} catch (e) {
  check('错误 PIN 被拒', /token-rejected|no-cookie/.test(e.message), e.message)
}

console.log('\n=== 工作区 ===')
const ws = await fetchRemoteWorkspaces(auth)
check('拿到工作区', ws.items.length > 0, `${ws.items.length} 个`)
for (const w of ws.items.slice(0, 6)) {
  console.log(`   ${(w.title ?? '?').padEnd(20)} ${String(w.sessionIds?.length ?? 0).padStart(2)} sessions  ${w.path}`)
}
check('工作区含 sessionIds', ws.items.every(w => Array.isArray(w.sessionIds)))

console.log('\n=== 会话 ===')
const sessions = await fetchRemoteSessions(auth)
check('拿到会话', sessions.length > 0, `${sessions.length} 条`)
check('标题已正确解码', sessions.some(s => s.title && /[\u4e00-\u9fa5]/.test(s.title)), '需要中文标题验证 UTF-8')
for (const s of sessions.slice(0, 5)) {
  console.log(`   ${(s.title ?? '(无标题)').slice(0, 34).padEnd(36)} ${s.running ? 'RUN ' : '    '} ${s.cwd}`)
}
check('会话含 cwd', sessions.every(s => typeof s.cwd === 'string'))
check('会话含 updatedAt', sessions.every(s => typeof s.updatedAt === 'number'))

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
