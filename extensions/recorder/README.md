# Leasyd Recorder (Chrome extension)

Records a journey through a customer's site and turns it into a Leasyd browser check. In the check
editor (Synthetics > New check > Browser), **Record your journey** asks the extension to open the site
in an **incognito window** (a clean start: no cookies or saved logins). The customer clicks through;
each click, field filled, option chosen and Enter/Escape becomes a step. Text checks come from the
recording bar's **Check text** button (on selected text) or the right-click menu. **Stop** (or closing
the window, or the toolbar icon) sends the steps back to the editor tab that asked.

| File | Runs | Does |
|---|---|---|
| `bridge.js` | on app.leasyd.com (and localhost, for development) | carries `start` / `ready` / `result` messages between the editor and the extension |
| `background.js` | service worker | opens the window, injects `record.js` into that window's pages only, keeps the events (`chrome.storage.session`), sends them back on Stop |
| `record.js` | only in the recording window's pages | names elements the way the runner (Playwright) finds them and reports events |

Element names, in order of preference: a test id (`data-testid`, `data-test`, `data-cy`, `data-qa`), a
stable `id`, a field's `name`, role and visible name (`role=button[name="Sign in"i]`), placeholder /
aria-label / title / alt, exact text, then a CSS path. Ids and names that look generated (long digit
runs, hashes, framework prefixes) are skipped. Each pick must match exactly one element, as the runner's
strict clicks require.

Privacy: nothing is recorded outside the recording window. **What is typed into password fields is
never read**: the step types `{password}`, a secret the user fills in the editor. Other typed text is
recorded as typed. The events go only to the Leasyd tab that started the recording; the extension sends
nothing anywhere else. A recording stops on its own after 10 minutes.

Incognito needs the user's permission once: `chrome://extensions` > Leasyd Recorder > Details >
**Allow in Incognito**. Until then the editor says so and offers a normal window instead.

## Install (until it is in the Chrome Web Store)

The app serves it at `https://app.leasyd.com/install/leasyd-recorder.zip` (`infra/deploy-phaseW1.sh`
runs `pack.py`). Unzip, `chrome://extensions`, Developer mode, **Load unpacked**, choose the folder.
For the Chrome Web Store: `python3 pack.py leasyd-recorder.zip` and upload that zip.

## Test

`node test/e2e.mjs` (with `PYTHON=` a Python that has `playwright` of the same version as Node's, plus
`boto3`, `protobuf` and `opentelemetry-proto` for the runner's imports). It loads the extension into a
real Chromium, records a login journey on a local shop (password, option, checkbox, a text check),
converts it with `services/web/src/lib/recorder.ts`, and runs it with `services/synthetics/browser.py`,
the runner Leasyd uses; then does the same for a Playwright script. Not covered by the test: recording
in incognito (automation can't grant the incognito permission) and the right-click menu.
