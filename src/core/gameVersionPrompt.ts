import {
  getDetectedVersion,
  getInventoryDeletionBlockingVersion,
  isSbgVersionSupportedForInventoryDeletion,
  SBG_COMPATIBLE_VERSIONS,
} from './gameVersion';
import { t } from './l10n';

export function ensureSbgVersionSupported(): boolean {
  if (isSbgVersionSupportedForInventoryDeletion()) return true;

  const supported = SBG_COMPATIBLE_VERSIONS.join(', ');
  const detected = getInventoryDeletionBlockingVersion() ?? getDetectedVersion();

  if (detected !== null) {
    const message = t({
      en:
        `SBG Vanilla+ has not been tested with game version ${detected} (supported: ${supported}).\n` +
        `Inventory auto-cleanup and key deletion will be disabled.\n\n` +
        `OK — run the script, Cancel — continue without it.`,
      ru:
        `SBG Vanilla+ не тестировался на версии игры ${detected} (поддерживаются: ${supported}).\n` +
        `Автоочистка инвентаря и удаление ключей будут отключены.\n\n` +
        `ОК — включить скрипт, Отмена — продолжить без скрипта.`,
    });
    return confirm(message);
  }

  const message = t({
    en:
      `SBG Vanilla+ could not determine the game version (supported: ${supported}).\n` +
      `Until the version is verified, inventory auto-cleanup and key deletion are disabled.\n\n` +
      `OK — run the script, Cancel — continue without it.`,
    ru:
      `SBG Vanilla+ не смог определить версию игры (поддерживаются: ${supported}).\n` +
      `Пока версия не подтверждена, автоочистка инвентаря и удаление ключей отключены.\n\n` +
      `ОК — включить скрипт, Отмена — продолжить без скрипта.`,
  });
  return confirm(message);
}
