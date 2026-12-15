/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：呈现只读的正式正文、文本审核三维与历史依据，明确区分换版与报告缺失。
 */

"use client";
import type {
  TextualReviewDimension,
  WireReviewSeverity,
  WireReviewConclusion
} from "@narrative-maestro/shared";
import * as React from "react";
import { DecisionArea } from "./decision-controls.tsx";
import type { ReviewReading } from "./use-reviewer.ts";
import styles from "./review.module.css";

const dimensions = {
  style: "文风",
  character_behavior: "人物行为",
  consistency_textual: "文本一致性"
} satisfies Record<TextualReviewDimension, string>;
const severity = { blocking: "阻断", major: "主要", minor: "次要" } satisfies Record<
  WireReviewSeverity,
  string
>;
const conclusion = { pass: "建议通过", needs_revision: "建议修改", blocked: "建议阻塞" } satisfies Record<
  WireReviewConclusion,
  string
>;

function Report({ report, gitRef }: Pick<ReviewReading, "report" | "gitRef">): React.ReactElement {
  if (report.kind === "unavailable")
    return report.reason === "version_changed" ? (
      <p className={styles["warning"]} role="status">
        本次审核对应旧版本，请在编辑器中选择保存后重新提交审核
      </p>
    ) : (
      <p className={styles["warning"]} role="alert">
        {report.reason === "missing" ? "尚未取得本章审核报告。" : "无法核实本章审核报告。"}
      </p>
    );
  return (
    <div className={styles["report"]}>
      <header className={styles["heading"]}>
        <h3>文本审核报告</h3>
        <p className={styles["tag"]} data-conclusion={report.conclusion}>
          审核结论 · {conclusion[report.conclusion]}
        </p>
      </header>
      {report.basis.kind === "legacy" ? <p className={styles["warning"]}>{report.basis.message}</p> : null}
      {report.groups.map((group) => (
        <details key={group.dimension} open={group.issues.length > 0}>
          <summary>
            {dimensions[group.dimension]} · {group.issues.length} 项
          </summary>
          {group.issues.length === 0 ? (
            <p>此维度未列出问题。</p>
          ) : (
            <ol>
              {group.issues.map((issue, index) => (
                <li key={index}>
                  <b data-severity={issue.severity}>{severity[issue.severity]}</b> {issue.summary}
                </li>
              ))}
            </ol>
          )}
        </details>
      ))}
      <details className={styles["basis"]}>
        <summary>查看审核依据</summary>
        {gitRef ? (
          <p>
            正式版 A · <code>{gitRef}</code>
          </p>
        ) : null}
        <dl className={styles["facts"]}>
          <dt>报告 ID</dt>
          <dd>{report.reportId}</dd>
          <dt>审核章节版本</dt>
          <dd>{report.reviewedRevision}</dd>
          <dt>审核正文</dt>
          <dd>
            <code>{report.reviewedGitRef}</code>
          </dd>
          {report.basis.kind === "legacy" ? null : (
            <>
              <dt>审核规则 ID</dt>
              <dd>{report.basis.ruleId}</dd>
              <dt>规则版本</dt>
              <dd>{report.basis.revision}</dd>
              <dt>创作意图 ID</dt>
              <dd>
                {report.basis.intentIds.length === 0
                  ? "无"
                  : report.basis.intentIds.map((id) => <div key={id}>{id}</div>)}
              </dd>
            </>
          )}
        </dl>
      </details>
    </div>
  );
}

export function ReviewPanel({
  reading,
  comparison
}: Readonly<{ reading: ReviewReading; comparison: React.ReactNode }>): React.ReactElement {
  const { report, revision, gitRef, markdown, controls, retry } = reading;
  return (
    <div className={styles["panel"]}>
      <header className={styles["heading"]}>
        <h2>作者审核</h2>
        <span className={styles["meta"]}>当前章节版本 {revision}</span>
      </header>
      <div className={styles["manuscript"]}>
        <h3>当前已保存正文</h3>
        {report.kind === "unavailable" && gitRef ? (
          <details className={styles["basis"]}>
            <summary>查看正式版编号</summary>
            <code>{gitRef}</code>
          </details>
        ) : null}
        {markdown !== null ? (
          <div tabIndex={0} role="region" aria-label="当前已保存正文" className={styles["text"]}>
            {markdown === "" ? <i>正式正文为空。</i> : markdown}
          </div>
        ) : null}
        {reading.pending ? (
          <p role="status">{markdown === null ? "正在读取正式正文…" : "正在重新核对，所示正文暂供查看。"}</p>
        ) : null}
        {reading.problem ? (
          <p role="alert" className={styles["warning"]}>
            {reading.problem}
          </p>
        ) : null}
      </div>
      <Report
        report={report}
        gitRef={gitRef}
        key={report.kind === "visible" ? report.reportId : report.reason}
      />
      {retry ? (
        <button type="button" onClick={retry}>
          重新读取正文与报告
        </button>
      ) : null}
      {comparison}
      <DecisionArea controls={controls} />
    </div>
  );
}
