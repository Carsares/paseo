import { useCallback, useMemo, useReducer, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ScheduleCadence } from "@getpaseo/protocol/schedule/types";
import type { ControlSize } from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import {
  CADENCE_PRESET_OPTIONS,
  normalizeScheduleFormCadence,
  resolveCronPresetDisplay,
  resolveCronPresetId,
} from "@/schedules/schedule-cadence-options";
import { getDeviceTimeZone } from "@/utils/device-timezone";
import { describeCron, validateCron } from "@/utils/schedule-format";

type CronCadence = Extract<ScheduleCadence, { type: "cron" }>;

export interface CadenceEditorProps {
  value: ScheduleCadence;
  onChange: (next: ScheduleCadence) => void;
  error?: string;
  size?: ControlSize;
  showTimezone?: boolean;
  timezoneLabel?: string;
  timezonePlaceholder?: string;
}

const PRESET_OPTIONS: SelectFieldOption<string>[] = CADENCE_PRESET_OPTIONS.map((option) => ({
  id: option.id,
  value: option.id,
  label: option.label,
  testID: `schedule-cadence-preset-${option.id}`,
}));

function getCronPreview(
  expression: string,
  timezone: string | undefined,
  error: string | null,
): string | null {
  if (error || !expression) {
    return null;
  }
  return describeCron({ type: "cron", expression, timezone }) ?? expression;
}

function buildCronCadence(expression: string, timezone: string | undefined): CronCadence {
  const trimmedTz = timezone?.trim();
  return {
    type: "cron",
    expression,
    ...(trimmedTz ? { timezone: trimmedTz } : { timezone: undefined }),
  };
}

export function CadenceEditor({
  value,
  onChange,
  error,
  size = "md",
  showTimezone = false,
  timezoneLabel = "Timezone",
  timezonePlaceholder = "IANA timezone (optional, e.g. UTC)",
}: CadenceEditorProps) {
  const deviceTimeZone = useMemo(getDeviceTimeZone, []);
  const normalizedValue = normalizeScheduleFormCadence(value, deviceTimeZone);
  const [cronText, setCronText] = useState(() => normalizedValue.expression);
  const [timezoneText, setTimezoneText] = useState(() =>
    value.type === "cron" ? (value.timezone ?? "") : deviceTimeZone,
  );
  const [fieldResetKey, bumpFieldResetKey] = useReducer((key: number) => key + 1, 0);
  const effectiveTimeZone = showTimezone
    ? timezoneText.trim() || undefined
    : (normalizedValue.timezone ?? deviceTimeZone);
  const trimmedCron = cronText.trim();
  const localCronError = trimmedCron ? validateCron(trimmedCron) : null;
  const effectiveError = error ?? localCronError;
  const preview = getCronPreview(trimmedCron, effectiveTimeZone, effectiveError ?? null);
  const currentCadence = useMemo<CronCadence>(
    () => buildCronCadence(trimmedCron, effectiveTimeZone),
    [effectiveTimeZone, trimmedCron],
  );
  const selectedPresetId = resolveCronPresetId(currentCadence);
  const selectedPresetDisplay = resolveCronPresetDisplay(currentCadence);

  const handlePresetChange = useCallback(
    (presetId: string) => {
      const preset = CADENCE_PRESET_OPTIONS.find((option) => option.id === presetId);
      if (!preset) {
        return;
      }
      setCronText(preset.expression);
      bumpFieldResetKey();
      onChange(buildCronCadence(preset.expression, effectiveTimeZone));
    },
    [effectiveTimeZone, onChange],
  );

  const handleCronChange = useCallback(
    (text: string) => {
      setCronText(text);
      onChange(buildCronCadence(text.trim(), effectiveTimeZone));
    },
    [effectiveTimeZone, onChange],
  );

  const handleTimezoneChange = useCallback(
    (text: string) => {
      setTimezoneText(text);
      onChange(buildCronCadence(trimmedCron, text.trim() || undefined));
    },
    [onChange, trimmedCron],
  );

  let feedback: ReactNode = null;
  if (effectiveError) {
    feedback = <Text style={styles.error}>{effectiveError}</Text>;
  } else if (preview) {
    feedback = <Text style={styles.preview}>{preview}</Text>;
  }

  return (
    <Field label="Cadence">
      <View style={styles.stack}>
        <SelectField
          label="Cadence"
          value={selectedPresetId === "custom" ? null : selectedPresetId}
          selectedDisplay={selectedPresetDisplay}
          options={PRESET_OPTIONS}
          onChange={handlePresetChange}
          placeholder="Select cadence"
          emptyText="No cadences found"
          searchable={false}
          title="Cadence"
          size={size}
          triggerTestID="schedule-cadence-preset-trigger"
          field={false}
        />

        <FormTextInput
          size={size}
          testID="cadence-cron-expression"
          accessibilityLabel="Cron expression"
          initialValue={cronText}
          resetKey={`cadence-cron-${fieldResetKey}`}
          onChangeText={handleCronChange}
          placeholder="0 9 * * *"
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          style={styles.cronInput}
        />
        {showTimezone ? (
          <Field label={timezoneLabel}>
            <FormTextInput
              size={size}
              testID="cadence-timezone-input"
              accessibilityLabel={timezoneLabel}
              initialValue={timezoneText}
              onChangeText={handleTimezoneChange}
              placeholder={timezonePlaceholder}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
            />
          </Field>
        ) : null}
        {feedback}
      </View>
    </Field>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: {
    gap: theme.spacing[3],
  },
  cronInput: {
    fontFamily: theme.fontFamily.mono,
  },
  preview: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  error: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.palette.red[300],
  },
}));
