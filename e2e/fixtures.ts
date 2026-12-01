import { expect, test as base } from "@playwright/test";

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
