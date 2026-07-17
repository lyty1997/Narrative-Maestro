#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：提供本地环境文件的权限校验与原子更新函数。

# 本地 .env 生命周期安全 helper：创建/修权/原子更新都保持 owner-only，且拒绝 symlink/非普通文件。

ensure_private_env_file() {
  local file="$1"
  local example="$2"

  if [[ -L "$file" ]]; then
    echo "[fatal] 拒绝使用符号链接 .env：$file" >&2
    return 1
  fi
  if [[ ! -e "$file" ]]; then
    if [[ ! -f "$example" || -L "$example" ]]; then
      echo "[fatal] .env 样例不是可信普通文件：$example" >&2
      return 1
    fi
    local old_umask
    old_umask="$(umask)"
    umask 077
    if ! cp -- "$example" "$file"; then
      umask "$old_umask"
      return 1
    fi
    umask "$old_umask"
  fi
  if [[ ! -f "$file" || ! -O "$file" ]]; then
    echo "[fatal] .env 必须是当前用户拥有的普通文件：$file" >&2
    return 1
  fi
  chmod 600 -- "$file"
}

update_env_var_secure() {
  local file="$1"
  local key="$2"
  local value="$3"

  if [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "[fatal] 非法环境变量名" >&2
    return 1
  fi
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
    echo "[fatal] 环境变量值不得包含换行" >&2
    return 1
  fi
  if [[ -L "$file" || ! -f "$file" || ! -O "$file" ]]; then
    echo "[fatal] 拒绝更新非当前用户普通 .env 文件：$file" >&2
    return 1
  fi

  local tmp
  tmp="$(mktemp "${file}.tmp.XXXXXX")"
  chmod 600 -- "$tmp"
  local found=0
  local line
  if ! {
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" == "${key}="* ]]; then
        printf '%s=%s\n' "$key" "$value"
        found=1
      else
        printf '%s\n' "$line"
      fi
    done <"$file"
    if [[ "$found" -eq 0 ]]; then
      printf '%s=%s\n' "$key" "$value"
    fi
  } >"$tmp"; then
    rm -f -- "$tmp"
    return 1
  fi
  if ! mv -f -- "$tmp" "$file"; then
    rm -f -- "$tmp"
    return 1
  fi
  chmod 600 -- "$file"
}
