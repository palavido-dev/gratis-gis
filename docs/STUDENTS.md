# Students and new contributors: start here

Hi. I'm Matt, I've worked in GIS for about 30 years, and I built
GratisGIS because I wanted a GIS portal that a small team, a class, or
a curious person could run on their own hardware. It is open source
(AGPL-3.0-or-later) and still young, which is exactly why a fresh pair
of eyes helps.

You do not need to be a developer. If you are a GIS student who has
used ArcGIS or QGIS and can tell me "this was confusing" or "this word
means something different in my field," that is a real contribution.

## 1. Try it in five minutes

Open the public demo at [demo.gratisgis.org](https://demo.gratisgis.org).
The test accounts are listed on the sign-in page. The demo resets every day, so
you can click anything without worrying about breaking it.

Some things to poke at:

- Open the "Randolph County explorer" map and turn layers on and off.
- Open a data layer and look at its attribute table.
- Open the field app at demo.gratisgis.org/field on your phone. It is a web app that works in
  the browser.
- Build a small map of your own from a CSV (see
  [Uploading a CSV](../apps/portal-web/content/help/getting-started/uploading-csv.md)).

While you do this, keep a note of anything that confused you or felt
slow. Those notes are valuable (see "Giving feedback" below).

## 2. Run it on your own computer

If you want to change code or docs and see the result, follow
[SETUP.md](./SETUP.md). It covers macOS, Linux, and Windows with WSL2,
and ends with a running portal and three test users. You will need
Docker, Node 24.9 or newer, pnpm, and git.

For documentation-only changes you do not need any of that. Edit the
Markdown file on GitHub, or clone the repo and edit it in any text
editor.

If you hit a snag in SETUP.md, that is a good first contribution too.
Tell me which step failed and what your machine is.

## 3. Find something to work on

- Browse the issues labeled
  [good first issue](https://github.com/palavido-dev/gratis-gis/labels/good%20first%20issue).
  They say where to look and what "done" means, and I add more as
  people show up.
- Comment on the issue to say you are starting, so two people do not
  do the same work. If you go quiet for a couple of weeks, someone else
  may pick it up, and that is fine.
- Not sure an idea fits? Open a
  [Discussion](https://github.com/palavido-dev/gratis-gis/discussions)
  and ask first.

Good places for first-time contributors:

| Area | Where it lives | Skills needed |
| --- | --- | --- |
| Translations | `apps/portal-web/src/lib/i18n/messages/` and [CONTRIBUTING-TRANSLATIONS.md](../CONTRIBUTING-TRANSLATIONS.md) | Native or fluent speaker, no coding |
| Help pages | `apps/portal-web/content/help/` | Clear writing, a screenshot tool |
| Testing and bug reports | Demo, field app, QGIS plugin | Curiosity |
| Small UI fixes | `apps/portal-web/src/` | Basic TypeScript and React |
| QGIS plugin | [gratis-gis-qgis](https://github.com/palavido-dev/gratis-gis-qgis) | QGIS user, some Python |

## 4. Open a pull request

The short version of [CONTRIBUTING.md](../CONTRIBUTING.md):

1. Fork the repo and make a branch (`fix/short-name` for fixes and
   docs, `feat/short-name` for new features).
2. Make the change. If you changed something a person can see, update
   the matching help page. If the help page names a button or dialog,
   include a screenshot ([help-screenshots.md](./help-screenshots.md)).
3. Use a plain commit message such as `docs: fix typo in setup guide`.
4. Open the pull request and say what you changed and why. If AI helped
   you write it, say so in the description. You still own the change.
5. CI runs lint, typecheck, tests, and a build. I review everything
   myself, and I will answer as soon as I can.

Writing style, since it comes up in reviews: plain, direct sentences,
and no em dashes.

By contributing you agree your work is licensed under the same AGPL
terms as the rest of the project. You only need to sign a CLA if your
change touches [protected paths](../CONTRIBUTING.md#licensing).

## 5. Giving feedback without writing any code

Open an [issue](https://github.com/palavido-dev/gratis-gis/issues/new/choose)
and tell me:

- What you were trying to do.
- What you expected, and what happened instead.
- Your browser or phone, if it matters.

A screenshot helps. "I did not understand this label" is a perfectly
good bug report. I would much rather hear about a rough edge than have
you quietly give up on it.

## 6. Asking questions

Use [GitHub Discussions](https://github.com/palavido-dev/gratis-gis/discussions)
for questions, ideas, and "is this the right approach?" Use issues for
specific bugs and tasks. No question is too basic.

If you are using GratisGIS for a class project, a thesis, or a campus
GIS club, I would like to hear about it.

Have fun with it.
