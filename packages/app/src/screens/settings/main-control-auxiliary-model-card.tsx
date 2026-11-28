import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { settingsStyles } from "@/styles/settings";

type Patch = NonNullable<MutableDaemonConfigPatch["mainControlAuxiliaryModel"]>;

export function MainControlAuxiliaryModelCard({ serverId }: { serverId: string }) {
  const supported = useHostFeature(serverId, "mainControlAuxiliaryModel");
  return supported ? <AuxiliaryModelSettings key={serverId} serverId={serverId} /> : null;
}

function AuxiliaryModelSettings({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const current = config?.mainControlAuxiliaryModel;
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const saving = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const save = useCallback(
    async (patch: Patch) => {
      if (saving.current || !config) return;
      saving.current = true;
      setIsSaving(true);
      setFailed(false);
      try {
        const saved = await patchConfig({ mainControlAuxiliaryModel: patch });
        if (!saved) setFailed(true);
        else if (patch.model !== undefined) setDraftModel(null);
      } catch {
        setFailed(true);
      } finally {
        saving.current = false;
        setIsSaving(false);
      }
    },
    [config, patchConfig],
  );
  const clear = useCallback(() => void save({ provider: "", model: "" }), [save]);
  const model = draftModel ?? current?.model ?? "";
  const saveModel = useCallback(() => {
    if (model.trim()) void save({ provider: "openai", model: model.trim() });
  }, [model, save]);
  const toggleRoute = useCallback(
    (value: boolean) => void save({ fastRouteEnabled: value }),
    [save],
  );
  const toggleReports = useCallback(
    (value: boolean) => void save({ reportSummaryEnabled: value }),
    [save],
  );
  const disabled = !config || isSaving;
  return (
    <View style={settingsStyles.card} testID="main-control-auxiliary-model-settings">
      <View style={styles.modelRow}>
        <Field label={t("mainControlAuxiliary.model")} hint={t("mainControlAuxiliary.modelHint")}>
          <FormTextInput
            accessibilityLabel={t("mainControlAuxiliary.model")}
            initialValue={model}
            resetKey={current?.model ?? ""}
            onChangeText={setDraftModel}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            maxLength={256}
            testID="main-control-auxiliary-model-id"
          />
        </Field>
        <View style={styles.modelActions}>
          <Button
            variant="outline"
            disabled={
              disabled ||
              !model.trim() ||
              (model.trim() === current?.model && current?.provider === "openai")
            }
            onPress={saveModel}
          >
            {t("common.actions.save")}
          </Button>
          {current?.provider || current?.model ? (
            <Button variant="ghost" disabled={disabled} onPress={clear}>
              {t("mainControlAuxiliary.clearModel")}
            </Button>
          ) : null}
        </View>
      </View>
      <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("mainControlAuxiliary.fastRoute")}</Text>
          <Text style={settingsStyles.rowHint}>{t("mainControlAuxiliary.fastRouteHint")}</Text>
        </View>
        <Switch
          value={current?.fastRouteEnabled === true}
          disabled={disabled}
          accessibilityLabel={t("mainControlAuxiliary.fastRoute")}
          onValueChange={toggleRoute}
          testID="main-control-fast-route-switch"
        />
      </View>
      <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("mainControlAuxiliary.reportSummary")}</Text>
          <Text style={settingsStyles.rowHint}>{t("mainControlAuxiliary.reportSummaryHint")}</Text>
        </View>
        <Switch
          value={current?.reportSummaryEnabled === true}
          disabled={disabled}
          accessibilityLabel={t("mainControlAuxiliary.reportSummary")}
          onValueChange={toggleReports}
          testID="main-control-report-summary-switch"
        />
      </View>
      {failed ? (
        <View style={settingsStyles.row}>
          <Text accessibilityRole="alert" style={settingsStyles.rowHint}>
            {t("mainControlAuxiliary.saveError")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  modelRow: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  modelActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
}));
