#!/usr/bin/env sh
# 密语 CipherTalk · 本地服务启动脚本
set -eu
cd "$(dirname "$0")"
exec node server.mjs
