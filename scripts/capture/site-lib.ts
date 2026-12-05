// Captures public pages for research: for each page a viewport screenshot, a full-page screenshot and the visible text,
// plus brand.json from the first page and sources.json listing what was captured. Shared by pnpm capture-site and the
// studio runtime.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errors } from "playwright";
import { captureBrand, clearBrand } from "./brand";
import { openBrowser } from "./harness";

export const captureSite = async (outDir: string, urls: URL[]): Promise<{ pages: number; failed: string[] }> => {
  mkdirSync(outDir, { recursive: true });
  clearBrand(outDir);

  const h = await openBrowser({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const pages: { url: string; finalUrl: string; status: number; settled: boolean; title: string; description: string | null; files: string[] }[] = [];
  const failed: string[] = [];
  let brandTried = false;
  try {
    for (const [i, url] of urls.entries()) {
      try {
        const response = await h.page.goto(url.href, { waitUntil: "commit", timeout: 60_000 });
        if (!response) throw new Error("no document response");
        if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
        // Pages that keep polling never go network-idle; what has loaded by then is still worth capturing.
        const settled = await h.page.waitForLoadState("networkidle", { timeout: 30_000 }).then(
          () => true,
          (e) => {
            if (e instanceof errors.TimeoutError) return false;
            throw e;
          },
        );
        await h.page.waitForTimeout(800);
        const slug = `${String(i + 1).padStart(2, "0")}-${url.pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home"}`;
        await h.page.screenshot({ path: join(outDir, `${slug}.png`) });
        await h.page.screenshot({ path: join(outDir, `${slug}-full.png`), fullPage: true });
        const title = await h.page.title();
        const meta = h.page.locator('meta[name="description"]').first();
        const description = (await meta.count()) ? await meta.getAttribute("content") : null;
        const text = await h.page.locator("body").innerText();
        writeFileSync(join(outDir, `${slug}.txt`), `${title}\n${h.page.url()}\n\n${text}\n`);
        pages.push({ url: url.href, finalUrl: h.page.url(), status: response.status(), settled, title, description, files: [`${slug}.png`, `${slug}-full.png`, `${slug}.txt`] });
        console.log(`${slug}  ${title}${settled ? "" : "  (network still busy after 30s)"}`);
        if (!brandTried) {
          brandTried = true;
          // A missing brand.json is legal (the design step falls back to the screenshots), so this never fails the capture.
          await captureBrand(h.page, outDir).then(
            (b) => console.log(`brand.json  ${b.colors.length} colours, ${b.fonts.map((f) => `${f.family} (${f.role})`).join(", ") || "no fonts"}, logo ${b.logo ?? "none"}, favicon ${b.favicon ?? "none"}, og:image ${b.ogImage ?? "none"}`),
            (e: Error) => {
              clearBrand(outDir);
              console.error(`brand.json not written: ${e.message.split("\n")[0]}`);
            },
          );
        }
      } catch (e) {
        failed.push(`${url.href}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    writeFileSync(join(outDir, "sources.json"), JSON.stringify({ capturedAt: new Date().toISOString(), pages, failed }, null, 2) + "\n");
    if (h.violations.length) console.log(`blocked writes (expected on a read-only capture): ${h.violations.length}`);
    console.log(`wrote ${outDir}/`);
  } finally {
    await h.close();
  }
  return { pages: pages.length, failed };
};
