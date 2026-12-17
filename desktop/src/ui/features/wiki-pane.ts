export interface PaneWidthStore {
  clamp(width: number): number;
  load(): number | null;
  persist(width: number | null): void;
}

export function createPaneWidthStore(opts: {
  key: string;
  min: number;
  max?: number;
  vwFactor: number;
}): PaneWidthStore {
  const { key, min, vwFactor } = opts;
  const max = opts.max ?? Number.POSITIVE_INFINITY;
  const clamp = (width: number): number => {
    if (!Number.isFinite(width)) return min;
    const viewportMax = Math.max(min, Math.floor(window.innerWidth * vwFactor));
    return Math.max(min, Math.min(max, viewportMax, Math.round(width)));
  };
  return {
    clamp,
    load() {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = parseInt(raw, 10);
        return Number.isFinite(parsed) ? clamp(parsed) : null;
      } catch {
        return null;
      }
    },
    persist(width) {
      try {
        if (width === null) localStorage.removeItem(key);
        else localStorage.setItem(key, String(width));
      } catch {
        // Keep the current in-memory width when localStorage is unavailable.
      }
    },
  };
}

export function bindPaneSash(
  sash: HTMLElement,
  opts: {
    sign?: 1 | -1;
    axis?: 'x' | 'y';
    startWidth: () => number;
    onStart?: () => void;
    onDrag: (width: number) => void;
    onCommit: (width: number) => void;
    onReset: () => void;
  },
): void {
  const sign = opts.sign ?? 1;
  const axis = opts.axis ?? 'x';
  const resizingClass = axis === 'y' ? 'wiki-resizing-y' : 'wiki-resizing';
  const coord = (event: MouseEvent): number => (axis === 'y' ? event.clientY : event.clientX);
  sash.addEventListener('mousedown', (event) => {
    const startPosition = coord(event);
    const startWidth = opts.startWidth();
    let currentWidth = startWidth;
    sash.classList.add('is-dragging');
    document.body.classList.add(resizingClass);
    opts.onStart?.();
    const onMove = (moveEvent: MouseEvent): void => {
      currentWidth = startWidth + sign * (coord(moveEvent) - startPosition);
      opts.onDrag(currentWidth);
    };
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      sash.classList.remove('is-dragging');
      document.body.classList.remove(resizingClass);
      opts.onCommit(currentWidth);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    event.preventDefault();
  });
  sash.addEventListener('dblclick', () => opts.onReset());
}
