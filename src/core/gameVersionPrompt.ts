import { getUnsupportedSbgVersion, SBG_COMPATIBLE_VERSIONS } from './gameVersion';
import { t } from './l10n';

export function ensureSbgVersionSupported(): boolean {
  const unsupported = getUnsupportedSbgVersion();
  /*
   * При таймауте детекта (null) не вызываем confirm, чтобы не замораживать загрузку
   * на медленной мобильной сети; операции удаления остаются закрыты до ответа API.
   * Отказ не сохраняем в storage, чтобы вопрос повторялся при следующем запуске.
   */
  if (unsupported === null) return true;

  const supported = SBG_COMPATIBLE_VERSIONS.join(', ');
  const message = t({
    en:
      `SBG Vanilla+ has not been tested with game version ${unsupported} (supported: ${supported}).\n` +
      `Inventory auto-cleanup and key deletion will be disabled.\n\n` +
      `OK — run the script, Cancel — continue without it.`,
    ru:
      `SBG Vanilla+ не тестировался на версии игры ${unsupported} (поддерживаются: ${supported}).\n` +
      `Автоочистка инвентаря и удаление ключей будут отключены.\n\n` +
      `ОК — включить скрипт, Отмена — продолжить без скрипта.`,
  });

  return confirm(message);
}
