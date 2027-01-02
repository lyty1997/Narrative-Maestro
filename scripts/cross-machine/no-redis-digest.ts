/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立批次没有 Redis 条件摘要扩展。意外请求该能力必须失败，禁止在来宾上查找本机模块。
 */

throw new Error("工作台隔离租约不支持 Redis DIGEST");
