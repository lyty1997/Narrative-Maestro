/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证迁移测试按归属回收全部角色，不吞掉清理循环输入。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("迁移测试角色清理", () => {
  it("核对集群与两个角色归属后在同一维护会话内回收", () => {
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
NM_TEST_CLUSTER_ID=123
compose_exec() {
  printf 'maintenance session: %s\\n' "$*"
  cat
}
drop_migration_test_roles
`
      ],
      { encoding: "utf8" }
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.match(/maintenance session:/gu)).toHaveLength(1);
    expect(result.stdout).toContain("cluster=123");
    expect(result.stdout).toMatch(
      /current_database\(\)[\s\S]+IS DISTINCT FROM :'marker'[\s\S]+DROP ROLE %I[\s\S]+AS removed/u
    );
  });
});
