# SBG Vanilla+

[![Latest release][release-badge]][releases]
[![Release date][release-date-badge]][releases]
[![Downloads][downloads-badge]][releases]
[![Downloads@latest][downloads-latest-badge]][releases]
[![SBG][sbg-badge]][sbg]

[![Build status][ci-badge]][ci]
[![License MIT][license-badge]][license]

Юзерскрипт для улучшения стандартного интерфейса [SBG](https://sbg-game.ru). Минимальная инвазия — не перекраивает UI, а дополняет ванильную игру тем, чего в ней не хватает.

Модульная архитектура: каждая фича изолирована и переключается независимо. Не нужна фича или не нравится — просто выключите. Если после обновления игры что-то сломалось — отключите один модуль, остальные продолжат работать.

## Установка

Доступны два способа:

- **[SBG Scout](https://github.com/wrager/sbg-scout/releases/latest)** — Android-приложение: игра в WebView + встроенный менеджер юзерскриптов, Vanilla+ ставится и обновляется автоматически.
- **Менеджер юзерскриптов в браузере:**
  1. Поставить менеджер юзерскриптов: [Tampermonkey](https://www.tampermonkey.net/), [Violentmonkey](https://violentmonkey.github.io/), [Userscripts](https://apps.apple.com/app/id1463298887)
  2. Открыть [последний релиз](https://github.com/wrager/sbg-vanilla-plus/releases/latest) и установить `.user.js`

## Модули

### Интерфейс

| Фича                               | ID                      | Описание                                                                                                                        |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Улучшенный главный экран           | enhancedMainScreen      | Компактная верхняя панель, кнопка атаки по центру                                                                               |
| Улучшенный UI попапа точки         | enhancedPointPopupUi    | Крупные игровые кнопки, мелкий текст метаданных, подкраска активной звезды и замка                                              |
| Компактные тосты                   | compactToasts           | Одновременные ошибки собираются в один блок со счётчиком повторов                                                               |
| Кнопка атаки закрывает режим атаки | removeAttackCloseButton | В режиме атаки кнопка «Атака» превращается в «Закрыть», а кнопка «Закрыть» рядом с «Огонь!» убрана, чтобы не нажать её случайно |
| Анимация свайпа к следующей точке  | nextPointSwipeAnimation | Попап улетает в направлении свайпа когда есть следующая точка, отскакивает обратно когда нет                                    |
| Всплывающий опыт                   | xpPopups                | Показывает полученный опыт всплывающим значением по центру сверху                                                               |

### Фичи

| Фича                      | ID                     | Описание                                                                                                            |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Миграция избранного       | favoritesMigration     | Переносит локальный список избранных точек SVP/CUI в нативные «звёздочки» или «замочки»                             |
| Ограничения рисования     | drawingRestrictions    | Добавляет режим рисования «звезда» и фильтр по дальности                                                            |
| Автоочистка инвентаря     | inventoryCleanup       | Автоматически удаляет лишние предметы при изучении точек. Не удаляет избранные и заблокированные ключи              |
| Экран не гаснет           | keepScreenOn           | Экран не гаснет во время игры (Wake Lock API)                                                                       |
| Ключи на карте            | refsOnMap              | Просмотр ключей на карте и их массовое удаление                                                                     |
| Переход к следующей точке | improvedNextPointSwipe | Свайп влево/вправо на попапе точки переходит к следующей точке в радиусе взаимодействия с приоритетом по полезности |
| Свайп для закрытия попапа | swipeToClosePopup      | Закрывает попап точки свайпом вверх                                                                                 |

### Карта

| Фича                         | ID                   | Описание                                                                      |
| ---------------------------- | -------------------- | ----------------------------------------------------------------------------- |
| Сдвиг центра карты вниз      | shiftMapCenterDown   | Сдвигает центр карты вниз, чтобы видеть больше карты впереди по ходу движения |
| Увеличенная область нажатия  | largerPointTapArea   | Увеличивает кликабельную область точек на карте для удобства на мобильных     |
| Вращение карты одним пальцем | singleFingerRotation | Вращение карты круговым жестом одного пальца в режиме следования за игроком   |
| Свои тайлы карты             | mapTileLayers        | Добавляет свои тайлы карты в переключатель слоёв (светлые и тёмные варианты)  |
| Инструменты рисования        | drawTools            | Рисование и редактирование линий на карте с возможностью импорта и экспорта   |

### Багфиксы

| Фича                           | ID                       | Описание                                                                                                     |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Закрытие меню действий ключа   | betterRefPopoverClosing  | Авто-закрытие меню действий ключа (Favorite / Lock / Removal) после клика                                    |
| Фикс кнопки рисования          | drawButtonFix            | Кнопка «Рисовать» всегда активна                                                                             |
| Фикс залипания кнопки починки  | repairButtonFix          | Возвращает кнопку «Починить» из залипшего disabled-состояния                                                 |
| Фикс кнопок после переключения | nextPointSwipeButtonsFix | Восстанавливает срабатывание кнопок попапа точки после переключения на следующую точку                       |
| Фикс текста количества ключей  | refsLayerSync            | Поддерживает счётчик ключей в подписи точки на карте в актуальном состоянии после любых изменений инвентаря. |

## Настройки

Настройки игры → «Настройки SBG Vanilla+» → «Открыть» → полноэкранная панель с toggle для каждой фичи. Переключение в реальном времени.

## Обратная связь

Нашли баг или хотите предложить фичу?

- **Баг-репорт из игры (рекомендуется):** откройте настройки скрипта (⚙) → нажмите «Сообщить об ошибке». Скрипт автоматически скопирует диагностику (версия, браузер, модули, лог ошибок) в буфер обмена и откроет форму на GitHub — останется только описать проблему и вставить диагностику из буфера (Ctrl+V).
- [Создать баг-репорт вручную](https://github.com/wrager/sbg-vanilla-plus/issues/new?template=bug_report.yml)
- [Предложить фичу](https://github.com/wrager/sbg-vanilla-plus/issues/new?template=feature_request.yml)

## Разработка

Codex и Claude Code используют общую точку входа **[AGENTS.md](AGENTS.md)** и правила в **[docs/agent/](docs/agent/README.md)**. `CLAUDE.md` импортирует `AGENTS.md`; команды Cursor используют те же сценарии.

Агент может собирать скрипт и запускать тесты на локальных моках. В живой игре
допустимо только пассивное наблюдение: перезагрузку, клики, жесты и другие игровые
действия выполняет пользователь. Подробности — в [правилах](docs/agent/rules.md).

Проектные скиллы `sbg-new-module`, `sbg-release` и `sbg-announce` доступны обоим агентам после клонирования. Вызывайте их через `$sbg-…` в Codex или `/sbg-…` в Claude Code. Исходники — `.agents/skills/`, копии для Claude — `.claude/skills/`; после правки исходников выполните `npm run skills:sync`. CI проверяет их соответствие. Примеры вызовов и порядок обновления — в [инструкции для агентов](docs/agent/README.md).

```bash
npm ci             # Node.js 24 LTS >=24.15 (.node-version)
npm run dev        # Dev server
npm run dev:watch  # Пересборка debug при изменениях
npm run build      # Стабильная сборка в dist/release/
npm run build:debug # Самостоятельная debug-сборка в dist/debug/
npm run test:build # Проверка metadata, source maps и watch
npm run typecheck  # Проверка типов нативным TypeScript 7
npm run lint       # ESLint
npm run test       # Jest
npm run skills:check # Проверка общих скиллов и тесты синхронизации
```

### Обновление зависимостей

[Renovate](renovate.json) настроен так же, как в [sbg-scout](https://github.com/wrager/sbg-scout/blob/main/renovate.json): рекомендуемый пресет `config:recommended`, группировка всех обновлений через `group:all` и semantic commits (`semanticCommits: enabled`).

Проверка типов использует нативный TypeScript 7.0.2. Для ESLint и ts-jest сохранён
официальный compiler API TypeScript 6 через npm alias: `@typescript/native` указывает
на `typescript@7`, а `typescript` — на `@typescript/typescript6@6.0.2`. Поэтому
`npm run typecheck` явно запускает нативный CLI, `tsc6` — компилятор совместимости. Это
[рекомендованная Microsoft схема](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60):
TS 7.0 не предоставляет прежний JavaScript API. Типозависимый строгий линтинг,
Jest mock hoisting, диагностика и source maps сохранены. Основная проверка типов
в локальной работе и CI — `npm run typecheck`; Jest использует API TS 6.
Явный путь к CLI исключает коллизию `tsc` с транзитивным пакетом `@typescript/old`,
который npm может поднять в корневой `node_modules/.bin`.

Jest 30 использует jsdom 30 через официальный `@jest/environment-jsdom-abstract`
(`scripts/jestEnvironment.mjs`), поскольку стандартный `jest-environment-jsdom`
пока зависит от jsdom 26. Требование Node.js >=24.15 задано в `package.json`,
типы Node соответствуют ветке 24 LTS. Renovate обновляет нативный TS 7 и API
совместимости отдельно; ограничение `<6.1` относится только к API для
typescript-eslint. Подробности версий, поддержки и проверок —
[docs/toolchain.md](docs/toolchain.md).

Сборка использует Vite 8 (Rolldown/Oxc). Имена функций сохраняются и при минификации;
debug-сборка остаётся неминифицированной с inline source map.
Обновление DOM-окружения также выявило ошибку разбора цветов «Ключей на карте»:
некорректный CSS-цвет теперь сохраняется без подмены на унаследованный цвет страницы.

### Dev-сервер + менеджер юзерскриптов

1. Запустить `npm run dev`
2. Открыть `http://127.0.0.1:5174/` и установить прокси-скрипт в менеджере юзерскриптов
3. Открыть `sbg-game.ru/app/` — скрипт загружается с localhost
4. При изменении кода dev-сервер пересобирает — обновить страницу игры для применения

Dev-скрипт имеет пометку `[DEV]` в названии. Продакшн `downloadURL`/`updateURL` не включаются в dev-режиме.

`npm run build:debug` создаёт неминифицированный `dist/debug/sbg-vanilla-plus.user.js`
с inline source map и именем `[DEBUG]`. Его можно импортировать в менеджер без
dev-сервера. Для локальной работы `npm run dev:watch` пересобирает файл; сгенерированный
`.local.user.js` загружает его через `file:` (менеджеру нужен доступ к файлам).
После изменения кода обновляйте страницу вручную. Перед проверкой отключайте другие
версии SVP; после проверки возвращайтесь на stable.

### Pull requests и релизы

Заголовки PR соответствуют Conventional Commits: например, `feat(map): добавить…`
или `fix(ui): исправить…`. Используем squash merge с заголовком PR. После успешного CI
в PR из ветки этого репозитория появляется комментарий со сборкой `[DEBUG]` и SHA.
Для скачивания ZIP нужен вход в GitHub; внутри — самостоятельный `.user.js` без
автообновления. Artifact хранится 14 дней, форки не публикуют preview.

Release Please создаёт release PR с версией в package/lockfile и manifest.
Заметки редактируют между маркерами в описании release PR. Команда подготовки или Actions / Prepare release формирует из согласованного текста файл заметок и выполняет проверки.
После проверок и review squash merge release PR создаёт тег и draft; workflow
собирает, проверяет и публикует оба файла. Версия сохраняется в Git.
Подготовка PR сама по себе не разрешает выпуск. [Процесс релизов и восстановление](docs/releasing.md).

## Добавление фичи

1. Создать `src/modules/<name>/<name>.ts`, реализующий `IFeatureModule`
2. Если нужен CSS — создать `src/modules/<name>/styles.css`
3. Импортировать модуль в `src/entry.ts`

## Отладка

Версия скрипта показывается на загрузочном экране игры рядом с её версией: `Stock/0.7.0, VanillaPlus/0.14.0` (первый номер — версия игры, второй — версия скрипта).

Добавить `#svp-disabled=1` к URL страницы игры — скрипт полностью отключится (удобно для сравнения поведения с оригинальным интерфейсом). Состояние сохраняется в `sessionStorage` на время сессии. Для повторного включения — `#svp-disabled=0`.

Пример: `https://sbg-game.ru/app/#svp-disabled=1`

## Совместимость

Скрипт совместим с SBG v0.7.2. Если версия игры не определилась или ещё не проверена, Vanilla+ предупреждает об этом при старте и спрашивает, включать ли остальной функционал. Автоочистка инвентаря и ручное удаление ключей через Vanilla+ доступны только на проверенной версии; при попытке удаления показывается тост с причиной блокировки. Если версия определится позже и окажется проверенной, удаление станет доступно без перезагрузки.

Звёздочка или замочек защищают все ключи точки. Если Vanilla+ не может проверить отметки, быстрая автоочистка пропускает ключи и сообщает об этом один раз за сессию страницы. Пока модуль автоочистки включён, нативный "Сборщик мусора" отключён. Миграция SVP/CUI-избранных переносит точки в нативные "звёздочки" и "замочки". При обновлении игры сломавшиеся модули не блокируют остальные, поскольку каждый модуль изолирован.

## Лицензия

MIT

[releases]: https://github.com/wrager/sbg-vanilla-plus/releases
[ci]: https://github.com/wrager/sbg-vanilla-plus/actions/workflows/ci.yml
[license]: LICENSE
[sbg]: https://sbg-game.ru/app
[release-badge]: https://img.shields.io/github/v/release/wrager/sbg-vanilla-plus?style=flat-square
[release-date-badge]: https://img.shields.io/github/release-date/wrager/sbg-vanilla-plus?style=flat-square
[ci-badge]: https://img.shields.io/github/actions/workflow/status/wrager/sbg-vanilla-plus/ci.yml?branch=main&style=flat-square
[downloads-badge]: https://img.shields.io/github/downloads/wrager/sbg-vanilla-plus/total?style=flat-square&cacheSeconds=3600
[downloads-latest-badge]: https://img.shields.io/github/downloads/wrager/sbg-vanilla-plus/latest/total?style=flat-square&cacheSeconds=3600&label=downloads%40latest
[license-badge]: https://img.shields.io/github/license/wrager/sbg-vanilla-plus?style=flat-square
[sbg-badge]: https://img.shields.io/website?label=sbg-game.ru/app&style=flat-square&url=https%3A%2F%2Fsbg-game.ru/app

🤖 Generated with GPT-6.1 Sol and GPT 6.2 Astra and GPT 6.2 Sol and Gemini 4 Helium (High)
