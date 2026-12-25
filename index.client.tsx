import React from "react";
import { useSettings, type PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { acpSettings } from "./settings.js";

function AcpSettings() {
  const state = useSettings(acpSettings);
  if (state.status === "loading") return <SettingsRow label="Loading ACP settings…" />;
  if (state.status !== "ready") {
    return <SettingsAction label="ACP settings unavailable" error={state.error}
      actionLabel={state.status === "invalid" ? "Reset" : "Retry"}
      onPress={() => void (state.status === "invalid" ? state.reset() : state.reload())} />;
  }
  const toggle = (key: keyof typeof state.values, label: string, hint: string) => (
    <SettingsSwitch label={label} hint={hint} disabled={state.saving} value={state.values[key]}
      onValueChange={(value) => void state.save({ ...state.values, [key]: value }, state.revision)} />
  );
  return (
    <SettingsSection title="New ACP connections on this host">
      <SettingsCard>
        {toggle("processPerSession", "Process per session", "Run each session in its own worker (agy 1.6.4+).")}
        {toggle("sandbox", "Terminal sandbox", "Restrict terminal commands for all Antigravity accounts.")}
        {state.saveError && <SettingsAction label="Could not save" error={state.saveError}
          actionLabel="Reload" onPress={() => void state.reload()} />}
      </SettingsCard>
    </SettingsSection>
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({ id: "acp", title: "ACP", icon: "Settings", Component: AcpSettings });
}
