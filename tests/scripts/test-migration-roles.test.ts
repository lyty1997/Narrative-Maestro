/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证迁移测试按归属回收全部角色，不吞掉清理循环输入。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("迁移测试角色清理", () => {
  it("数据库客户端读取标准输入时，两个专属角色仍都被回收", () => {
    const result = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
source scripts/lib/test-migration-roles.sh
MIGRATION_CANONICAL=false
TEST_APP_ROLE=nm_test_app_0123456789abcdef01234567
TEST_SYSTEM_ROLE=nm_test_sys_0123456789abcdef01234567
MIGRATION_TEST_MARKER=narrative-maestro-test:0123456789abcdef01234567
POSTGRES_ADMIN=narrative
SHARED_DB=narrative_maestro
test_log="$(mktemp)"
trap 'rm -f "$test_log"' EXIT
compose_exec() {
  case "$*" in
    *"SELECT rolname"*) printf '%s|%s\\n' "$TEST_APP_ROLE" "$MIGRATION_TEST_MARKER" "$TEST_SYSTEM_ROLE" "$MIGRATION_TEST_MARKER" ;;
    *"DROP ROLE"*) cat >/dev/null; printf '%s\\n' "$*" >> "$test_log" ;;
    *"SELECT count"*) if [[ "$(wc -l < "$test_log")" == 2 ]]; then printf '0\\n'; else printf '1\\n'; fi ;;
    *) return 1 ;;
  esac
}
drop_migration_test_roles
`
      ],
      { encoding: "utf8" }
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
