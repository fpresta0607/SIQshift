import { expect, test, type Page } from "@playwright/test";

import { openDesktopSignIn } from "./harness.js";

/** The auth base URL the suite's build is given, a closed port that no request may reach. */
const AUTH = "http://127.0.0.1:9/auth";
const ORIGIN = "http://localhost:5195";

type Answer = { status: number; body: unknown };

/**
 * Neon Auth, faked. Every call to it is answered here, so nothing leaves the
 * machine and no email is sent. A path with no answer is refused the way a
 * signed-out session is, which keeps the page on its signed-out screens.
 * Returns the JSON bodies the page posted, by path.
 */
async function fakeNeonAuth(page: Page, answers: Record<string, Answer>): Promise<Map<string, unknown>> {
  const posted = new Map<string, unknown>();
  const cors = {
    "access-control-allow-origin": ORIGIN,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET, POST",
  };
  await page.route(`${AUTH}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname.slice(new URL(AUTH).pathname.length);
    if (request.method() === "POST") posted.set(path, request.postDataJSON());
    const answer = answers[path] ?? { status: 401, body: {} };
    return route.fulfill({ status: answer.status, headers: cors, contentType: "application/json", body: JSON.stringify(answer.body) });
  });
  return posted;
}

const fitsWidth = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const width of [375, 1440]) {
  test(`sign-in leads to the reset request form at ${width}px`, async ({ page }) => {
    const posted = await fakeNeonAuth(page, { "/request-password-reset": { status: 200, body: { status: true } } });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.getByRole("navigation", { name: "SIQshift navigation" }).getByRole("button", { name: "Sign in" }).click();
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    await expect(dialog).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`web-sign-in-${width}.png`) });

    await dialog.getByRole("link", { name: "Forgot password?" }).click();
    await expect(page).toHaveURL(`${ORIGIN}/forgot-password`);
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByLabel("Email", { exact: true }).fill("person@example.com");
    expect(await fitsWidth(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`web-forgot-${width}.png`) });

    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await expect(page.getByText("If an account uses that email, a link to set a new password is on its way.")).toBeVisible();
    expect(posted.get("/request-password-reset")).toEqual({ email: "person@example.com", redirectTo: `${ORIGIN}/reset-password` });
    expect(await fitsWidth(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`web-forgot-sent-${width}.png`) });
  });

  test(`the reset page sets a new password and leads to sign-in at ${width}px`, async ({ page }) => {
    const posted = await fakeNeonAuth(page, { "/reset-password": { status: 200, body: { status: true } } });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/reset-password?token=test-reset-token");
    await expect(page.getByRole("heading", { name: "Set a new password" })).toBeVisible();
    // The token is read once and taken out of the address bar and the history.
    await expect(page).toHaveURL(`${ORIGIN}/reset-password`);
    await page.getByLabel("New password", { exact: true }).fill("a-new-password");
    expect(await fitsWidth(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`web-reset-${width}.png`) });
    const cardWidth = () => page.locator(".auth-page").evaluate((node) => Math.round(node.getBoundingClientRect().width));
    const formWidth = await cardWidth();

    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByRole("heading", { name: "Your password is set" })).toBeVisible();
    expect(posted.get("/reset-password")).toEqual({ newPassword: "a-new-password", token: "test-reset-token" });
    // The card keeps its width when its text gets short, and the link reads as the button.
    expect(await cardWidth()).toBe(formWidth);
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveCSS("border-radius", "9999px");
    await page.screenshot({ path: test.info().outputPath(`web-reset-done-${width}.png`) });

    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page.getByRole("dialog", { name: "Sign in" })).toBeVisible();
    await expect(page).toHaveURL(`${ORIGIN}/`);
  });

  test(`an expired or used reset link says so at ${width}px`, async ({ page }) => {
    await fakeNeonAuth(page, {});
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/reset-password?error=INVALID_TOKEN");
    await expect(page.getByRole("heading", { name: "This link no longer works" })).toBeVisible();
    await expect(page.getByLabel("New password", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Send a new link" })).toHaveAttribute("href", "/forgot-password");
    expect(await fitsWidth(page)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`web-reset-expired-${width}.png`) });
  });
}

test("the desktop sign-in screen spans the forgot password link across its panel", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 700 });
  await openDesktopSignIn(page);
  await page.screenshot({ path: test.info().outputPath("desktop-sign-in.png") });
  const panel = page.locator(".sign-in-panel");
  const form = await panel.locator("form").boundingBox();
  const link = await panel.getByRole("button", { name: "Forgot password?" }).boundingBox();
  expect(link!.x).toBeCloseTo(form!.x, 0);
  expect(link!.width).toBeCloseTo(form!.width, 0);
});
