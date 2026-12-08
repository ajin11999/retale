# Location Studio

From the repository root, run `bun previews/location-grid/build-preview.ts`.
Open `previews/location-grid/build/Location Studio.html` in a browser to try the grid editor offline.
The exported file includes the demo map, styles, and scripts. Edits are saved in browser storage when available.

For local development, run `python3 -m http.server 8080 --bind 127.0.0.1 --directory previews/location-grid/dist`
and open [the local preview](http://127.0.0.1:8080/).
