# Fonts

Served by the server itself; the web UI makes no requests to font CDNs.

- `Inter.woff2` — Inter 4.1 (https://github.com/rsms/inter/releases/tag/v4.1), `InterVariable.ttf`.
- `JetBrainsMono.woff2` — JetBrains Mono 2.304 (https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304),
  `fonts/variable/JetBrainsMono[wght].ttf`.

Both are under the SIL Open Font License 1.1 (`*-LICENSE.txt`). They were cut down with fontTools to the weights
400–700 (Inter at optical size 14) and to Latin, Cyrillic, punctuation, currency, arrows and math signs:

```sh
fonttools varLib.instancer InterVariable.ttf wght=400:700 opsz=14 -o inter.ttf
fonttools varLib.instancer 'JetBrainsMono[wght].ttf' wght=400:700 -o mono.ttf
U="U+0000-024F,U+0400-04FF,U+2000-206F,U+20A0-20CF,U+2100-214F,U+2190-21FF,U+2200-22FF,U+25A0-25FF"
pyftsubset inter.ttf --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=Inter.woff2
pyftsubset mono.ttf --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=JetBrainsMono.woff2
```
