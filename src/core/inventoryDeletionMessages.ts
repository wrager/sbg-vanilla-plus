import { getInventoryDeletionBlockingVersion } from './gameVersion';
import { t } from './l10n';

export function getAutoCleanupVersionBlockedMessage(): string {
  const version = getInventoryDeletionBlockingVersion();
  if (version !== null) {
    return t({
      en: `Inventory auto-cleanup disabled: game version ${version} is not supported.`,
      ru: `Автоочистка инвентаря отключена: версия игры ${version} не поддерживается.`,
    });
  }
  return t({
    en: 'Inventory auto-cleanup disabled: game version could not be determined.',
    ru: 'Автоочистка инвентаря отключена: версия игры не определена.',
  });
}

export function getKeyDeletionVersionBlockedMessage(): string {
  const version = getInventoryDeletionBlockingVersion();
  if (version !== null) {
    return t({
      en: `Key deletion disabled: game version ${version} is not supported.`,
      ru: `Удаление ключей отключено: версия игры ${version} не поддерживается.`,
    });
  }
  return t({
    en: 'Key deletion disabled: game version could not be determined.',
    ru: 'Удаление ключей отключено: версия игры не определена.',
  });
}

export function getKeyDeletionProtectionBlockedMessage(): string {
  return t({
    en: 'Key deletion disabled: could not verify lock and favorite protection.',
    ru: 'Удаление ключей отключено: не удалось проверить защиту замочком и звёздочкой.',
  });
}
