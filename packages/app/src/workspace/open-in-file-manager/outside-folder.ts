import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { UnsupportedFileReveal } from "@/assistant-file-links/path-open";
import { useToast } from "@/contexts/toast-context";
import { useFilePanels } from "@/file-panels/panels";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { openDesktopTarget, useDesktopOpenTargets } from "@/workspace/desktop-open-targets";

/**
 * System file manager actions for Markdown links from the desktop's own daemon.
 */
export function useInlinePathFileManager(
  serverId: string,
  client: UnsupportedFileReveal["client"] | null,
) {
  const { t } = useTranslation();
  const toast = useToast();
  const isLocalExecution = useIsLocalDaemon(serverId);
  const { targets } = useDesktopOpenTargets({ isLocalExecution });
  const targetId = targets.find((target) => target.kind === "file-manager")?.id;
  const panels = useFilePanels(serverId);

  const openOutsideDirectory = useCallback(
    (folderPath: string, allowLocalFileManager: boolean) => {
      const showOutsideWorkspace = () =>
        toast.show(t("common.errors.folderOutsideWorkspace", { path: folderPath }));
      if (!targetId || !allowLocalFileManager) {
        showOutsideWorkspace();
        return;
      }
      void openDesktopTarget({ editorId: targetId, workspacePath: folderPath }).catch(
        (error: unknown) => {
          console.warn("[open-outside-workspace-folder] open failed", error);
          showOutsideWorkspace();
        },
      );
    },
    [targetId, t, toast],
  );
  const unsupportedFileReveal = useMemo<UnsupportedFileReveal | null>(
    () =>
      targetId && client
        ? {
            client,
            panels,
            open: (input) => openDesktopTarget({ ...input, editorId: targetId }),
            onError: (error) =>
              toast.error(
                error instanceof Error
                  ? error.message
                  : t("workspace.fileExplorer.errors.revealFailed"),
              ),
          }
        : null,
    [targetId, client, panels, toast, t],
  );
  return { openOutsideDirectory, unsupportedFileReveal };
}
