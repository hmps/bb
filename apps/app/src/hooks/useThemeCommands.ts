import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { setPreferredTheme, usePreferredTheme } from "@/hooks/useTheme";

export function useThemeCommands(): void {
  const theme = usePreferredTheme();
  useAppCommandHandler("theme.toggle", () => {
    setPreferredTheme(theme === "dark" ? "light" : "dark");
    return true;
  });
  useAppCommandHandler("theme.useLight", () => {
    setPreferredTheme("light");
    return true;
  });
  useAppCommandHandler("theme.useDark", () => {
    setPreferredTheme("dark");
    return true;
  });
  useAppCommandHandler("theme.useSystem", () => {
    setPreferredTheme("system");
    return true;
  });
}
