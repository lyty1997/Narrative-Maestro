/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验隔离测试角色并为测试副本映射迁移中的角色名。
 */

/** @typedef {{app: string, system: string}} TestRoles */

/** @param {string | undefined} app @param {string | undefined} system @returns {TestRoles} */
export function testRoles(app, system) {
  if (app === undefined && system === undefined) return { app: "app_user", system: "system_role" };
  if (
    !app ||
    !system ||
    !/^nm_test_app_[a-f0-9]{24}$/u.test(app) ||
    !/^nm_test_sys_[a-f0-9]{24}$/u.test(system)
  ) {
    throw new Error("隔离测试角色名无效或不完整");
  }
  if (app.slice(-24) !== system.slice(-24)) throw new Error("隔离测试角色不属于同一次运行");
  return { app, system };
}

/** @param {string} source @param {TestRoles} roles */
export function mapMigrationRoles(source, roles) {
  return source.replace(/\bapp_user\b/gu, roles.app).replace(/\bsystem_role\b/gu, roles.system);
}
