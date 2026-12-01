import { expect, test as base, type Locator, type Page } from "@playwright/test";

// Every test fails on a Content Security Policy violation (src/lib/security-headers.ts):
// the policy must allow exactly what the app needs, and a blocked script or style would
// otherwise only show as a page that half works.
export const test = base.extend<{ cspViolations: string[] }>({
  cspViolations: [
    async ({ page }, use) => {
      const violations: string[] = [];
      // The browser reports a violation as an event on the document and as a console
      // error; the event names the directive, the console catches what happens before
      // the listener is attached in a new document.
      await page.exposeFunction("reportCspViolation", (violation: string) => {
        violations.push(violation);
      });
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          const report = (window as unknown as Record<string, (v: string) => void>)
            .reportCspViolation;
          report?.(`${event.effectiveDirective} blocked ${event.blockedURI || "inline"}`);
        });
      });
      page.on("console", (message) => {
        if (
          message.type() === "error" &&
          /Content Security Policy/i.test(message.text())
        ) {
          violations.push(message.text());
        }
      });
      await use(violations);
      expect(violations, "Content Security Policy violations").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

// React's handlers are attached once a page has hydrated; a click on a server-rendered
// button before that does nothing (it isn't a form), and on a cold server under parallel
// tests the click often comes first. React marks every element it hydrated with its
// fiber key: the button's own is the signal.
export async function clickWhenHydrated(button: Locator): Promise<void> {
  await whenHydrated(button);
  await button.click();
}

/** Resolves once React has hydrated the element. */
export async function whenHydrated(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await locator.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (Object.keys(element).some((key) => key.startsWith("__reactFiber")))
            resolve();
          else requestAnimationFrame(check);
        };
        check();
      }),
  );
}

/** Signs in a new guest and creates a notebook; returns its ID. */
export async function guestNotebook(page: Page): Promise<string> {
  await page.goto("/sign-in");
  await clickWhenHydrated(page.getByRole("button", { name: "Try as guest" }));
  await expect(page).toHaveURL("/");
  await clickWhenHydrated(page.getByRole("button", { name: "New notebook" }).first());
  await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname.split("/").at(-1)!;
}
