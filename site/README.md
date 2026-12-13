# leasyd.com website

Static pages for the public website (the app is app.leasyd.com). Hosted by `obs-site`
(`infra/site.yaml`: S3 + CloudFront at www.leasyd.com); deploy with `infra/deploy-site.sh`.

- `index.html`: the landing page, to the design system in `DESIGN.md` (dark-first, one silver-grey accent,
  hairline borders, Inter + JetBrains Mono): a centred hero (headline, CTAs, the install command with Copy,
  a flow diagram of what Leasyd takes in and gives back, a light services overview), the works-with band,
  text-and-preview sections (AI SRE, tracing, uptime, profiling), a card grid, pricing and a closing banner.
  The product previews are HTML with illustrative data, not screenshots. Its styles are in `landing.css`
  (the design tokens at its top); `site.js` adds the nav's hairline on scroll and the Copy button.
  `site.css` and `img/` serve the other pages.
- `pricing.html` (+ `pricing.js`, the estimator): served at /pricing. Prices must match
  `services/web/src/pricing.ts` (the in-app Usage & Cost page).
- `docs.html` (/docs): the product documentation.
- `terms.html` (/terms) and `privacy.html` (/privacy): Terms of Service and Privacy Policy. DRAFTS: the
  [bracketed] items (legal entity, address, jurisdiction...) must be completed, and a lawyer should
  review both, before launch.
- `404.html`: any missing page.


DNS: www.leasyd.com is delegated to its Route 53 zone (4 NS records at GoDaddy); the bare
leasyd.com is forwarded to https://www.leasyd.com by GoDaddy, so email (MX) is untouched.
