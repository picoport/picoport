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
  for (const prefix of ["og", "twitter"]) {
    assert.equal(meta(prefix + ":title"), title);
    assert.equal(meta(prefix + ":description"), meta("description"));
  }
});

test("both previews use the published PNG at its actual dimensions", () => {
  const url = new URL(meta("og:image"));
  assert.equal(url.origin + "/", home);
  assert.equal(meta("twitter:image"), url.href);
  assert.equal(meta("twitter:image:alt"), meta("og:image:alt"));
  assert.equal(meta("og:image:type"), "image/png");
  const png = readFileSync(new URL("." + url.pathname, site));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), Number(meta("og:image:width")));
  assert.equal(png.readUInt32BE(20), Number(meta("og:image:height")));
});
