# leasyd.com website

Static pages for the public website (the app is app.leasyd.com). Hosted by `obs-site`
(`infra/site.yaml`: S3 + CloudFront at www.leasyd.com); deploy with `infra/deploy-site.sh`.

- `index.html`: the landing page (dark, midnight slate): a centred hero over a wide product frame with pill
  tabs, the works-with strip, the cost panel, a bento grid per product (`top`: one wide card over two;
  `split`: a large card beside a smaller one) and a closing banner. Card screenshots show at their own size
  from the top left; `style="--x:..px"` on an image crops the app's sidebar off its left. `site.js` runs the
  tabs, the typing MCP card and, on the docs, the code blocks' Copy buttons and the active contents link. `site.css` holds every page's styles; shared colours, edges and shadows are variables at its top. `img/shot-*.webp` (hero),
  `img/card-*.webp` (cards) are screenshots of the app (dark theme, mock data, 1.5x). `img/ai-sre.webm` is the
  Leasyd AI card's clip: the app in mock mode (`npm run mock`) recorded with Playwright, an outage from
  the Leasyd AI page (live insights showing the error) to the answer, 650x560, ~21 s, no sound;
  `img/ai-sre-poster.png` is its last frame (shown with reduced motion).
- `pricing.html` (+ `pricing.js`, the estimator): served at /pricing. Prices must match
  `services/web/src/pricing.ts` (the in-app Usage & Cost page).
- `docs.html` (/docs): the product documentation.
- `terms.html` (/terms) and `privacy.html` (/privacy): Terms of Service and Privacy Policy. DRAFTS: the
  [bracketed] items (legal entity, address, jurisdiction...) must be completed, and a lawyer should
  review both, before launch.
- `404.html`: any missing page.


DNS: www.leasyd.com is delegated to its Route 53 zone (4 NS records at GoDaddy); the bare
leasyd.com is forwarded to https://www.leasyd.com by GoDaddy, so email (MX) is untouched.
