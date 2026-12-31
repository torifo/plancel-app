import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1.0.19";
import { fillBaseUrl, loadPwaAssets, servePwaAsset } from "../pwa.ts";

Deno.test("PWA manifest has standalone display and installable icons", async () => {
  const assets = await loadPwaAssets();
  const response = servePwaAsset("/manifest.webmanifest", assets);
  if (response === null) throw new Error("manifest response missing");

  assertEquals(response.headers.get("content-type"), "application/manifest+json; charset=utf-8");
  assertEquals(response.headers.get("cache-control"), "no-cache");
  const manifest = JSON.parse(await response.text());
  assertEquals(manifest.display, "standalone");
  assertEquals(manifest.start_url, "/");
  assertEquals(manifest.icons.map((icon: { sizes: string }) => icon.sizes), [
    "192x192",
    "512x512",
    "512x512",
  ]);
  assertEquals(manifest.icons[2].purpose, "maskable");
});

Deno.test("service worker is always revalidated and supports explicit update activation", async () => {
  const assets = await loadPwaAssets();
  const response = servePwaAsset("/sw.js", assets);
  if (response === null) throw new Error("service worker response missing");

  assertEquals(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
  assertEquals(response.headers.get("service-worker-allowed"), "/");
  const script = await response.text();
  assertStringIncludes(script, "SKIP_WAITING");
  assertStringIncludes(script, 'pathname.startsWith("/api/")');
  assertStringIncludes(script, 'pathname === "/healthz"');
  assertStringIncludes(script, "if (response.ok)");
  assertStringIncludes(script, 'caches.match("/")');
});

Deno.test("PWA icons are served as cacheable PNGs and unknown paths fall through", async () => {
  const assets = await loadPwaAssets();
  const icon = servePwaAsset("/icons/icon-192.png", assets);
  if (icon === null) throw new Error("icon response missing");

  assertEquals(icon.headers.get("content-type"), "image/png");
  assertEquals(icon.headers.get("cache-control"), "public, max-age=86400");
  assertEquals((await icon.arrayBuffer()).byteLength > 0, true);
  assertEquals(servePwaAsset("/not-a-pwa-asset", assets), null);
  // iPhone uses this one: full-bleed, since iOS rounds the corners itself.
  const apple = servePwaAsset("/icons/apple-touch-icon.png", assets);
  assertEquals(apple?.headers.get("content-type"), "image/png");
  const html = await Deno.readTextFile(new URL("../../../web/index.html", import.meta.url));
  assertStringIncludes(
    html,
    'rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png',
  );
});

Deno.test("a link to the app shows a picture and says what the app is", async () => {
  const html = await Deno.readTextFile(new URL("../../../web/index.html", import.meta.url));
  const meta = (name: string) =>
    html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)">`))?.[1];
  // Crawlers want absolute addresses: fillBaseUrl writes the public one in.
  assertEquals(meta("og:url"), "__BASE_URL__/");
  assertEquals(meta("og:image"), "__BASE_URL__/ogp.png");
  const served = fillBaseUrl(html, "https://app.test");
  assertStringIncludes(served, '"https://app.test/ogp.png"');
  assertStringIncludes(served, '<link rel="canonical" href="https://app.test/">');
  assertEquals(fillBaseUrl(html, undefined).includes("__BASE_URL__"), false);

  const picture = servePwaAsset("/ogp.png", await loadPwaAssets());
  if (picture === null) throw new Error("picture response missing");
  assertEquals(picture.headers.get("content-type"), "image/png");
  const ihdr = new DataView(await picture.arrayBuffer(), 16, 8);
  assertEquals([ihdr.getUint32(0), ihdr.getUint32(4)], [1200, 630]);
  assertEquals([meta("og:image:width"), meta("og:image:height")], ["1200", "630"]);
  assertEquals(meta("twitter:card"), "summary_large_image");
  assertEquals(meta("og:description"), meta("description"));
});

Deno.test("web shell exposes install/update controls and registers the service worker", async () => {
  const html = await Deno.readTextFile(new URL("../../../web/index.html", import.meta.url));
  assertStringIncludes(html, 'rel="manifest" href="/manifest.webmanifest"');
  assertStringIncludes(html, 'id="pwaInstallBtn"');
  assertStringIncludes(html, 'id="pwaUpdateBtn"');
  assertStringIncludes(html, 'navigator.serviceWorker.register("/sw.js"');
  assertStringIncludes(html, 'waiting.postMessage({ type: "SKIP_WAITING" })');
  assertStringIncludes(html, "grid-template-columns: repeat(5, minmax(0, 1fr))");
  // Bottom-nav item #2 (renamed 2026-07-28): the visible label is 終了 alone —
  // the count beside it was dropped on 2026-11-13 (owner: 「下の終了のところに
  // 数字いらない」); the count stays in the accessible name below. The previous
  // version of this assertion froze the English placeholder 「Over」 through
  // review, so its absence is asserted too.
  assertStringIncludes(html, ">終了<");
  assertEquals(html.includes('id="bnDoneCount"'), false);
  assertEquals(html.includes(">Over<"), false);
  // The accessible name is applied in render() (`aria-label` = 終了した予約 N件 /
  // 終了した予約はまだありません), not as a static attribute, so it is pinned by its
  // wording: a screen reader must hear the same word the button shows.
  assertStringIncludes(html, "終了した予約");
  assertStringIncludes(html, 'googleLink.style.display = ME.google ? "none" : "inline"');
  assertStringIncludes(html, "✅ Google アカウント連携済み。Google でログインできます。");
});
