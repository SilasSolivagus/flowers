'use client';

import { useEffect, useRef, type ReactNode } from 'react';

export interface BoardWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  hasVerticalScrollableAncestor: boolean;
}

/**
 * 判断是否要把当前 wheel 事件转成看板横向滚动，并返回应累加到 `scrollLeft` 的像素值。
 * 返回 `0` 表示放行给浏览器原生滚动（不拦截、不 `preventDefault()`）。
 */
export function resolveBoardWheelHorizontalDelta(input: BoardWheelInput): number {
  if (input.ctrlKey) return 0;
  if (input.deltaX !== 0 || input.deltaY === 0) return 0;
  if (input.hasVerticalScrollableAncestor && !input.shiftKey) return 0;

  const max = input.scrollWidth - input.clientWidth;
  if (max <= 0) return 0;

  const unit = input.deltaMode === 1 ? 16 : input.deltaMode === 2 ? input.clientWidth : 1;
  const delta = input.deltaY * unit;
  const atStart = delta < 0 && input.scrollLeft <= 0;
  const atEnd = delta > 0 && input.scrollLeft >= max - 1;
  if (atStart || atEnd) return 0;

  return delta;
}

function hasVerticalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node: Element | null =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;

  while (node && node !== boundary) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
      const overflowY = window.getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * 看板的横向滚动壳：`.board` 这一层（`overflow-x:auto` 就在它身上）。
 *
 * 为什么需要客户端组件：一只普通鼠标只有纵向滚轮，而一块 10 列、每列 220px 的板子
 * 注定比视口宽——不接管的话，鼠标在列头、空白区或短列上滚轮什么都不会发生。接管规则：
 *
 * - `ctrlKey`（触控板捏合缩放）→ **不动**。
 * - `deltaX !== 0` → **不动**。触控板的横滑手势已经在横着滚了，再拿它做一次
 *   `scrollLeft += deltaX` 就会双倍速（手指划一个像素，板子走两个）。
 * - 光标位于可纵向滚动的子容器（如卡片超出高度的 `.colbody`）内且未按 `Shift` →
 *   **不动**，把垂直滚轮留给当前单列自己上下滑，避免「想滑单列却把整块看板往右带走」。
 * - 到头的方向 → **不动、也不 preventDefault**。`.board` 上的 `overscroll-behavior-x:contain`
 *   保证它不会滑成浏览器的前进/后退。
 * - 其余情况（短列 / 列头 / 空白区，或按住 `Shift`）→ `scrollLeft += deltaY` 并 `preventDefault()`。
 *
 * 监听器必须原生挂（`{passive:false}`）：React 的 onWheel 是被动监听，
 * 里面 `preventDefault()` 只会得到控制台一句 "Unable to preventDefault inside
 * passive event listener"，页面照旧滚。
 *
 * `deltaMode` 也要算：Firefox 的滚轮常报「按行」（1）或「按页」（2），
 * 直接加 3 个像素等于没滚。
 */
export function BoardScroller({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const board = ref.current;
    if (!board) return;

    function onWheel(event: WheelEvent) {
      if (ref.current === null) return;
      const delta = resolveBoardWheelHorizontalDelta({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        scrollLeft: ref.current.scrollLeft,
        scrollWidth: ref.current.scrollWidth,
        clientWidth: ref.current.clientWidth,
        hasVerticalScrollableAncestor: hasVerticalScrollableAncestor(event.target, ref.current),
      });
      if (delta === 0) return;

      ref.current.scrollLeft += delta;
      event.preventDefault();
    }

    board.addEventListener('wheel', onWheel, { passive: false });
    return () => board.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <div className="board" ref={ref}>
      {children}
    </div>
  );
}

export default BoardScroller;
