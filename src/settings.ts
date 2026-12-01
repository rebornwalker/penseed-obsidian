import { App, PluginSettingTab } from "obsidian";
import type { SettingDefinitionItem } from "obsidian";
import type PenseedPlugin from "./main";
import { notify } from "./notify";

export interface PenseedSettings {
  apiUrl: string;
  lastProjectId: number | null;
  folderProjectMap: Record<string, number>;
  chapterRules: Record<number, { excludePaths: string[] }>;
  // Phase 7.0: projectId → ordered volume folder names. Persists the order the
  // user confirmed in the volume-order modal so the board / single-note analysis
  // resolve volumes the same way the backend does (instead of re-deriving
  // first-appearance order every time).
  volumeOrder: Record<number, string[]>;
  changeReminderMinChars: number;
  changeReminderRatioPct: number;
  webUrl: string;
}

export const DEFAULT_SETTINGS: PenseedSettings = {
  apiUrl: "https://api.penseed.app",
  lastProjectId: null,
  folderProjectMap: {},
  chapterRules: {},
  volumeOrder: {},
  changeReminderMinChars: 50,
  changeReminderRatioPct: 1,
  webUrl: "https://penseed.app",
};

export class PenseedSettingTab extends PluginSettingTab {
  plugin: PenseedPlugin;
  private connecting = false;

  constructor(app: App, plugin: PenseedPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // Phase 0.23: bind declarative `control` settings to the plugin's settings
  // object, so the reminder threshold number inputs persist like everything else.
  getControlValue(key: string): unknown {
    return (this.plugin.settings as unknown as Record<string, unknown>)[key];
  }

  setControlValue(key: string, value: unknown): void {
    (this.plugin.settings as unknown as Record<string, unknown>)[key] = value;
    void this.plugin.saveSettings();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const reminderSettings: SettingDefinitionItem[] = [
      {
        name: "Re-analysis reminder — minimum change (chars)",
        desc:
          "When you edit an analyzed note and leave it, Penseed suggests " +
          "re-analysis only if the change exceeds this many characters AND the " +
          "ratio below. Small typo/punctuation edits stay under this bar.",
        control: {
          type: "number",
          key: "changeReminderMinChars",
          defaultValue: 50,
          min: 0,
          max: 10000,
          step: 1,
        },
      },
      {
        name: "Re-analysis reminder — change ratio (%)",
        desc:
          "Also require the change to exceed this percentage of the note's " +
          "length. Combined with the minimum above — both must be met before " +
          "the reminder appears.",
        control: {
          type: "number",
          key: "changeReminderRatioPct",
          defaultValue: 1,
          min: 0,
          max: 100,
          step: 1,
        },
      },
    ];

    // Phase 7.0: folder → volume mapping is a best-effort convenience, not a
    // requirement — volumes can always be created and assigned in the web app.
    const volumeHint: SettingDefinitionItem = {
      name: "Volumes",
      desc:
        "Folders auto-map to volumes as an optional convenience — you can also " +
        "create volumes and assign chapters in the web app.",
    };

    if (this.plugin.auth.isConnected()) {
      const email = this.plugin.auth.getEmail();
      return [
        {
          name: "Disconnect from Penseed",
          desc: email ? `Signed in as ${email}` : "Signed in to Penseed.",
          action: () => {
            void this.disconnect();
          },
        },
        ...reminderSettings,
        volumeHint,
      ];
    }

    return [
      {
        name: this.connecting
          ? "Waiting for authorization..."
          : "Connect to Penseed",
        desc:
          "Sign in to Penseed in your browser to enable note analysis. " +
          "No token copy-paste needed.",
        disabled: () => this.connecting,
        action: () => {
          void this.connect();
        },
      },
      ...reminderSettings,
      volumeHint,
    ];
  }

  private async connect(): Promise<void> {
    this.connecting = true;
    this.update();
    try {
      const email = await this.plugin.auth.connect();
      notify(`Connected to Penseed${email ? ` as ${email}` : ""}.`);
    } catch (e) {
      notify(e instanceof Error ? e.message : "Sign-in failed.");
    } finally {
      this.connecting = false;
      this.update();
    }
  }

  private async disconnect(): Promise<void> {
    await this.plugin.auth.disconnect();
    notify("Disconnected from Penseed.");
    this.update();
  }
}
