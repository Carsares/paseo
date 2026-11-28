import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const rangeSchema = z
  .strictObject({
    epoch: z.string().min(1),
    first: z.number().int().nonnegative(),
    last: z.number().int().nonnegative(),
  })
  .refine(({ first, last }) => first <= last);

export type MainTimelineFoldRange = z.infer<typeof rangeSchema>;

const persistedSchema = z.strictObject({
  bySession: z.record(z.string(), rangeSchema),
});

interface FoldState extends z.infer<typeof persistedSchema> {
  isReady: boolean;
  setRange: (session: string, range: MainTimelineFoldRange | null) => void;
}

export const useMainTimelineFoldStore = create<FoldState>()(
  persist(
    (set) => ({
      bySession: {},
      isReady: false,
      setRange: (session, range) =>
        set((state) => {
          const bySession = { ...state.bySession };
          delete bySession[session];
          if (range) bySession[session] = range;
          // Retain the most recently changed sessions. Only cursor positions are persisted.
          const recent = Object.entries(bySession).slice(-200);
          return { bySession: Object.fromEntries(recent) };
        }),
    }),
    {
      name: "main-timeline-history-fold",
      storage: createValidatedPersistStorage(AsyncStorage, persistedSchema),
      partialize: ({ bySession }) => ({ bySession }),
      skipHydration: true,
      onRehydrateStorage: () => () => {
        useMainTimelineFoldStore.setState({ isReady: true });
      },
    },
  ),
);

let hydrationStarted = false;

export function hydrateMainTimelineFoldStore(): void {
  if (hydrationStarted) return;
  hydrationStarted = true;
  void useMainTimelineFoldStore.persist.rehydrate();
}
