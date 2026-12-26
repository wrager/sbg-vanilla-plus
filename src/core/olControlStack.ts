import { injectStyles, removeStyles } from './dom';

const STACK_CSS_ID = 'olControlStack';
const STACK_ITEM_CLASS = 'svp-ol-stack-item';
const STACK_INDEX_PROPERTY = '--svp-ol-stack-index';
const REGION_PICKER_SELECTOR = '.region-picker.ol-unselectable.ol-control';
const MAP_ROOT_ID = 'map';

/*
 * Элементы стека вставляются рядом с `.region-picker` внутри `.ol-overlaycontainer-stopevent`,
 * у которого задан inline `pointer-events: none`, поэтому нужен явный `pointer-events: auto`.
 * Позиция `top: 50%; right: 0.5em` и `@media`-правила повторяют игровой `.region-picker`,
 * а индекс смещения вниз задаётся через `--svp-ol-stack-index` с зазором 1px между кнопками.
 */
const STACK_CSS = `
.${STACK_ITEM_CLASS} {
  position: absolute;
  pointer-events: auto;
  top: 50%;
  right: 0.5em;
  left: auto;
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
let observedBody: HTMLElement | null = null;
let observedMapRoot: HTMLElement | null = null;
let observedExternalParent: HTMLElement | null = null;
let rafId: number | null = null;

function clearObservedTargetsCache(): void {
  observedBody = null;
  observedMapRoot = null;
  observedExternalParent = null;
}

function syncObservedTargets(picker: HTMLElement | null): void {
  if (!mutationObserver) return;
  const body = document.body;
  const mapRoot = document.getElementById(MAP_ROOT_ID);
  const pickerParent = picker?.parentElement ?? null;
  const externalParent =
    pickerParent !== null && pickerParent !== body && !mapRoot?.contains(pickerParent)
      ? pickerParent
      : null;

  if (
    observedBody === body &&
    observedMapRoot === mapRoot &&
    observedExternalParent === externalParent
  ) {
    return;
  }

  /*
   * Не ставим `subtree: true` на `document.body`: мутации попапов и инвентаря идут вне `#map`
   * сотнями за действие. Наблюдение за прямыми детьми `body` и поддеревом `#map` ловит
   * появление и пересоздание `RegionsCounterControl` в `.ol-overlaycontainer-stopevent`.
   */
  mutationObserver.disconnect();
  mutationObserver.observe(body, { childList: true });
  if (mapRoot) {
    mutationObserver.observe(mapRoot, { childList: true, subtree: true });
  }
  if (externalParent) {
    mutationObserver.observe(externalParent, { childList: true });
  }

  observedBody = body;
  observedMapRoot = mapRoot;
  observedExternalParent = externalParent;
}

function arrange(): void {
  const picker = document.querySelector<HTMLElement>(REGION_PICKER_SELECTOR);
  if (picker) {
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
  syncObservedTargets(picker);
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
      clearObservedTargetsCache();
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
  clearObservedTargetsCache();
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  removeStyles(STACK_CSS_ID);
}
