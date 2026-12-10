// @vitest-environment jsdom

import { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAppSettings, type KeyboardCommandId } from "@bb/domain";
import {
  AppCommandProvider,
  useAppCommandRunner,
  type AppCommandRunner,
} from "@/components/commands/AppCommandProvider";
import { setPreferredTheme, THEME_STORAGE_KEY } from "@/hooks/useTheme";
import { useThemeCommands } from "./useThemeCommands";

const media = vi.hoisted(() => ({ dark: false }));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data: {
      generalSettings: { ...defaultAppSettings },
      keybindings: [],
      defaultKeybindings: [],
    },
  }),
}));

vi.mock("@/lib/bb-desktop", () => ({
  getBbDesktopInfo: () => null,
}));

vi.mock("@bb/shared-ui/hooks/use-media-query", () => ({
  DARK_COLOR_SCHEME_QUERY: "(prefers-color-scheme: dark)",
  getMediaQuerySnapshot: () => media.dark,
  subscribeMediaQuery: () => () => {},
}));

const harness: { runner: AppCommandRunner | null } = { runner: null };

function Harness() {
  const runner = useAppCommandRunner();
  useThemeCommands();
  useEffect(() => {
    harness.runner = runner;
  }, [runner]);
  return null;
}

function dispatch(command: KeyboardCommandId): boolean {
  let handled = false;
  act(() => {
    handled = harness.runner?.dispatch(command, null) ?? false;
  });
  return handled;
}

function isDark(): boolean {
  return document.documentElement.classList.contains("dark");
}

describe("useThemeCommands", () => {
  beforeEach(() => {
    media.dark = false;
    act(() => setPreferredTheme("system"));
    render(
      <AppCommandProvider>
        <Harness />
      </AppCommandProvider>,
    );
  });

  afterEach(() => {
    cleanup();
    act(() => setPreferredTheme("system"));
    window.localStorage.removeItem(THEME_STORAGE_KEY);
  });

  it("toggles between light and dark", () => {
    act(() => setPreferredTheme("light"));
    expect(dispatch("theme.toggle")).toBe(true);
    expect(isDark()).toBe(true);
    dispatch("theme.toggle");
    expect(isDark()).toBe(false);
  });

  it("toggles away from the resolved system theme", () => {
    media.dark = true;
    act(() => setPreferredTheme("system"));
    expect(isDark()).toBe(true);
    dispatch("theme.toggle");
    expect(isDark()).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toContain("light");
  });

  it("sets an explicit light, dark, or system preference", () => {
    media.dark = true;
    dispatch("theme.useLight");
    expect(isDark()).toBe(false);
    dispatch("theme.useDark");
    expect(isDark()).toBe(true);
    act(() => setPreferredTheme("light"));
    dispatch("theme.useSystem");
    expect(isDark()).toBe(true);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toContain("system");
  });
});
