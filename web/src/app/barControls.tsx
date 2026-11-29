import type { Translate } from "./i18n";
import { EyeIcon, ListIcon, PenIcon } from "./icons";

export function ModeToggle({ reading, onChange, disabled = false, t }: { reading: boolean; onChange: (reading: boolean) => void; disabled?: boolean; t: Translate }) {
  return (
    <button
      type="button"
      className="bar-button bar-button-text"
      disabled={disabled}
      title={reading ? t("modeToEditing") : t("modeToReading")}
      aria-label={reading ? t("modeNameReading") : t("modeNameEditing")}
      data-reading={reading}
      data-testid="mode-toggle"
      onClick={() => onChange(!reading)}
    >
      {reading ? <EyeIcon /> : <PenIcon />}
      <span className="bar-button-label" data-testid="mode-label">
        {reading ? t("modeReading") : t("modeEditing")}
      </span>
    </button>
  );
}

export function TocToggle({ open, onChange, t }: { open: boolean; onChange: (open: boolean) => void; t: Translate }) {
  return (
    <button type="button" className="bar-button" aria-pressed={open} title={t("tocToggle")} aria-label={t("tocToggle")} data-testid="toc-toggle" data-panel-toggle onClick={() => onChange(!open)}>
      <ListIcon />
    </button>
  );
}
