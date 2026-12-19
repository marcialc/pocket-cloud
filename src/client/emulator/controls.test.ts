import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindKeyboard } from "./controls";
import type { Emulator } from "./Emulator";
import { DEFAULT_KEY_BINDINGS } from "./keyBindings";

type Handler = (e: unknown) => void;

function setup() {
  const handlers = new Map<string, Handler>();
  const target = {
    addEventListener: (type: string, h: Handler) => handlers.set(type, h),
    removeEventListener: (type: string) => handlers.delete(type),
  } as unknown as Window;
  const emulator = { buttonDown: vi.fn(), buttonUp: vi.fn() } as unknown as Emulator;
  bindKeyboard(emulator, DEFAULT_KEY_BINDINGS.gb, target);
  const press = (type: "keydown" | "keyup", code: string, repeat = false) => {
    const e = { code, repeat, defaultPrevented: false, target: null, preventDefault: vi.fn() };
    handlers.get(type)!(e);
    return e;
  };
  return { emulator, press };
}

describe("bindKeyboard", () => {
  beforeEach(() => {
    vi.stubGlobal("HTMLElement", class {});
  });
  afterEach(() => vi.unstubAllGlobals());

  it("presses and releases a bound key", () => {
    const { emulator, press } = setup();
    press("keydown", "KeyZ");
    press("keyup", "KeyZ");
    expect(emulator.buttonDown).toHaveBeenCalledWith("a");
    expect(emulator.buttonUp).toHaveBeenCalledWith("a");
  });

  it("ignores an auto-repeat of a key it never saw go down, but still prevents its default", () => {
    const { emulator, press } = setup();
    const e = press("keydown", "Enter", true);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(emulator.buttonDown).not.toHaveBeenCalled();
  });

  it("keeps handling repeats of a key it saw go down", () => {
    const { emulator, press } = setup();
    press("keydown", "Enter");
    press("keydown", "Enter", true);
    expect(emulator.buttonDown).toHaveBeenCalledTimes(2);
  });
});
