import { App, Plugin, PluginSettingTab, Setting } from 'obsidian';

import type { MeetSinkClient } from './api-core';
import { DEFAULT_SINK_URL, normalizeSinkUrl, parseLoopbackSinkUrl } from './api-core';
import { showNotice } from './notice';
import { DEFAULT_PRESETS } from './state';
import type { MeetingEnrichSettings } from './types';

export const DEFAULT_SETTINGS: MeetingEnrichSettings = {
  sinkUrl: DEFAULT_SINK_URL,
  authToken: '',
  defaultPreset: '',
  showInReadingView: true,
  showInLivePreview: true,
};

export function normalizeSettings(raw: unknown): MeetingEnrichSettings {
  const input =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const sinkUrl =
    typeof input.sinkUrl === 'string' && input.sinkUrl.trim()
      ? normalizeSinkUrl(input.sinkUrl)
      : DEFAULT_SETTINGS.sinkUrl;
  const authToken = typeof input.authToken === 'string' ? input.authToken.trim() : '';
  const defaultPreset =
    typeof input.defaultPreset === 'string' && input.defaultPreset.trim()
      ? input.defaultPreset.trim()
      : DEFAULT_SETTINGS.defaultPreset;
  const showInReadingView =
    typeof input.showInReadingView === 'boolean'
      ? input.showInReadingView
      : DEFAULT_SETTINGS.showInReadingView;
  const showInLivePreview =
    typeof input.showInLivePreview === 'boolean'
      ? input.showInLivePreview
      : DEFAULT_SETTINGS.showInLivePreview;

  return {
    sinkUrl,
    authToken,
    defaultPreset,
    showInReadingView,
    showInLivePreview,
  };
}

export interface MeetingEnrichSettingsHost extends Plugin {
  settings: MeetingEnrichSettings;
  client: MeetSinkClient;
  saveSettings(): Promise<void>;
}

export class MeetingEnrichSettingTab extends PluginSettingTab {
  private readonly host: MeetingEnrichSettingsHost;

  constructor(app: App, plugin: MeetingEnrichSettingsHost) {
    super(app, plugin);
    this.host = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('meet-enrich-settings');

    new Setting(containerEl)
      .setName('Meet-sink URL')
      .setDesc(
        'Loopback HTTP address of the running meet-sink daemon (http://127.0.0.1, http://localhost, or http://[::1]; default http://127.0.0.1:27182).',
      )
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_SINK_URL)
          .setValue(this.host.settings.sinkUrl)
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (!trimmed) {
              this.host.settings.sinkUrl = DEFAULT_SINK_URL;
              await this.host.saveSettings();
              return;
            }
            const parsed = parseLoopbackSinkUrl(trimmed);
            if (!parsed) {
              return;
            }
            this.host.settings.sinkUrl = parsed;
            await this.host.saveSettings();
          });
        text.inputEl.addClass('meet-enrich-settings-url');
        text.inputEl.addEventListener('blur', () => {
          const trimmed = text.getValue().trim();
          if (trimmed && !parseLoopbackSinkUrl(trimmed)) {
            showNotice(
              'Meet-sink URL must use a loopback HTTP origin (http://127.0.0.1, http://localhost, or http://[::1]).',
            );
            text.setValue(this.host.settings.sinkUrl);
          }
        });
      })
      .addButton((btn) => {
        btn.setButtonText('Test connection').onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText('Testing…');
          try {
            const health = await this.host.client.getHealth();
            if (health.ok) {
              showNotice(
                `Connected to meet-sink v${health.data.version} (${health.data.totalSessions} sessions).`,
              );
            } else if (health.offline) {
              showNotice(`meet-sink offline: ${health.error}`);
            } else {
              showNotice(`meet-sink check failed: ${health.error}`);
            }
          } finally {
            btn.setDisabled(false);
            btn.setButtonText('Test connection');
          }
        });
      });

    new Setting(containerEl)
      .setName('Bearer auth token')
      .setDesc('Optional token if authToken is configured in ~/.config/meet-sink/config.json.')
      .addText((text) => {
        text
          .setPlaceholder('Leave blank if auth is disabled')
          .setValue(this.host.settings.authToken)
          .onChange(async (value) => {
            this.host.settings.authToken = value.trim();
            await this.host.saveSettings();
          });
        text.inputEl.type = 'password';
        text.inputEl.autocomplete = 'off';
      });

    new Setting(containerEl)
      .setName('Default summary preset')
      .setDesc('Pre-selected summary preset in meeting note controls (Default inherits config.json).')
      .addDropdown((dropdown) => {
        dropdown.addOption('', 'Default (inherit config.json)');
        for (const preset of DEFAULT_PRESETS) {
          dropdown.addOption(preset, preset);
        }
        if (
          this.host.settings.defaultPreset &&
          !DEFAULT_PRESETS.includes(this.host.settings.defaultPreset)
        ) {
          dropdown.addOption(this.host.settings.defaultPreset, this.host.settings.defaultPreset);
        }
        dropdown
          .setValue(this.host.settings.defaultPreset)
          .onChange(async (value) => {
            this.host.settings.defaultPreset = value;
            await this.host.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Show in Live Preview')
      .setDesc('Render meeting enrichment controls directly above ## Summary in Live Preview.')
      .addToggle((toggle) => {
        toggle
          .setValue(this.host.settings.showInLivePreview)
          .onChange(async (value) => {
            this.host.settings.showInLivePreview = value;
            await this.host.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('Show in Reading View')
      .setDesc('Render meeting enrichment controls directly above the Summary heading in Reading View.')
      .addToggle((toggle) => {
        toggle
          .setValue(this.host.settings.showInReadingView)
          .onChange(async (value) => {
            this.host.settings.showInReadingView = value;
            await this.host.saveSettings();
          });
      });
  }
}
