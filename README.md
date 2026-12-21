# TagForge — MP3 tag editor & renamer for Android

A fast, archive-grade MP3 tagger built for large personal libraries (tested with a 12,000-track list).

## Features
- **Scan** any folder (and sub-folders) on the phone or SD card. Tags are cached, so rescans only re-read changed files.
- **Browse** grouped by album or folder, or sorted by artist / title / file / year / recently modified. Search across title, artist, album, file name, genre and status.
- **Filters**: missing artwork, album artist, year, genre, track number, title/artist; archive status; not-ID3v2.3; has ID3v1; edited this session; unreadable.
- **Edit one file** — main fields up front, **More fields** dropdown (subtitle, remixer, label, catalogue no., barcode, country, media, compilation, original year, BPM, key, ISRC, sort fields, lyrics, etc.), custom TXXX fields, and every other frame is preserved.
- **Batch edit** a selection or a whole album: fields that differ show as *mixed* and are left alone unless you type over or clear them.
- **Artwork**: shows all embedded pictures (front, back, etc. with size and dimensions). Find covers on **Cover Art Archive (MusicBrainz)**, **Apple Music**, **Deezer** and **Discogs**, or open **Google / Bing / DuckDuckGo image search**, then paste the image URL or pick a downloaded image. Optional resize before embedding. Save the cover as `cover.jpg` in the folder.
- **Online lookup**: search **MusicBrainz** or **Discogs** (or paste a release URL), see every album field with a checkbox, match files to tracks automatically (by title, track number and duration) and fix any match by hand, then apply — including MusicBrainz IDs, ISRCs and the front cover.
- **Rename / move / copy** from a token pattern, e.g. `%albumartist|artist%/{%year% - }%album%/{%disc%-}%track% - %title%`
  - `/` creates folders, `{ … }` drops a section when a field inside is empty, `%track:3%` pads, `%a|b%` falls back, `~first` gives an initial.
  - Rename in place, move into a destination folder, or **copy to a destination folder as new files** (originals untouched).
  - Full preview with duplicate/existing-file detection; optional tidy-up of folders left empty.
- **Tags from filename**: e.g. `%track% - %artist% - %title%` or `%artist%/%album%/%track% %title%`, with preview, "only fill empty fields" and Title Case.
- **Archive flags**: `ARCHIVE_STATUS` (Verified / Unverified / Needs check / Bootleg / Fan edit / Mislabelled / Duplicate / Needs editing — editable list) plus a note, stored in the file itself.
- **Batch tools**: number tracks (n/total, per disc), find & replace (plain or regex), case conversion, copy field to field, clean whitespace.
- **Undo history**: every save, lookup, rename and copy is recorded (last 40). Tag edits are undone from a backup of the original tag bytes; renames are moved back; copies are deleted.
- Writes **ID3v2.3** (UTF-16 only when needed), keeps padding so later edits are written in place, and can update / keep / strip ID3v1.
- Preview player for the open file. Two-pane layout on the unfolded Fold screen, single pane on the cover screen.

## Build the APK (no PC needed)
1. Create a new GitHub repository (e.g. `manicdolphin/tagforge`) and upload everything in this folder, keeping the folder structure (including the hidden `.github` folder).
2. GitHub Actions builds automatically on every push to `main` (or run **Actions → Build APK → Run workflow**).
3. When it finishes, open the repo's **Releases** page on your phone and download `TagForge-N.apk`. Install it (allow installs from your browser/files app if asked).
4. Open TagForge → **Grant access** → turn on *Allow access to manage all files* → back → **Choose folder**.

The APK is signed with `app/tagforge.keystore` so each new build installs as an update and keeps your cache, settings and undo history. Keep that file (and the repo private if you prefer).

## Discogs
Discogs search needs a free personal access token: discogs.com → Settings → Developers → *Generate new token*, then paste it in TagForge **Settings**. MusicBrainz, Cover Art Archive, Apple and Deezer need no account.

## Desktop testing (optional)
`node tools/dev-server.js /path/to/music` then open http://localhost:8765 — the same UI runs in a desktop browser against local files.

## Layout
- `app/src/main/assets/www/` — the app UI and tag engine (`js/id3.js` reader/writer, `js/mpeg.js` duration/bitrate, `js/core.js` patterns & matching).
- `app/src/main/java/.../` — Android host: WebView, file access (`FsServer`), writes/renames/HTTP (`NativeBridge`), tag region rewrite + backups (`Id3Io`).


## Convert to MP3

The ⇄ button converts FLAC and M4A (AAC/ALAC) to VBR MP3 (V0 by default) with LAME 3.100, built from source in `app/src/main/cpp/lame` (LGPL, see `app/src/main/cpp/lame/COPYING`). Tags and artwork are carried into ID3v2.3, and each file gets a LAME header so playback is gapless and sample-exact.
