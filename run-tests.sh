#!/bin/bash
# 一次性跑完所有自检。
#
# 用法：
#   ./run-tests.sh                          # 只跑不需要远端的部分
#   DSP_HOST=172.16.200.10 DSP_PIN=<PIN> ./run-tests.sh   # 连远端一起跑
#
# 需要 ELECTRON_RUN_AS_NODE 的 Electron 可执行文件；脚本会从 DSH 环境读。
set -u
cd "$(dirname "$0")"

NODE="${DSH_NODE_EXECUTABLE:-/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness}"
if [ ! -x "$NODE" ]; then
  echo "找不到 Electron 可执行文件，请设置 DSH_NODE_EXECUTABLE" >&2
  exit 1
fi

run() {
  local label="$1"; shift
  echo
  echo "══════════════════════════════════════════════════════════════"
  echo "  $label"
  echo "══════════════════════════════════════════════════════════════"
  ELECTRON_RUN_AS_NODE=1 "$NODE" "$@"
  return $?
}

fail=0
run "语法检查" --check index.js                      || fail=1
run "语法检查（client）" --check client.js           || fail=1
run "语法检查（remote-client）" --check remote-client.mjs || fail=1
run "语法检查（ws-raw）" --check ws-raw.mjs          || fail=1
run "语法检查（proxy）" --check proxy.mjs             || fail=1
run "语法检查（server）" --check server.mjs           || fail=1

run "P2 · 探活与输入校验" test-p2.mjs                || fail=1
run "P2 · API 全流程" test-p2-api.mjs                || fail=1
run "P1/P4 · Client 组件渲染" test-client.mjs        || fail=1
run "P3 · 远端连接（需 DSP_HOST/DSP_PIN）" test-p3.mjs || fail=1
run "P5 · 内嵌代理（需 DSP_HOST/DSP_PIN）" test-p5.mjs || fail=1
run "被控端 · 鉴权与反代" test-server.mjs            || fail=1

echo
if [ "$fail" -eq 0 ]; then
  echo "✅ 全部通过"
else
  echo "❌ 有失败项"
fi
exit "$fail"
