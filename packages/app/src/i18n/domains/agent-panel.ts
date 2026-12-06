const en = {
  archived: {
    switchHint:
      "Unarchive to keep this session ID and use the composer and shared model or CLI controls here.",
    unarchiveAndSwitch: "Unarchive & switch model",
    restoring: "Restoring...",
    missingPermission:
      "Missing workspace.write permission on this host to unarchive this session or switch models.",
    offline: "Reconnect to this host to unarchive this session.",
  },
  sheet: {
    openAsTabToSwitch: "Open as tab",
    switchHint: "Open as a tab to edit or switch model and CLI.",
  },
  providerSubagent: {
    readOnlyBadge: "Read-only CLI subagent",
    readOnlySummary: (providerLabel: string) =>
      `Read-only projection owned by ${providerLabel}. Writes and model switches cannot target this projection ID.`,
    continueAction: "Continue as managed session",
    checkingAction: "Checking...",
    openManagedAction: "Open managed session",
    openParentAction: "Open parent session",
    openImportAction: "Open Import session",
    retryCheckAction: "Check again",
    confirmTitle: "Continue CLI subagent as a managed session",
    confirmDescription: (providerLabel: string) =>
      `Import this verified ${providerLabel} session as a new managed Paseo session so you can reply or switch models and CLIs. The read-only projection and parent session stay unchanged.`,
    confirmProjectionLabel: (projectionId: string) =>
      `Read-only projection ID: ${projectionId} (never written to directly)`,
    confirmHandleLabel: (handleId: string) => `Verified public session handle: ${handleId}`,
    confirmCwdLabel: (cwd: string) => `Working directory: ${cwd}`,
    confirmButton: "Import & open session",
    importingButton: "Importing...",
    cancelButton: "Cancel",
    alreadyManagedTitle: "Already imported in Paseo",
    alreadyManagedDescription: (managedAgentId: string) =>
      `This CLI subagent is already managed as session ${managedAgentId}. Open that managed session to reply or switch models and CLIs.`,
    unavailableTitle: "Cannot continue this CLI subagent directly",
    reasons: {
      offline: "This host is offline. Reconnect to inspect or import native CLI sessions.",
      missingReadPermission:
        "Missing workspace.read permission on this host to check importable CLI sessions.",
      missingWritePermission:
        "Missing workspace.write permission on this host to import a native CLI session.",
      hostUpgradeRequired:
        "Update this host daemon to support importing sessions into this workspace.",
      stillRunning:
        "This native CLI subagent is still running under its parent session. Wait for it to finish or continue from the parent session.",
      missingDescriptor:
        "Subagent metadata has not finished loading yet. Wait a moment or open the parent session.",
      projectionNotImportable: (providerLabel: string, projectionId: string) =>
        `${providerLabel} subagent projection (${projectionId}) does not expose a standalone importable session handle. Open the parent session to continue or switch models, or browse Import session.`,
      lookupFailed: (message: string) => `Unable to verify importable sessions: ${message}`,
      importFailed: (message: string) => `Unable to import this session: ${message}`,
    },
  },
};

export type AgentPanelCopy = typeof en;

const zhCN: AgentPanelCopy = {
  archived: {
    switchHint: "恢复归档会保留原会话 ID，并在当前面板进入输入框与共享模型/CLI 控件。",
    unarchiveAndSwitch: "恢复并切换模型",
    restoring: "正在恢复...",
    missingPermission: "当前主机缺少 workspace.write 权限，无法恢复此归档会话或切换模型。",
    offline: "当前主机未连接，重连后才能恢复此归档会话。",
  },
  sheet: {
    openAsTabToSwitch: "作为标签页打开",
    switchHint: "在标签页中打开后可继续对话或切换模型与 CLI。",
  },
  providerSubagent: {
    readOnlyBadge: "只读 CLI 子会话投影",
    readOnlySummary: (providerLabel: string) =>
      `这是 ${providerLabel} 原生子会话的只读投影，不能以投影 ID 直接写入或切换模型。`,
    continueAction: "导入为托管会话",
    checkingAction: "正在检查...",
    openManagedAction: "打开托管会话",
    openParentAction: "打开父会话",
    openImportAction: "打开导入会话",
    retryCheckAction: "重新检查",
    confirmTitle: "确认导入为托管会话",
    confirmDescription: (providerLabel: string) =>
      `将已核验的 ${providerLabel} 公开会话导入为新的 Paseo 托管会话，导入后可在新会话中继续对话或切换模型与 CLI。当前只读投影和父会话不会被修改。`,
    confirmProjectionLabel: (projectionId: string) =>
      `只读投影 ID：${projectionId}（不会直接写入此投影 ID）`,
    confirmHandleLabel: (handleId: string) => `已核验的公开会话句柄：${handleId}`,
    confirmCwdLabel: (cwd: string) => `工作目录：${cwd}`,
    confirmButton: "同意并导入打开",
    importingButton: "正在导入...",
    cancelButton: "取消",
    alreadyManagedTitle: "已在 Paseo 中托管",
    alreadyManagedDescription: (managedAgentId: string) =>
      `该原生子会话已对应托管会话 ${managedAgentId}，可直接打开该托管会话并切换模型或 CLI。`,
    unavailableTitle: "无法直接接续此 CLI 子会话",
    reasons: {
      offline: "当前主机离线，重连后才能检查或导入原生 CLI 会话。",
      missingReadPermission: "当前主机连接缺少 workspace.read 权限，无法查询可导入的 CLI 会话。",
      missingWritePermission: "当前主机连接缺少 workspace.write 权限，无法导入原生 CLI 会话。",
      hostUpgradeRequired: "请升级主机守护进程，以支持定向导入到当前工作区。",
      stillRunning: "该 CLI 原生子会话仍在父会话下运行。请等待其结束，或前往父会话操作。",
      missingDescriptor: "子会话投影元数据尚未加载完成，请稍候或前往父会话操作。",
      projectionNotImportable: (providerLabel: string, projectionId: string) =>
        `${providerLabel} 子会话投影（${projectionId}）未暴露可独立导入的公开会话句柄，不能以投影 ID 写入。请前往父会话继续操作，或打开「导入会话」选择公开会话。`,
      lookupFailed: (message: string) => `校验可导入会话失败：${message}`,
      importFailed: (message: string) => `导入接续失败：${message}`,
    },
  },
};

export function getAgentPanelCopy(language: string | undefined): AgentPanelCopy {
  return language?.startsWith("zh") ? zhCN : en;
}
