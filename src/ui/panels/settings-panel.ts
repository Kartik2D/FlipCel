import { html, css } from "lit";
import { customElement, property } from "lit/decorators.js";
import {
  themeModeStore,
  wheelFrictionStore,
  wheelDirectionStore,
  deferCameraRasterStore,
  THEME_OPTIONS,
  THEMES,
  WHEEL_FRICTION_OPTIONS,
  WHEEL_DIRECTION_OPTIONS,
  StoreController,
} from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
import { renderThemePreview } from "../theme-preview";

@customElement("flipcel-universal-panel")
export class FlipCelUniversalPanel extends FloatingPanel {
  override scrollableMinBounds = true;
  @property({ type: Boolean }) historyWindowVisible = false;
  @property({ type: Boolean }) keyboardShortcutsVisible = false;

  private themeMode = new StoreController(this, themeModeStore);
  private wheelFriction = new StoreController(this, wheelFrictionStore);
  private wheelDirection = new StoreController(this, wheelDirectionStore);
  private deferCameraRaster = new StoreController(this, deferCameraRasterStore);

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 236px;
    }

    .theme-chip-btn {
      width: 64px;
    }

    .theme-option {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      width: 100%;
      min-width: 0;
      padding: 1px 0;
      box-sizing: border-box;
    }

    .theme-preview {
      display: block;
      width: 32px;
      height: 22px;
      flex: 0 0 auto;
      border-radius: 5px;
      overflow: hidden;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
    }

    .theme-label {
      font-size: 10.5px;
      line-height: 1.1;
      font-weight: 600;
    }
  `;

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true })
    );
  }

  render() {
    return this.renderFloatingBlock(
      "Settings",
      html`
            <flipcel-panel-section title="Windows" data-interactive>
              <div class="row">
                <blocky-button
                  flat
                  .help=${"settings.history"}
                  ?active=${this.historyWindowVisible}
                  @click=${() => {
                    this.historyWindowVisible = !this.historyWindowVisible;
                    this.emit("history-window-toggle", this.historyWindowVisible);
                  }}
                  >History</blocky-button
                >
                <blocky-button
                  flat
                  .help=${"settings.shortcuts"}
                  ?active=${this.keyboardShortcutsVisible}
                  @click=${() => {
                    this.keyboardShortcutsVisible = !this.keyboardShortcutsVisible;
                    this.emit(
                      "keyboard-shortcuts-toggle",
                      this.keyboardShortcutsVisible,
                    );
                  }}
                  >Shortcuts</blocky-button
                >
              </div>
            </flipcel-panel-section>

            <flipcel-panel-section title="Reset" data-interactive>
              <div class="row">
                <blocky-button
                  flat
                  .help=${"settings.reset-ui"}
                  @click=${() => this.emit("reset-ui")}
                  >UI</blocky-button
                >
                <blocky-button
                  flat
                  .help=${"settings.reset-all"}
                  @click=${() => this.emit("reset-all-settings")}
                  >All settings</blocky-button
                >
              </div>
            </flipcel-panel-section>

            <flipcel-panel-section title="Rendering" data-interactive>
              <div class="toggle">
                <span>Rasterize after camera move</span>
                <input
                  type="checkbox"
                  .checked=${this.deferCameraRaster.value}
                  @change=${(e: Event) => {
                    this.deferCameraRaster.set(
                      (e.target as HTMLInputElement).checked,
                    );
                  }}
                />
              </div>
            </flipcel-panel-section>

            <flipcel-panel-section title="Animation Wheel" data-interactive>
              <label>
                <span>Friction</span>
                <div class="row">
                  ${WHEEL_FRICTION_OPTIONS.map(
                    (level) => html`
                      <blocky-button
                        flat
                        ?active=${this.wheelFriction.value === level}
                        @click=${() => this.wheelFriction.set(level)}
                        >${level.charAt(0).toUpperCase() + level.slice(1)}</blocky-button
                      >
                    `,
                  )}
                </div>
              </label>
              <label>
                <span>Direction</span>
                <div class="row">
                  ${WHEEL_DIRECTION_OPTIONS.map(
                    (direction) => html`
                      <blocky-button
                        flat
                        ?active=${this.wheelDirection.value === direction}
                        @click=${() => this.wheelDirection.set(direction)}
                        >${direction === "clockwise"
                          ? "Clockwise"
                          : "Counterclockwise"}</blocky-button
                      >
                    `,
                  )}
                </div>
              </label>
            </flipcel-panel-section>

            <flipcel-panel-section data-interactive>
              <flipcel-scroll-strip label="Theme" flush rows="2">
                ${THEME_OPTIONS.map(
                  (mode) => html`
                    <blocky-button
                      class="theme-chip-btn"
                      flat
                      ?active=${this.themeMode.value === mode}
                      @click=${() => this.themeMode.set(mode)}
                    >
                      <span class="theme-option">
                        ${renderThemePreview(mode)}
                        <span class="theme-label">${THEMES[mode].label}</span>
                      </span>
                    </blocky-button>
                  `,
                )}
              </flipcel-scroll-strip>
            </flipcel-panel-section>
      `,
    );
  }
}
