import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const site = new URL("../site/", import.meta.url);
const head = readFileSync(new URL("index.html", site), "utf8").split(
  "</head>",
)[0];
const home = "https://picoport.github.io/";
const tags = head.match(/<meta\s+[^>]*>/g);

function meta(key) {
  const attr = key.startsWith("og:") ? "property" : "name";
  const matches = tags.filter((tag) => tag.includes(`${attr}="${key}"`));
  assert.equal(matches.length, 1, `Expected one ${key} tag`);
  const content = matches[0].match(/content="([^"]+)"/)?.[1];
  assert.ok(content, `Missing ${key} content`);
  return content;
}

test("the static search and social previews describe the canonical homepage", () => {
  const title = head.match(/<title>(.+)<\/title>/)?.[1];
  const website = JSON.parse(
    head.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1],
  );
  assert.equal(website["@type"], "WebSite");
  assert.equal(website.name, meta("og:site_name"));
  assert.equal(website.url, home);
  assert.equal(website.image, meta("og:image"));
  assert.ok(head.includes(`rel="canonical" href="${home}"`));
  assert.equal(meta("og:url"), home);
  assert.equal(meta("og:type"), "website");
  assert.equal(meta("twitter:card"), "summary_large_image");
  assert.equal(meta("twitter:site"), "@theLazyLuigi");
  for (const prefix of ["og", "twitter"]) {
    assert.equal(meta(prefix + ":title"), title);
    assert.equal(meta(prefix + ":description"), meta("description"));
  }
});

function checkPng(path, width, height) {
  const png = readFileSync(new URL(path, site));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), width, path);
  assert.equal(png.readUInt32BE(20), height, path);
}

test("both previews use the published PNG at its actual dimensions", () => {
  const url = new URL(meta("og:image"));
  assert.equal(url.origin + "/", home);
  assert.equal(meta("twitter:image"), url.href);
  assert.equal(meta("twitter:image:alt"), meta("og:image:alt"));
  assert.equal(meta("og:image:type"), "image/png");
  checkPng(
    "." + url.pathname,
    Number(meta("og:image:width")),
    Number(meta("og:image:height")),
  );
});

function link(rel, size) {
  const tag = head
    .match(/<link\s+[^>]*>/g)
    .find(
      (tag) =>
        tag.includes(`rel="${rel}"`) &&
        (!size || tag.includes(`sizes="${size}"`)),
    );
  assert.ok(tag, `Missing ${rel} ${size || ""}`);
  return tag.match(/href="([^"]+)"/)[1];
}

test("browser and iOS icons have the declared sizes", () => {
  checkPng(link("icon", "32x32"), 32, 32);
  checkPng(link("icon", "96x96"), 96, 96);
  checkPng(link("apple-touch-icon", "180x180"), 180, 180);
  const ico = readFileSync(new URL("favicon.ico", site));
  assert.equal(ico.readUInt32LE(0), 0x00010000);
  const sizes = Array.from(
    { length: ico.readUInt16LE(4) },
    (_, i) => `${ico[6 + i * 16]}x${ico[7 + i * 16]}`,
  );
  assert.equal(link("icon", sizes.sort().join(" ")), "favicon.ico");
});

test("the web app manifest launches Picoport and references real launcher icons", () => {
  const path = link("manifest");
  const manifest = JSON.parse(readFileSync(new URL(path, site), "utf8"));
  assert.equal(manifest.name, meta("og:site_name"));
  assert.equal(manifest.theme_color, meta("theme-color"));
  assert.equal(new URL(manifest.start_url, new URL(path, home)).href, home);
  for (const size of ["192x192", "512x512"]) {
    assert.ok(manifest.icons.some((i) => i.sizes === size && !i.purpose));
  }
  assert.ok(manifest.icons.some((i) => i.purpose === "maskable"));
  for (const icon of manifest.icons) {
    assert.equal(icon.type, "image/png");
    checkPng(icon.src, ...icon.sizes.split("x").map(Number));
  }
});
