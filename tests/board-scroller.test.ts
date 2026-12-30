import { describe, expect, it } from 'vitest';

import {
  resolveBoardWheelHorizontalDelta,
  type BoardWheelInput,
} from '../app/components/BoardScroller';

function baseInput(overrides: Partial<BoardWheelInput> = {}): BoardWheelInput {
  return {
    deltaX: 0,
    deltaY: 120,
    deltaMode: 0,
    ctrlKey: false,
    shiftKey: false,
    scrollLeft: 200,
    scrollWidth: 2272,
    clientWidth: 1200,
    hasVerticalScrollableAncestor: false,
    ...overrides,
  };
}

describe('BoardScroller 横向滚轮接管规则', () => {
  it('光标在可纵向滚动的列内时，不劫持垂直滚轮', () => {
    expect(
      resolveBoardWheelHorizontalDelta(
        baseInput({ hasVerticalScrollableAncestor: true, deltaY: 120 }),
      ),
    ).toBe(0);
    expect(
      resolveBoardWheelHorizontalDelta(
        baseInput({ hasVerticalScrollableAncestor: true, deltaY: -120 }),
      ),
    ).toBe(0);
  });

  it('光标在可纵向滚动的列内但按住 Shift 时，允许转为横向滚动', () => {
    expect(
      resolveBoardWheelHorizontalDelta(
        baseInput({ hasVerticalScrollableAncestor: true, shiftKey: true, deltaY: 120 }),
      ),
    ).toBe(120);
  });

  it('光标在不可纵向滚动的区域（短列/列头/空白区）时，垂直滚轮转为横向滚动', () => {
    expect(resolveBoardWheelHorizontalDelta(baseInput({ deltaY: 120 }))).toBe(120);
    expect(resolveBoardWheelHorizontalDelta(baseInput({ deltaY: -80 }))).toBe(-80);
  });

  it('触控板横向/斜向滑动（deltaX !== 0）与双指缩放（ctrlKey）不劫持', () => {
    expect(resolveBoardWheelHorizontalDelta(baseInput({ deltaX: 12, deltaY: 40 }))).toBe(0);
    expect(resolveBoardWheelHorizontalDelta(baseInput({ ctrlKey: true, deltaY: 40 }))).toBe(0);
  });

  it('滚动到最左或最右边界时放行', () => {
    expect(resolveBoardWheelHorizontalDelta(baseInput({ scrollLeft: 0, deltaY: -50 }))).toBe(0);
    expect(
      resolveBoardWheelHorizontalDelta(
        baseInput({ scrollLeft: 1072, scrollWidth: 2272, clientWidth: 1200, deltaY: 50 }),
      ),
    ).toBe(0);
  });

  it('支持 Firefox 按行（deltaMode=1）和按页（deltaMode=2）单位换算', () => {
    expect(resolveBoardWheelHorizontalDelta(baseInput({ deltaMode: 1, deltaY: 3 }))).toBe(48);
    expect(resolveBoardWheelHorizontalDelta(baseInput({ deltaMode: 2, deltaY: 1 }))).toBe(1200);
  });
});
