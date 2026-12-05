# Mashhad — the phone app

Mostafa's screenwriting app, served by GitHub Pages at https://mostafaels07.github.io/mashhad/
and installed on his Android phone from Chrome ("Install app"). His screenplays are NOT here:
they live in the private repo `mostafaels07/mashhad-scripts` (see its CLAUDE.md for editing scripts).

## Files

- `index.html` — the app. It is the code of the claude.ai artifact «مشهد — Mashhad»
  (slug d41cc473-5316-48f8-809c-d1759f68f855, version 1796444899-12a8, 5 Dec 2026) with only these
  additions: theme-color, manifest, icon links and `<script src="gh.js">` in `<head>`, and the
  service-worker registration before `</body>`.
- `gh.js` — storage bridge. Gives the app the same `window.claude.use('db'|'user')` interface it had
  on claude.ai, backed by the GitHub API (scripts → `scripts/<id>.json`, versions →
  `versions/<sid>_<at>.json`). Saves go to an on-phone outbox first, then upload at most every 10 s
  per script; changes made in the repo show on the phone within ~20 s. Also: the connect sheet
  (tap the cloud status line on the home screen) and `.json` backup import via the app's Import button.
- `sw.js` — offline support (network first for the app's own files).
- `manifest.webmanifest`, `icons/`.

## Rules (his, and firm)

1. **Read the live version first.** `git pull` and edit the files as they are now; never from an older copy.
2. **Change only what he asks.** Nothing else in the app's look or behaviour moves. In particular keep the
   top bar that slides away on scroll exactly as it is, and the bottom element bar
   (scene/action/character/dialogue…) where it is.
3. The GitHub token lives only on his phone (localStorage). Never put a token in this repo.
4. After pushing, Pages redeploys in about a minute; he gets the new version the next time he opens the app.
