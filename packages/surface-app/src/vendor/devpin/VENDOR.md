# DevPin (vendored)

Source: the DevPin design system, claude.ai artifact `e820a129-c018-47a8-ae33-06009e90e148`, version `1795700629-6630`, read 2026-12-11.

Copied as-is, unedited:

- `README.md`: the design system's rules.
- `components/bundle.css`: every component's CSS, `dp-` prefix.
- `tokens.css`: the artifact's `tokens.json` written out as CSS custom properties, with the two `@font-face` rules below. Its first-line comment names the generator that wrote it; that generator is not part of this repository.

Fonts: DevPin specifies Geist and Geist Mono from Google Fonts. The surface's CSP allows only its own origin, so the fonts are self-hosted from the `geist` npm package 1.10.0 (Vercel, SIL OFL 1.1, see `fonts/OFL-Geist.txt`): `fonts/Geist-Variable.woff2` and `fonts/GeistMono-Variable.woff2`. The Figtree and JetBrains Mono files the artifact's README mentions are not vendored; that README says they are no longer used.

Do not edit these files. Surface-specific CSS lives in `../mock.css` for the mock-ups and in `packages/surface-app/src/app.css` for the app.
