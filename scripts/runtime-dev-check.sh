#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在本机共享服务的专属测试数据上运行 API/Web 检查。

set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$#" -eq 0 ]]; then
  set -- smoke
fi
exec bash "$ROOT_DIR/scripts/test-db.sh" --runtime "$@"
