/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配受 AuthGate 保护的 Projects Hub，并提供当前会话的退出入口。
 */

import * as React from "react";

import { LogoutButton } from "../../src/features/auth/components.tsx";
import { ConnectedProject } from "../../src/features/projects/connected-project.tsx";
import { ProjectsHub } from "../../src/features/projects/projects-hub.tsx";
import { ComputerGuide } from "../../src/features/cli/computer-guide.tsx";
import { CatalogAssistant } from "../../src/features/cli/catalog-assistant.tsx";
import { showLocalCli, showOrigin } from "../../src/server/local-cli.ts";

export const dynamic = "force-dynamic";

export default function ProjectsPage(): React.ReactElement {
  return (
    <ConnectedProject>
      <ProjectsHub
        accountAction={
          <>
            {showLocalCli() ? <CatalogAssistant /> : null}
            {showLocalCli() || showOrigin() ? <ComputerGuide pairing={showLocalCli()} /> : null}
            <LogoutButton />
          </>
        }
      />
    </ConnectedProject>
  );
}
