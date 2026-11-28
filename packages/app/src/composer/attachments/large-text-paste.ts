import { create } from "zustand";
import type { SelectedFile } from "@/attachments/selected-file";

const ATTACHMENT_THRESHOLD = 32 * 1024;

export function prepareLargeTextPaste(text: string, inline: boolean): Uint8Array | null {
  if (inline || text.length < Math.ceil(ATTACHMENT_THRESHOLD / 3)) return null;
  const bytes = new TextEncoder().encode(text);
  return bytes.length >= ATTACHMENT_THRESHOLD ? bytes : null;
}

export function pastedTextFile(bytes: Uint8Array, existingNames: readonly string[]): SelectedFile {
  const names = new Set(existingNames.map((name) => name.toLowerCase()));
  let fileName = "pasted-text.txt";
  for (let suffix = 2; names.has(fileName); suffix++) fileName = `pasted-text-${suffix}.txt`;
  return { fileName, mimeType: "text/plain", readBytes: async () => bytes };
}

const pendingPasteNames = new Map<string, Set<string>>();

export function reservePastedTextFile(
  owner: string,
  bytes: Uint8Array,
  existingNames: readonly string[],
): { file: SelectedFile; release: () => void } {
  const names = pendingPasteNames.get(owner) ?? new Set<string>();
  const file = pastedTextFile(bytes, [...existingNames, ...names]);
  names.add(file.fileName);
  pendingPasteNames.set(owner, names);
  return {
    file,
    release: () => {
      names.delete(file.fileName);
      if (!names.size && pendingPasteNames.get(owner) === names) pendingPasteNames.delete(owner);
    },
  };
}

interface RecoveredPaste {
  text: string;
}

const NO_PASTES: readonly RecoveredPaste[] = [];
const useRecoveredPastes = create<ReadonlyMap<string, readonly RecoveredPaste[]>>(() => new Map());

export function useRecoveredTextPaste(owner: string) {
  return useRecoveredPastes((pastes) => (pastes.get(owner) ?? NO_PASTES)[0]);
}

export function retainTextPaste(owner: string, text: string) {
  useRecoveredPastes.setState((pastes) => {
    const next = new Map(pastes);
    next.set(owner, [...(pastes.get(owner) ?? NO_PASTES), { text }]);
    return next;
  }, true);
}

export function consumeTextPaste(owner: string, paste: RecoveredPaste): boolean {
  const pastes = useRecoveredPastes.getState();
  const entries = pastes.get(owner);
  if (!entries || entries[0] !== paste) return false;
  const next = new Map(pastes);
  if (entries.length === 1) next.delete(owner);
  else next.set(owner, entries.slice(1));
  useRecoveredPastes.setState(next, true);
  return true;
}
