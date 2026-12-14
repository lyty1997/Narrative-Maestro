/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分别约束本地备份的最迟尝试、输入静默和连续编辑的最长同步间隔。
 */

const IDLE = 5_000;
const LIMIT = 60_000;

export class DraftSchedule {
  #local: ReturnType<typeof setTimeout> | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #limit: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly backup: () => void,
    private readonly save: (reason: "idle" | "limit") => void
  ) {}

  changed(): void {
    // 输入只推迟静默保存。第一个未落盘的输入固定本机截止，持续输入不能推迟整批的云端截止。
    // 同时到期时，静默保存会自行先尝试本地备份并清除多余定时器。在途时仍保留本地截止。
    clearTimeout(this.#idle);
    this.#idle = setTimeout(this.save, IDLE, "idle");
    this.#local ??= setTimeout(() => {
      this.#local = undefined;
      this.backup();
    }, IDLE);
    this.#limit ??= setTimeout(this.save, LIMIT, "limit");
  }

  clear(): void {
    clearTimeout(this.#local);
    clearTimeout(this.#idle);
    clearTimeout(this.#limit);
    this.#local = this.#idle = this.#limit = undefined;
  }
}
