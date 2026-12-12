/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供数据库测试使用的原始或本次运行专属角色。
 */
import { mapMigrationRoles, testRoles } from "../../scripts/lib/test-role-map.mjs";

export const roles = testRoles(process.env["NM_TEST_APP_ROLE"], process.env["NM_TEST_SYSTEM_ROLE"]);
export const mapTestMigration = (source: string): string => mapMigrationRoles(source, roles);
