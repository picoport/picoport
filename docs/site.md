# Picoport website

The English landing page lives in [site/](../site/index.html). Its command builder runs entirely in the browser. It formats CLI arguments and an example hostname. It never contacts a relay or opens a tunnel.

## Preview

From the repository root, build the downloadable source archive with Git and Make.

```sh
make site
```

Open `site/index.html` directly. The fonts, artwork and scripts are local. For a local HTTP preview, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory site` and visit [the local page](http://127.0.0.1:8000).

Check that the demo command copies correctly, that a blank name drops `--name` and that an invalid port disables copying. The downloaded ZIP should contain an English README, the CLI and the Worker. Run `node --test tests/installer.test.mjs` to check the [installer](../site/install.sh) with simulated Cargo and rustup commands.

## Agent onboarding

Both **Onboard your agent to Picoport** buttons copy the text in the prompt preview. The [raw setup guide](https://raw.githubusercontent.com/picoport/picoport/main/agent-setup/prompt.md) lives in [agent-setup/prompt.md](../agent-setup/prompt.md). The installable [skill](../skills/picoport/SKILL.md) lives in `skills/picoport/`. Keep both paths in the source archive.

Run `npx skills add . --list` from the repository root to verify discovery without installing the skill. Check both buttons with clipboard access allowed and blocked. When copying is unavailable, the prompt should be visible and selected. Verify the raw guide and skill on the main branch before publishing the site.

## Search and link previews

The static head in [index.html](../site/index.html) contains the search description, canonical URL, WebSite data, Open Graph tags and X card. The [1200 × 630 PNG](../site/assets/picoport-social.png) uses the site's font and the still frame of the flying penguin. The [card layout](social-card.html) stays outside the published site.

To refresh the image, run these commands from the repository root with Node.js and npm. The PNG is checked in, so publishing does not require Playwright.

```sh
npx playwright install chromium
npx playwright screenshot --viewport-size=1200,630 docs/social-card.html site/assets/picoport-social.png
node --test tests/site.test.mjs
```

Check the image at thumbnail size. If the design changes, update both image descriptions in the HTML. After publishing, verify that the [public image](https://picoport.github.io/assets/picoport-social.png) loads directly. The [Meta Sharing Debugger](https://developers.facebook.com/tools/debug/) can refresh an older preview for `https://picoport.github.io/`.

## Browser and home screen icons

The browser icons, Apple touch icon and [web app manifest](../site/site.webmanifest) use the same [penguin mark](../site/assets/mark.svg). After changing the mark, regenerate the committed files from the repository root with ImageMagick 7 and Node.js. The optional generator loads Sharp from a local tools directory ignored by Git.

```sh
npm install --prefix tmp/icon-tools --no-save sharp
NODE_PATH="$PWD/tmp/icon-tools/node_modules" node docs/render-icons.cjs
node --test tests/site.test.mjs
```

In the manifest, keep the maskable icon's extra padding so the scarf stays visible on circular launchers. The manifest describes a shortcut to the website. Opening a tunnel still requires the CLI.

## GitHub Pages

The [Picoport website](https://picoport.github.io/) is published from the root of `main` in [picoport/picoport.github.io](https://github.com/picoport/picoport.github.io). The [project repository](https://github.com/picoport/picoport) contains the source files for both the tool and the website.

Run `make site` after committing the intended release. It packages the selected files from `HEAD`, so uncommitted changes and ignored local settings are excluded.

Place the **contents** of `site/` at the publishing root of the Pages repository, including `.nojekyll`, `install.sh` and `picoport-source.zip`. Copy the project’s [GPL v3 license](../LICENSE) to that root as well. The archive is generated locally and ignored in the development repository. After deployment, compare [the published installer](https://picoport.github.io/install.sh) with the tracked script. The website needs no backend, package manager or Cloudflare token.

## Assets

The illustrated coast uses the penguin from [the project banner](picoport.svg). The Latin variable font comes from [Bricolage Grotesque on Fontsource](https://fontsource.org/fonts/bricolage-grotesque) (`@fontsource-variable/bricolage-grotesque` 5.3.2). Keep its [SIL Open Font License](../site/assets/bricolage-OFL.txt) with the font.
