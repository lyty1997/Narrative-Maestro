/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 Web 应用首页的基础界面与产品入口。
 */

export default function HomePage(): React.ReactElement {
  return (
    <main className="workspace-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Narrative Maestro</p>
          <h1>创作工作台</h1>
        </div>
        <span className="status">Dev Ready</span>
      </header>
      <section className="dashboard-grid" aria-label="开发环境状态">
        <article>
          <h2>API</h2>
          <p>Hono 服务监听 3002，健康检查路径为 /healthz。</p>
        </article>
        <article>
          <h2>数据层</h2>
          <p>PostgreSQL + AGE、Valkey、Gitea、Maildev 由 compose 管理。</p>
        </article>
        <article>
          <h2>下一步</h2>
          <p>继续把已确认的 M1 API 契约接到业务内核。</p>
        </article>
      </section>
    </main>
  );
}
