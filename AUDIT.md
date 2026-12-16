#1 | 2026-11-29 | DECISION | Natalie | Rework index.html in place as a research paper, not a separate paper.html (Claude had recommended a separate page) | AskUserQuestion answer
#2 | 2026-11-29 | DECISION | Natalie | Light cream paper theme, dark kept as toggle (Claude recommended) | AskUserQuestion answer
#3 | 2026-11-29 | DECISION | Natalie | Human-decision framing for MIT Cyborg Psychology readers (Claude recommended) | AskUserQuestion answer
#4 | 2026-11-29 | DECISION | Natalie | Interactive demos inline as numbered figures (Claude recommended) | AskUserQuestion answer
#5 | 2026-11-29 | DECISION | Claude | Kept war/negotiation switcher, moved into title block as Running example, instead of cutting it as ux review suggested; evidence units and JS depend on it | public/index.html; app.warroom.js:769
#6 | 2026-11-29 | DECISION | Claude | Cut value-prop cards and CTAs; added Related work, Limitations, References, proposed human study 5.3 labelled not yet run | public/index.html
#7 | 2026-11-29 | ACTION | Claude | Rewrote public/index.html into paper order; all element IDs kept except hero-stage (its script null-guards) | npm run check:html passes; ID diff
#8 | 2026-11-29 | ACTION | Claude | Added public/paper.css; retargeted main rule in styles.css to .nego-grid | public/paper.css; public/styles.css:306
#9 | 2026-11-29 | ACTION | Claude | Visual check 1440px light/dark and 390px on static server; live figures not verified, no node_modules after laptop reset | Chrome screenshots
