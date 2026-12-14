import { expect, test } from "@playwright/test";

const PIXEL_SCRIPT = "script[data-meta-pixel='2169098140651936']";
const TIKTOK_SCRIPT = "script[data-tiktok-pixel='DCFVF3RC77UD5MKEMS40']";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.removeItem("basicdiet_ads_tracking_consent_v2");
    localStorage.removeItem("basicdiet_meta_pixel_consent_v1");
  });
  await page.route(/https:\/\/analytics\.tiktok\.com\/i18n\/pixel\/events\.js.*/, route => route.fulfill({
    status: 200, contentType: "application/javascript", body: "",
  }));
  await page.route("https://connect.facebook.net/en_US/fbevents.js", route => route.fulfill({
    status: 200, contentType: "application/javascript", body: "",
  }));
});

test("Meta verification tag is in server HTML, while Pixel waits for consent", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator('meta[name="facebook-domain-verification"]')).toHaveAttribute(
    "content", "3b52rqmckolpiqw6r0dkqrnfuwgovn",
  );
  await expect(page.getByRole("complementary", { name: "تفضيلات ملفات الارتباط والإعلانات" })).toBeVisible();
  await expect(page.locator(PIXEL_SCRIPT)).toHaveCount(0);
  await expect(page.locator(TIKTOK_SCRIPT)).toHaveCount(0);
  await page.getByRole("button", { name: "رفض التتبع" }).click();
  await expect(page.locator(PIXEL_SCRIPT)).toHaveCount(0);
  await expect(page.locator(TIKTOK_SCRIPT)).toHaveCount(0);
});

test("consent enables PageView and successful-lead tracking without personal data", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "السماح بالتتبع" }).click();
  await expect(page.locator(PIXEL_SCRIPT)).toHaveCount(1);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("basicdiet:lead_submitted", { detail: { offer: true } }));
  });
  const events = await page.evaluate(() => (window.fbq?.queue || []).map(args => args.slice(0, 3)));
  expect(events).toContainEqual(["track", "PageView"]);
  expect(events).toContainEqual(["track", "Lead", { content_name: "discount_15_signup" }]);
});

test("privacy page can reopen consent settings", async ({ page }) => {
  await page.goto("/privacy", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "رفض التتبع" }).click();
  await page.getByRole("button", { name: "تغيير تفضيلات التتبع" }).click();
  await expect(page.getByRole("button", { name: "السماح بالتتبع" })).toBeVisible();
});

test("consent loads the TikTok Pixel and maps page, lead, call and store events", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "السماح بالتتبع" }).click();
  await expect(page.locator(TIKTOK_SCRIPT)).toHaveCount(1);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("basicdiet:lead_submitted", { detail: { offer: false } }));
    for (const href of ["tel:+966500000000", "https://apps.apple.com/ar/app/basic-diet/id6775085745"]) {
      const a = document.createElement("a");
      a.href = href;
      a.addEventListener("click", e => e.preventDefault());
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  });
  const events = await page.evaluate(() => Array.from(window.ttq || []).map(args => (args as unknown[]).slice(0, 2)));
  expect(events).toContainEqual(["page"]);
  expect(events).toContainEqual(["track", "SubmitForm"]);
  expect(events).toContainEqual(["track", "Contact"]);
  expect(events).toContainEqual(["track", "Download"]);
});

test("a visitor who declined the old Meta-only banner stays declined", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("basicdiet_meta_pixel_consent_v1", "declined"));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("complementary", { name: "تفضيلات ملفات الارتباط والإعلانات" })).toHaveCount(0);
  await expect(page.locator(TIKTOK_SCRIPT)).toHaveCount(0);
});
