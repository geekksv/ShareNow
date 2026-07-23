import { useEffect } from "react";

/**
 * Warns before a refresh or tab close would destroy an in-flight transfer.
 *
 * Registered only while `active` is true, so an idle tab closes without
 * nagging - a guard that always fires trains people to dismiss it.
 *
 * The wording is the browser's own generic "Leave site?" text. Custom messages
 * were removed from every major browser years ago to stop abuse, so there is
 * no way to explain the consequence in the dialog itself; the page has to make
 * that clear around it.
 */
export function useUnloadGuard(active: boolean): void {
  useEffect(() => {
    if (!active) return;

    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Legacy assignment, still required by some browsers to trigger the prompt.
      event.returnValue = "";
      return "";
    };

    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [active]);
}
