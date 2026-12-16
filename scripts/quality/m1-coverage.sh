#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：分开采集核心单测、默认测试和独立 PostgreSQL 测试的 V8 覆盖率。

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

case "${1:-unit}" in
  unit) suite=(exec vitest run --maxWorkers=6 tests/core/ tests/llm/ tests/shared/ --exclude '**/*integration.test.ts') ;;
  default) suite=(exec vitest run --maxWorkers=6) ;;
  db) suite=(test:db --) ;;
  *) echo "用法：pnpm coverage:m1 [unit|default|db]" >&2; exit 2 ;;
esac

# Vitest 会清空自己的输出目录。每轮用新目录，便于同时保留各组数据。
report="$(mktemp -d "${TMPDIR:-/tmp}/nm-m1-${1:-unit}.XXXXXXXX")"
echo "本次覆盖率目录 $report"
export LLM_DEEPSEEK_SMOKE=0
pnpm "${suite[@]}" --coverage.enabled --coverage.provider=v8 --coverage.reporter=json-summary \
  --coverage.include='packages/core/src/**/*.ts' --coverage.include='packages/llm/src/**/*.ts' \
  --coverage.include='packages/shared/src/**/*.ts' --coverage.include='apps/api/src/**/*.ts' \
  --coverage.reportsDirectory="$report"
node --experimental-transform-types scripts/quality/m1-coverage.ts "$report/coverage-summary.json"
