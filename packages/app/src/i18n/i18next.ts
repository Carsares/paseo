import { createInstance, type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import { providerFailover } from "./domains/provider-failover";
import { scheduleWorkbench } from "./domains/schedule-workbench";
import { workspaceBlockers } from "./domains/workspace-blockers";
import { observeI18nInit } from "./init";
import { en } from "./resources/en";

const englishTranslation = {
  ...en,
  providerFailover: providerFailover.en,
  workspaceBlockers: workspaceBlockers.en,
  scheduleWorkbench: scheduleWorkbench.en,
};

// Literal requires keep every locale bundled for offline use, while evaluating
// its resource module only when selected. Synchronous reads preserve the language
// provider's contract: translations are ready before it renders children.
const bundledTranslations: BackendModule = {
  type: "backend",
  init() {},
  read(language, _namespace, callback) {
    switch (language) {
      case "en":
        callback(null, englishTranslation);
        return;
      case "ar":
        callback(null, require("./resources/ar").ar);
        return;
      case "es":
        callback(null, require("./resources/es").es);
        return;
      case "fr":
        callback(null, require("./resources/fr").fr);
        return;
      case "ja":
        callback(null, require("./resources/ja").ja);
        return;
      case "ko":
        callback(null, require("./resources/ko").ko);
        return;
      case "pt-BR":
        callback(null, require("./resources/pt-BR").ptBR);
        return;
      case "ru":
        callback(null, require("./resources/ru").ru);
        return;
      case "zh-CN":
        callback(null, {
          ...require("./resources/zh-CN").zhCN,
          providerFailover: providerFailover["zh-CN"],
          workspaceBlockers: workspaceBlockers["zh-CN"],
          scheduleWorkbench: scheduleWorkbench["zh-CN"],
        });
        return;
      default:
        callback(null, undefined);
    }
  },
};

const i18n = createInstance();

observeI18nInit(
  i18n
    .use(bundledTranslations)
    .use(initReactI18next)
    .init({
      compatibilityJSON: "v4",
      fallbackLng: "en",
      lng: "en",
      partialBundledLanguages: true,
      resources: {
        en: { translation: englishTranslation },
      },
      interpolation: {
        escapeValue: false,
      },
      react: {
        useSuspense: false,
      },
    }),
);

export { i18n };
