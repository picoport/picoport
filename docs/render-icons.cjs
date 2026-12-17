// Optional release tool. The site serves the checked-in icons directly.
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const sharp = require("sharp");

const site = join(__dirname, "../site");
const paper = "#fff9ee";

async function render(file, size, inset = 0) {
  const image = sharp(join(site, "assets/mark.svg"), { density: 1440 }).resize(
    size - 2 * inset,
  );
  if (inset) {
    image.flatten({ background: paper }).extend({
      top: inset,
      bottom: inset,
      left: inset,
      right: inset,
      background: paper,
    });
  }
  await image.png().toFile(join(site, file));
}

async function main() {
  await render("favicon-32x32.png", 32);
  await render("favicon-96x96.png", 96);
  execFileSync(
    "magick",
    [
      "favicon-96x96.png",
      "-define",
      "icon:auto-resize=48,32,16",
      "favicon.ico",
    ],
    { cwd: site },
  );
  await render("apple-touch-icon.png", 180, 14);
  await render("icon-192.png", 192, 16);
  await render("icon-512.png", 512, 42);
  // Keep the scarf tip inside the central 80% safe circle on masked launchers.
  await render("icon-maskable-512.png", 512, 96);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
