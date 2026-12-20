import {
  getInventoryDeletionBlockingVersion,
  isSbgVersionSupportedForInventoryDeletion,
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from './gameVersion';
import { ensureSbgVersionSupported } from './gameVersionPrompt';
import { isDisabled } from './killswitch';

// Заведомо отсутствует в SBG_COMPATIBLE_VERSIONS при любой целевой версии игры.
// Раньше здесь стояла конкретная «будущая» версия, и тесты падали в тот момент,
// когда скрипт переводили на неё.
const UNSUPPORTED_VERSION = '999.0.0';
const SUPPORTED_LIST = SBG_COMPATIBLE_VERSIONS.join(', ');

const RUSSIAN_UNSUPPORTED_WARNING =
  `SBG Vanilla+ не тестировался на версии игры ${UNSUPPORTED_VERSION} (поддерживаются: ${SUPPORTED_LIST}).\n` +
  `Автоочистка инвентаря и удаление ключей будут отключены.\n\n` +
  `ОК — включить скрипт, Отмена — продолжить без скрипта.`;

const RUSSIAN_UNKNOWN_WARNING =
  `SBG Vanilla+ не смог определить версию игры (поддерживаются: ${SUPPORTED_LIST}).\n` +
  `Пока версия не подтверждена, автоочистка инвентаря и удаление ключей отключены.\n\n` +
  `ОК — включить скрипт, Отмена — продолжить без скрипта.`;

const ENGLISH_UNSUPPORTED_WARNING =
  `SBG Vanilla+ has not been tested with game version ${UNSUPPORTED_VERSION} (supported: ${SUPPORTED_LIST}).\n` +
  `Inventory auto-cleanup and key deletion will be disabled.\n\n` +
  `OK — run the script, Cancel — continue without it.`;

const ENGLISH_UNKNOWN_WARNING =
  `SBG Vanilla+ could not determine the game version (supported: ${SUPPORTED_LIST}).\n` +
  `Until the version is verified, inventory auto-cleanup and key deletion are disabled.\n\n` +
  `OK — run the script, Cancel — continue without it.`;

describe('ensureSbgVersionSupported', () => {
  let confirmSpy: jest.SpyInstance;

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    confirmSpy = jest.spyOn(window, 'confirm').mockImplementation(() => true);
  });

  afterEach(() => {
    resetDetectedVersionForTest();
    confirmSpy.mockRestore();
    // Подмена языка браузера снимается здесь, а не последней строкой теста:
    // упавший ассерт пропустил бы восстановление, и подменённое значение
    // потекло бы в остальные тесты файла. Собственное property удаляется
    // безусловно, под ним остаётся язык из jestPolyfills.
    Reflect.deleteProperty(navigator, 'language');
  });

  // Инвариант UNSUPPORTED_VERSION проверяется, а не объявляется комментарием:
  // попади версия в список (несколько элементов, опечатка) - кейсы с confirm
  // тихо переехали бы на совместимую ветку и остались зелёными.
  test('UNSUPPORTED_VERSION отсутствует в списке совместимых', () => {
    expect(SBG_COMPATIBLE_VERSIONS).not.toContain(UNSUPPORTED_VERSION);
  });

  test('каждая версия из SBG_COMPATIBLE_VERSIONS считается поддерживаемой', () => {
    for (const v of SBG_COMPATIBLE_VERSIONS) {
      setDetectedVersionForTest(v);
      expect(ensureSbgVersionSupported()).toBe(true);
    }
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  test.each([
    { version: '0.7.1', shouldStart: false, confirmCalls: 1 },
    { version: '0.7.2', shouldStart: true, confirmCalls: 0 },
  ])(
    'на $version при ответе «Отмена» запуск: $shouldStart, вызовов confirm: $confirmCalls',
    ({ version, shouldStart, confirmCalls }) => {
      setDetectedVersionForTest(version);
      confirmSpy.mockReturnValue(false);

      expect(ensureSbgVersionSupported()).toBe(shouldStart);
      expect(confirmSpy).toHaveBeenCalledTimes(confirmCalls);
    },
  );

  test.each([
    {
      version: null,
      confirmed: true,
      expectedMessage: RUSSIAN_UNKNOWN_WARNING,
      expectedBlocking: null,
    },
    {
      version: null,
      confirmed: false,
      expectedMessage: RUSSIAN_UNKNOWN_WARNING,
      expectedBlocking: null,
    },
    {
      version: UNSUPPORTED_VERSION,
      confirmed: true,
      expectedMessage: RUSSIAN_UNSUPPORTED_WARNING,
      expectedBlocking: UNSUPPORTED_VERSION,
    },
    {
      version: UNSUPPORTED_VERSION,
      confirmed: false,
      expectedMessage: RUSSIAN_UNSUPPORTED_WARNING,
      expectedBlocking: UNSUPPORTED_VERSION,
    },
  ])(
    'при версии $version и подтверждении $confirmed решение относится только к запуску SVP',
    ({ version, confirmed, expectedMessage, expectedBlocking }) => {
      localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
      setDetectedVersionForTest(version);
      confirmSpy.mockReturnValue(confirmed);

      expect(ensureSbgVersionSupported()).toBe(confirmed);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy).toHaveBeenCalledWith(expectedMessage);
      expect(isSbgVersionSupportedForInventoryDeletion()).toBe(false);
      expect(getInventoryDeletionBlockingVersion()).toBe(expectedBlocking);
      expect(isDisabled()).toBe(false);
    },
  );

  // Язык браузера подменён на русский, чтобы английский в сообщении означал
  // именно настройку игры: с языком браузера из jestPolyfills (en-US) тест был
  // бы зелёным и без ключа settings, то есть не отличал бы английскую игру от
  // отсутствующих настроек.
  test.each([
    { version: UNSUPPORTED_VERSION, expectedMessage: ENGLISH_UNSUPPORTED_WARNING },
    { version: null, expectedMessage: ENGLISH_UNKNOWN_WARNING },
  ])(
    'confirm-сообщение по-английски при языке игры en и версии $version',
    ({ version, expectedMessage }) => {
      Object.defineProperty(navigator, 'language', { value: 'ru-RU', configurable: true });
      localStorage.setItem('settings', JSON.stringify({ lang: 'en' }));
      setDetectedVersionForTest(version);

      ensureSbgVersionSupported();

      expect(confirmSpy).toHaveBeenCalledWith(expectedMessage);
    },
  );

  test('выбор не запоминается — confirm показывается при каждом вызове', () => {
    setDetectedVersionForTest(UNSUPPORTED_VERSION);
    confirmSpy.mockReturnValue(false);
    ensureSbgVersionSupported();
    ensureSbgVersionSupported();
    ensureSbgVersionSupported();
    expect(confirmSpy).toHaveBeenCalledTimes(3);
  });
});
