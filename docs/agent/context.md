# Контекст для агентов (AGENTS)

## Scope & Safety (обязательно)

- Проект — userscript для SBG; запрещено реализовывать: подмену GPS, автоматизацию игровых действий, мультиаккаунт, модификацию серверных запросов (см. [rules.md](rules.md)).
- Любые решения должны быть «UI/UX only»: изменяем клиентский интерфейс, не игровую механику сервера.
- Агент не взаимодействует с живой игрой: никаких кликов, жестов, вызовов обработчиков или API-действий. Допустимо пассивное наблюдение. Интерактивные проверки выполняет пользователь; автотесты работают с локальными моками.

## С чего начинать задачу

- Сначала проверь канонические правила: [rules.md](rules.md), затем `docs/architecture.md`, `docs/dev-principles.md`, `docs/codestyle.md`, `docs/glossary.md`.
- Перед новой фичей/сложным фиксом сначала исследуй `refs/`; если папки нет или данных не хватает — `npm run refs:fetch`.
- Не угадывай DOM/API игры: используй `refs/game/*`, `refs/eui/*`, `refs/cui/*` как первичный источник.

## Архитектурная карта (big picture)

- Точка входа: `src/entry.ts` — ранние перехваты (`installGameScriptPatcher`, `initOlMapCapture`), затем `bootstrap([...modules])`.
- Оркестрация модулей: `src/core/bootstrap.ts` + `src/core/moduleRegistry.ts`.
- Контракт модуля: `IFeatureModule` (`init/enable/disable`, `defaultEnabled`, `category`, `requiresReload`).
- Отказоустойчивость: падение одного модуля помечает его `status='failed'`, но не останавливает остальные.
- Настройки и миграции: `src/core/settings/storage.ts` (`svp_settings`, backup + migrations).
- UI настроек: `src/core/settings/ui.ts` (категории, toggle-all, рендер ошибок, host-specific блокировки).

## Важные паттерны проекта

- Межмодульная связь только через реестр (`getModuleById`, `isModuleActive`); прямые импорты `src/modules/X -> src/modules/Y` запрещены.
- Порядок модулей значим: внутри категории ориентируйся на порядок в `bootstrap()` (`src/entry.ts`), категории в UI: `ui -> feature -> map -> utility -> fix`.
- Для инвентаря используй централизованные сущности: `src/core/inventoryTypes.ts`, `src/core/inventoryCache.ts`, `src/core/gameConstants.ts`.
- При записи в общие с игрой структуры меняй только целевые записи. Сохраняй незнакомые типы и поля. Например, при пересборке `inventory-cache` через `filter(isInventoryItem)` потеряются предметы `t: 6`.
- Для OL Map используй `src/core/olMap.ts` (`getOlMap`, `findLayerByName`, `createDragPanControl`) вместо локальных хаков.
- Для цветов темы используй `src/core/themeColors.ts` и CSS custom properties (не хардкодь цвета).
- Для игровых настроек (`localStorage['settings']`) используй `src/core/gameSettings.ts`: `readGameSetting(key)`, `isGameDarkTheme()` и `supportsDarkGameBaselayer()`. Свой парсер со своим фолбэком не пиши — ключа у игрока может не быть, и дефолты игры знает только этот модуль.
- В UI-компоновке переноси (reparent) оригинальные интерактивные DOM-узлы, не заменяй их текстовыми копиями.

## Тесты и качество

- Bugfix = минимум 2 проверки: (1) воспроизведение бага, (2) корректное поведение после фикса (см. правило в [rules.md](rules.md)).
- При изменениях lifecycle проверяй все фазы: `init`, `enable`, `disable`.
- Объём проверок перед коммитом выбирай по [каноническому правилу](rules.md#проверки-перед-коммитом).

## Практика изменений

- Новые модули по умолчанию `defaultEnabled: true` (если явно не сказано иное).
- При изменении поведения синхронизируй документацию в том же коммите: минимум `README.md`; для нетривиального модуля — его `src/modules/<module>/README.md`.
- Термины в пользовательских текстах держи по словарю `docs/glossary.md` (например: «СЛ», «ОРПЦ», «точка», «ключ»).
- Для release notes: разделять «Возможности» и «Исправления», похожие PR объединять в один пункт, писать очень коротко и ссылаться на все PR группы; проверить каждый PR диапазона (см. [rules.md](rules.md)).
