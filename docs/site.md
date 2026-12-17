# Picoport website

The English landing page lives in [site/](../site/index.html). Its command builder runs entirely in the browser. It formats CLI arguments and an example hostname. It never contacts a relay or opens a tunnel.

## Preview

From the repository root, build the downloadable source archive with Git and Make.

```sh
make site
```

Open `site/index.html` directly. The fonts, artwork and scripts are local. For a local HTTP preview, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory site` and visit [the local page](http://127.0.0.1:8000).

Check that the demo command copies correctly, that a blank name drops `--name` and that an invalid port disables copying. The downloaded ZIP should contain an English README, the CLI and the Worker. Run `node --test tests/installer.test.mjs` to check the [installer](../site/install.sh) with simulated Cargo and rustup commands.

## GitHub Pages

The [Picoport website](https://picoport.github.io/) is published from the root of `main` in [picoport/picoport.github.io](https://github.com/picoport/picoport.github.io). The [project repository](https://github.com/picoport/picoport) contains the source files for both the tool and the website.

Run `make site` after committing the intended release. It packages the selected files from `HEAD`, so uncommitted changes and ignored local settings are excluded.

Place the **contents** of `site/` at the publishing root of the Pages repository, including `.nojekyll`, `install.sh` and `picoport-source.zip`. Copy the project’s [GPL v3 license](../LICENSE) to that root as well. The archive is generated locally and ignored in the development repository. After deployment, compare [the published installer](https://picoport.github.io/install.sh) with the tracked script. The website needs no backend, package manager or Cloudflare token.

## Assets

The illustrated coast uses the penguin from [the project banner](picoport.svg). The Latin variable font comes from [Bricolage Grotesque on Fontsource](https://fontsource.org/fonts/bricolage-grotesque) (`@fontsource-variable/bricolage-grotesque` 5.3.2). Keep its [SIL Open Font License](../site/assets/bricolage-OFL.txt) with the font.
