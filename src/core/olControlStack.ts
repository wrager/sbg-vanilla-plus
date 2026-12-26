import { injectStyles, removeStyles } from './dom';

const STACK_CSS_ID = 'olControlStack';
const STACK_ITEM_CLASS = 'svp-ol-stack-item';
const STACK_INDEX_PROPERTY = '--svp-ol-stack-index';
const REGION_PICKER_SELECTOR = '.region-picker.ol-unselectable.ol-control';
const MAP_ROOT_ID = 'map';

/*
 * Класс `.region-picker` вешать нельзя (игра слушает клики по нему), поэтому
 * позиция и `@media`-размеры кнопки повторены отдельно, а `pointer-events: auto`
 * перекрывает inline `pointer-events: none` родительского `.ol-overlaycontainer-stopevent`.
 */
const STACK_CSS = `
.${STACK_ITEM_CLASS} {
  position: absolute;
  pointer-events: auto;
  top: 50%;
  right: 0.5em;
  transform: translateY(calc(100% + (100% + 1px) * var(${STACK_INDEX_PROPERTY}, 1)));
}
@media (max-width: 425px) {
  .${STACK_ITEM_CLASS} button {
    font-size: 1.5em;
  }
}
@media (max-width: 320px) {
  .${STACK_ITEM_CLASS} button {
    font-size: 1em;
  }
}
.${STACK_ITEM_CLASS} button svg {
  display: block;
  margin: auto;
  width: 1em;
  height: 1em;
}
`;

interface IRegisteredItem {
  priority: number;
  element: HTMLElement;
}

const registry: IRegisteredItem[] = [];
let mutationObserver: MutationObserver | null = null;
let rafId: number | null = null;

function arrange(): void {
  const picker = document.querySelector<HTMLElement>(REGION_PICKER_SELECTOR);
  if (!picker) return;
  const sorted = [...registry].sort((a, b) => a.priority - b.priority);
  let previous: Element = picker;
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    item.element.classList.add(STACK_ITEM_CLASS);
    item.element.style.setProperty(STACK_INDEX_PROPERTY, String(i + 1));
    // Повторный вызов after на уже стоящем следом узле создаёт childList-мутацию и зацикливает observer.
    if (previous.nextSibling !== item.element) {
      previous.after(item.element);
    }
    previous = item.element;
  }
}

function schedule(): void {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    arrange();
  });
}

function ensureObserver(): void {
  if (mutationObserver) return;
  injectStyles(STACK_CSS, STACK_CSS_ID);
  mutationObserver = new MutationObserver(() => {
    schedule();
  });
  /*
   * Не ставим `subtree: true` на `document.body`: мутации попапов и инвентаря идут вне `#map`
   * сотнями за действие. `#map` присутствует в статическом HTML игры до `DOMContentLoaded`,
   * поэтому подписка на поддерево `#map` и прямых детей `body` покрывает и живую игру, и тесты.
   */
  mutationObserver.observe(document.body, { childList: true });
  const mapRoot = document.getElementById(MAP_ROOT_ID);
  if (mapRoot) {
    mutationObserver.observe(mapRoot, { childList: true, subtree: true });
  }
}

/**
 * Регистрирует элемент в стеке контролов карты под `.region-picker` в порядке
 * возрастания `priority`. Возвращает функцию снятия элемента и перенумерации стека.
 */
export function registerOlControl(priority: number, element: HTMLElement): () => void {
  ensureObserver();
  const item: IRegisteredItem = { priority, element };
  registry.push(item);
  // Синхронная первичная вставка позволяет вызывающему коду сразу проверить element.isConnected.
  arrange();
  return () => {
    const index = registry.indexOf(item);
    if (index === -1) return;
    registry.splice(index, 1);
    element.classList.remove(STACK_ITEM_CLASS);
    element.style.removeProperty(STACK_INDEX_PROPERTY);
    element.remove();
    if (registry.length === 0) {
      mutationObserver?.disconnect();
      mutationObserver = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      removeStyles(STACK_CSS_ID);
    } else {
      schedule();
    }
  };
}

/** Тестовый сброс глобального состояния стека. Только для тестов. */
export function resetOlControlStackForTest(): void {
  for (const item of registry) {
    item.element.classList.remove(STACK_ITEM_CLASS);
    item.element.style.removeProperty(STACK_INDEX_PROPERTY);
    item.element.remove();
  }
  registry.length = 0;
  mutationObserver?.disconnect();
  mutationObserver = null;
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  removeStyles(STACK_CSS_ID);
}
