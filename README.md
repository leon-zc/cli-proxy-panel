# cli-proxy-panel

A thin wrapper around the official [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center). It adds a black theme and a new Quota page for Claude accounts: pooled quota, a forecast chart and one row per account.

## How it works

- `upstream.json` pins the official release: version and sha256. This is the only pin.
- `build.mjs` checks that sha256 and puts `src/overlay.css` and `src/overlay.js` into the official page. No source patch, no bundler, no packages. The same input gives the same sha256 everywhere.
- The overlay draws its own Quota page over the official one. **Official view** shows the original, with its reset buttons. If the overlay fails, the original stays visible.

## Update to a new official panel

1. Run `CHROME=/path/to/chrome ./update.sh`. It takes the newest release, builds and tests offline in bubblewrap. It stops with an error when the official page changed in a way that breaks us.
2. Look at `dist/shots/`.
3. Commit and push. Then make the release, with `n` starting at 1 for each official version:
   `gh release create v<official version>-<n> dist/management.html dist/management.html.sha256 --target main --notes-file dist/management.html.sha256`
   CI repeats the build and the tests. Its sha256 must be the same as in the release.
4. Put the new release URL and sha256 in the compose file of the proxy. Nothing changes on the proxy before a person does that.

## Security rules

- The page handles the management key. The overlay reads it from the app's own requests, keeps it in memory and sends it only to the server that served the page.
- The overlay adds no network destinations. It asks the proxy for the same Claude usage read that the official panel uses.
- History is in the browser (localStorage, 30 days): opaque account id, time, percent left and reset time. No key, name or email.
- Never let a proxy follow "latest" from this repo. Always use a fixed release with its sha256.

## Limits

- History grows only while the panel is open in a browser, and each browser has its own.
- The pool counts each account as 100%, also when the plans differ in size.
- Without enough history the burn rate is the average since the window opened. The page says so.

## Licence

MIT, see `LICENSE`. The shell theme is based on `fork.scss` of [akhial's fork](https://github.com/akhial/Cli-Proxy-API-Management-Center) (MIT). The forecast idea comes from Theo Browne's dashboard; no code or logo of his is used.
