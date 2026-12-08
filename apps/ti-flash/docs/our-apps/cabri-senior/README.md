# Cabri Senior — Our Apps bundle

Drop-in folder for `apps/ti-flash/docs/our-apps/cabri-senior/`, in the same shape as
`netchat/`, `radical/` and `unlocker/`: the calculator files, an icon and a
`manifest.json` listing what gets sent.

| file | what it is |
| --- | --- |
| `clibs.8xg` | libload libraries (GraphX / fileioc / etc.) — required, the program fails at launch without them |
| `CABRISR.8xp` | Cabri Senior itself (notes save to AppVars `CBNOT1`–`CBNOT4`, drawings to `CBART1`–`CBART4`) |
| `icon.svg` | 80×80 card icon |
| `manifest.json` | send order and queue labels |

No shell is shipped in this bundle: the arTIfiCE jailbreak and Cesium already
arrive through the site's own "Calculator OS version" step, and Cabri Senior is
just a program that runs from there — `APPS` → Cesium → `CABRISR`, or the stock
arTIfiCE `prgm` picker on OS 5.5–5.8.4. Sending a second shell with every app
would install a second hook for no reason.

## What the Our Apps grid needs from this folder

The grid is built by `initOurApps()` in the inline script at the bottom of
`apps/ti-flash/docs/index.html` from a hard-coded `OUR_APPS` array — nothing
scans `our-apps/` automatically (`src/index.js` has no `our-apps` entry, its
arrays are `BUILTIN_FILES` and `GAME_CATEGORIES` only). A card needs:

* an entry in `OUR_APPS` with `dir`, `name`, `icon`, `desc`, `model`, `installedMsg`;
* `<dir>/<icon>` to exist — the card sets `img.src = 'our-apps/<dir>/<icon>'`;
* `<dir>/manifest.json` returning a JSON array of `{ "file", "label" }`, each
  `file` present next to it — the card fetches it with `?v=8` and sends the files
  in order through `window.tiFlash.addFileFromPath`;
* `model: 'ce'`, which is what the "TI-84 Plus CE" tab filters on (`ce` and
  `both` cards survive that tab, `plus`/`python` are hidden).

`apps/ti-flash/docs/index.html` in this workspace is upstream `main` plus exactly
that entry (8 added lines, nothing else touched), so copy both it and this folder
in. If that page has moved on since, paste the entry into `OUR_APPS` yourself,
after the `unlocker` one:

```js
{
  dir: 'cabri-senior',
  name: 'Cabri Senior',
  icon: 'icon.svg',
  desc: 'A Cabri fan app for the TI-84 Plus CE: CabriJr launcher, a Cabri Beta drawing page with turbo cursor and an 8x8 pixel editor (16 presets plus all 256 colours), nine games including snake, tic tac toe and rock-paper-scissors (both with a two-player mode), a ten second GTA 6 joke, a cute GTA -5 text heist, a phone-keypad notepad, pixel art up to 48x24 with zoom, a stopwatch and a lucky picker. Notes and drawings save to four slots each as AppVars.',
  model: 'ce',
  installedMsg: 'Cabri Senior installed \u2713'
}
```

If the card still sends the old contents after a deploy, bump `APP_VERSION` at
the top of that script (it is `10` today). Both the `manifest.json` fetch and
every file URL carry it, so a browser holding a cached `CABRISR.8xp` has to
fetch the new one.

## On the calculator after sending

1. Run the `clibs` installer (it ships inside `clibs.8xg`): `prgm`, pick it, `ENTER`.
2. `APPS` → Cesium → `CABRISR` (or `prgm` → `CABRISR` from the arTIfiCE picker).
3. `CLEAR` exits the app on every screen.

## Notes

- The program is built `ARCHIVED=NO`; keep it that way, arTIfiCE shells cannot
  start an archived program from `prgm`.
- OS 5.8.5 needs arTIfiCE v3 (AsmHook2) — the site's jailbreak step already
  offers it and the program is unchanged.
- Source and build live in `cabrisr-ce/` (CEdev project; `sh build.sh` produces
  `CABRISR.8xp` and the `.8ek` app variant).
