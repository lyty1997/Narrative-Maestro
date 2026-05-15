import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "Narrative Maestro",
  description: "AI-assisted long-form fiction workspace"
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>): React.ReactElement {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
