import { isSbgVersionSupportedForInventoryDeletion } from './gameVersion';
import { t } from './l10n';

export function ensureSbgVersionSupported(): boolean {
  if (isSbgVersionSupportedForInventoryDeletion()) return true;

  const message = t({
    en:
      'SBG Vanilla+ has yet to be adapted to the new SBG version. ' +
      'Key deletion and automatic cleanup are disabled. ' +
      'OK — enable the other features. Cancel — continue without them.',
    ru:
      'SBG Vanilla+ ещё не адаптирован к новой версии SBG. ' +
      'Удаление ключей и автоочистка выключены. ' +
      'ОК — включить остальной функционал. Отмена — продолжить без него.',
  });

  return confirm(message);
}
