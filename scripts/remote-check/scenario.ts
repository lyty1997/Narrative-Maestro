/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：来宾与原生客户端共用的虚构样书断言，避免把原件写入日志。
 */

export const writerName = "隔离写作机";
export const deviceName = "临时 助手电脑";
export const question = "请核对窗外的雨声。";
export const suggestion = " 🌧️ 雨声\r\n\n已止。\n  ";
export const unknown = "第二份建议，须回网页核对。  ";
// 固定测试号让两端各自确认失联的是同一笔，不能用服务自己新建的另一笔代替。
export const lostOperation = "00000000-0000-7000-8000-000000000521";
export const retainedOperation = "00000000-0000-7000-8000-000000000532";
export const secondQuestion = "第二本的场景是否清楚？";
export const original = "只在原稿可见";

export function check(ok: unknown, stage: string): asserts ok {
  if (!ok) throw new Error(stage);
}
