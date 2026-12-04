---
name: pult
description: Pult is a local review desk for images and videos (draw right on the frames, comment on a frame, approve, team review). Use it whenever you create or edit images or videos for the user to review, when the user says "send it to Pult", "put it on Pult", "show me on Pult" (Czech: „pošli to na Pult“, „dej to na pult“), when they say "check Pult", "check the reviews", "what did I draw" (Czech: „koukni na Pult“, „koukni na revize“), or ask about their notes. Also for updating Pult ("update Pult", Czech: „aktualizuj Pult“), questions about Pult settings, team sharing or problems with Pult.
---

# Pult

Pult runs on this computer as a service: **{{URL}}**. It is controlled with the command:

```
{{PULT}}
```

(in a new terminal plain `pult` works). Library with batches and reviews: `{{LIBRARY}}`.

Talk to the user in their language. Pult's own output (revize.md, labels) is partly in Czech: "revize" = review, "dávka" = batch, "položka" = item.

## Send to Pult

```
pult add -t "Short clear title" file1.png video.mp4 folder/
```

- Images (jpg, png, webp, gif, avif, heic, tif…) and videos (mp4, mov, webm, mkv…). A folder = all supported files in it.
- Videos whose sound you mixed go with their stems (`--stem`, see Audio stems below).
- File order = item numbers #01, #02… Put them in the order the user should see them (variants v1, v2, v3…).
- Originals stay where they are (`--copy` copies them into the library). Pult makes a light preview for smooth playback.
- `--to BATCH_ID` adds files to an existing batch. `--wait` waits until previews are ready.
- Output is JSON (batch id, address). Tell the user the batch title and item count so they know what to look for.
- Only outputs to review or approve belong on Pult (drafts, versions, renders). No study material, references or helper frames.
- One batch = one thing to review (variants of one banner, versions of one video). Do not mix unrelated things.

## Name every variant (`--name`, `pult name`)

When a batch has more than one item (variants, versions), give each one a short name. Pult shows it under the thumbnail and above the player instead of the file name, and the review comes back with it, so the user can tell the variants apart and refer to them.

```
pult add -t "Intro zoom" --name "Fast zoom" --name "Slow zoom with ramp" --name "No zoom" a.mp4 b.mp4 c.mp4
pult add -t "Intro zoom" --name "2: Slow zoom with ramp" a.mp4 b.mp4   # by item number
pult name BATCH_ID -i 2 "New name"     # rename later (empty text deletes it)
```

- Names without a number go to the files in order. Two to five words: what makes this variant different, not the batch title again.
- A single item needs no name.

## Audio stems: send them by default (`--stem`, `pult stems`)

**Whenever you mix a video's sound from two or more sources (voice, music, sound effects…), send the stems with it. This is the default, do not wait to be asked.** Pult then shows a **Stem mix** button: the reviewer moves a slider per stem while the video plays, and the review comes back with the changes in dB, for example "hudba −4 dB, efekty +2 dB" (0 dB = as you sent it, for the whole item).

```
pult add -t "Reel v3" --stem "dialog=dialog.wav" --stem "music=music.wav" --stem "sfx=sfx.wav" reel.mp4
pult add -t "Reel v3" --stem "2:music=music_b.wav" a.mp4 b.mp4     # stem of item #02
pult stems BATCH_ID -i 1 music=music_v2.wav                         # add or replace later (music= deletes it)
```

- Each stem is a full-length audio file (wav, mp3, m4a, flac…) that starts at 0:00 of the video and together with the others makes the mix in the video. Two to five stems, short names (dialog, music, sfx, voice).
- Without a number the stems go to the first video in that `pult add`.
- Export the stems from the same project or script that renders the video, with the same levels, fades and ducking, so that together they sound like the video.
- Skip them only when there is nothing to split: a silent video, a single audio source, or a finished mix you got as one file (do not separate it artificially unless asked).
- When you send a new version of the video, send its stems again.
- Apply the dB changes from the review to the stem levels and render again.

## Your note in Pult (`-m`, `--item-note`, `pult note`)

Write what matters for the review straight into Pult: the user sees it at the top of the Notes panel for the batch and the open item, without switching to the chat.

```
pult add -t "Intro v10" -m "Hook shortened to 2.5 s, captions moved up." --item-note "2: Different music here, compare with #01." a.mp4 b.mp4
pult note BATCH_ID "new text"          # note for the whole batch (empty text deletes it)
pult note BATCH_ID -i 2 "new text"     # for item #02
```

- Pult shows the note as Markdown, so structure it: `**bold**` for the key point, `- ` bullets for separate things, a short `### heading` when there are sections, and an emoji at the start of a line where it helps scanning (✂️ cut, 🎵 music, ⚠️ known issue, 👉 what to check). Keep it short: what changed, what to focus on, known issues. Not your whole chat answer.
- Multi-line text: `pult note BATCH_ID - <<'EOF'` … `EOF` reads it from stdin.
- For variants, write the differences per item (`--item-note`), shared things for the batch (`-m`).
- In the review (`revize.md`) you get your notes back, so you know what the reviewer reacted to.

## Ask the user in Pult (`--ask`, `pult ask`)

When you have a question about the batch (which variant to continue with, whether to keep the music, a detail you could not decide), ask it **in Pult, not only in the chat**: the user is looking at the videos there and answers right next to them.

```
pult add -t "Intro v4" --ask "Keep the logo animation at the start, or cut straight to the hook?" a.mp4
pult ask BATCH_ID "Which music fits better?" -c "A: piano" -c "B: synth"     # options become buttons
pult ask BATCH_ID -i 2 "Is the zoom on #02 too fast?"                          # question about item #02
```

- The question shows in the Claude box in Pult with an answer field (and buttons for `-c` options). Markdown works.
- When the user answers (T3 Code: the answer arrives as a new message), your background `pult wait` ends and prints the answer. Act on it, then **run `pult wait BATCH_ID` again in the background**, because the review itself is still to come.
- Answers also come back in `revize.md` (section "Odpovědi na tvoje otázky").
- `pult ask … --wait` waits for that one answer (run it in the background) when you have no `pult wait` running.
- Ask only what you really need, one question per thing, short and concrete.

## Reviews straight into this chat (`pult wait`)

**In T3 Code there is nothing to run.** Pult sends the review, and answers to your questions, into the chat as a new message by itself, even hours later. `pult add` says so in `next`: then skip `pult wait` and just finish your turn. Everywhere else:

Right after `pult add`, run this **in the background** if your agent can (Claude Code: Bash with `run_in_background: true`; Codex and others: a background or long-running terminal task):

```
pult wait BATCH_ID
```

It runs until the user clicks **Send review** in Pult, then prints the whole review and exits, so the review lands in the chat that sent the batch: read it, look at the images and act on it (see below). Meanwhile Pult shows "waiting for your review". Once the review arrives, Pult shows "working" (in the top bar, at the batch and in the video). Post short updates there: `pult progress BATCH_ID "Rendering v6 with music B"` (one sentence per bigger step). Do not run `pult wait` in the foreground and do not loop `pult status`.

**Silence is normal.** When the user approves with no notes (one click on Approve sends it at once) or removes the batch in Pult, nothing is delivered to you and `pult wait` does not exit: it just sleeps quietly (a command that exits wakes the chat, costs tokens and sends the user a notification). So do not treat a long wait as a problem, do not poll, and do not ask the user whether they saw the batch. If the batch comes back (Undo, Restore) the same wait delivers its review. It ends by itself when the chat ends. Only feedback (drawings, comments, a mix, curves, partial approvals of variants) or an answer to your question ends it.

If the chat gets restarted (the Claude app restarts, the chat reloads) and `pult wait` dies with it, the Pult review guard (`pult guard`, a Claude Code hook the installer adds) still delivers the review: it wakes the chat with the review text. Handle it exactly like a `pult wait` result.

If your agent cannot run background tasks, skip `pult wait` and tell the user to say "check Pult" when they are done. Reviews never disappear: `pult status` finds them. `revize.md` also says which chat sent the batch (`local_…`).

## Read reviews ("check Pult")

```
pult status          # server, new reviews (paths to revize.md), batches in progress
pult reviews --json  # new reviews only
```

1. When there is a new review, read its `revize.md` and **look at every image** in that folder. Each image is exactly the frame the reviewer saw, with their drawing; the caption at the bottom is `#item · mm:ss:ff · frame N · author`.
2. How to read it:
   - A drawing (line, arrow, circle, rectangle) marks the spot the note is about. The comment below says what to do with it.
   - Time `mm:ss:ff` = minutes:seconds:frame within the second; in brackets the seconds and frame index from 0 (for ffmpeg: `-ss` in seconds).
   - ✅ approved is the verdict for the whole item; with variants, the approved ones are the ones the user picked (a review that only approves everything is never delivered to you). An item without notes or verdict is fine. Older reviews may also contain ❌ rejected.
   - "beze změny od minulé revize" = unchanged since the last review: the note is older, not new.
   - Several authors = a team; names are on every note.
   - **Křivky od revizora** (speed rampa a zoom nakreslené nad tvým renderem): klíče jsou v AE pojmech (rychlost, vliv), přesný průběh je v `rampa_NN.csv` snímek po snímku (`src_time` = který okamžik tvého renderu dát do výstupního snímku, `zoom_pct` = zvětšení kolem středu). Přerenderuj podle toho, ať už v kódu, nebo v AE či Resolve.
   - "(nadiktováno, přepis může mít chyby)" = dictated: the user spoke and speech-to-text transcribed it. Take the meaning, not the exact wording; guess misheard names and terms from context.
3. Then make the changes. Send the new version to Pult again as a new batch (for example "Banner v3").
4. Mark the review as done: `pult archive <review-folder> -m "what is done"` (or `all`). The user sees "done" with that message in Pult. If you picked the review up through `pult status` (without `pult wait`), first run `pult progress <review-folder>` so it shows you are working on it.
5. If there is no new review, say so plainly and give the time of the last one. If `status` reports unsent drawings, mention them: the user has them in Pult but has not pressed **Send review** yet.

## Clean up batches that are settled (`pult dismiss`, `--replaces`)

The user should not have to delete leftovers by hand. Do it yourself, but only for batches you know are settled:

- The user settled a batch in the chat (approved it, answered there, said it is no longer needed): `pult dismiss BATCH_ID -m "settled in chat"`.
- You send a new version of a batch nobody reviewed: `pult add -t "Banner v3" --replaces OLD_BATCH_ID files…`. The old one goes away and anyone looking at it lands on the new one.
- Pult refuses a batch that has someone's drawings, comments, verdicts or a sent review. Leave those to the user, there is no way to force it.
- Do not clean up in bulk and do not remove a batch just because it is old: the user may simply not have got to it yet.
- Nothing is deleted: the batch moves to Deleted in the sidebar, the user gets an Undo, and `pult dismiss --undo BATCH_ID` puts it back. The running `pult wait` for that batch goes quiet (it does not exit and does not wake the chat).

## Other commands

| Command | What for |
|---|---|
| `pult open` | open Pult in the browser |
| `pult url` | addresses and access code for colleagues (when sharing is on) |
| `pult settings` / `pult settings KEY VALUE` | settings (library, inbox_enabled, inbox, share, proxy, copy_originals, cleanup_days, port, lang) |
| `pult doctor` | check the install (Python, ffmpeg, server, start at login) |
| `pult start` / `pult restart` / `pult stop` | server |
| `pult reload` | reload Pult on all connected devices |
| `pult update` | update Pult to the newest version from the repository it was installed from; the library and settings stay. Tell the user the new version and what changed. If it reports local changes or own commits, leave them and tell the user. `--from FOLDER` if the clone cannot be found |
| `pult ask ID "question" [-c option]…` | ask the user right in Pult (see above) |
| `pult stems ID -i N name=file…` | audio stems of video #N for the volume mixer (see above) |
| `pult wait ID` | wait for the batch review (run in the background, see above) |
| `pult progress ID "text"` | show "working" in Pult with a short message about what you are doing |
| `pult dictation` | microphone dictation status; `pult dictation install` installs local speech-to-text (Whisper large-v3-turbo: mlx-whisper on Apple Silicon, faster-whisper elsewhere; on Mac also NVIDIA Parakeet TDT 0.6B v3; needs internet and a few GB); `pult dictation model whisper-turbo` / `parakeet-v3` switches the model (also Settings › Dictation); `pult dictation use /path/python` uses an existing environment |

## When something does not work

- `pult doctor` says what is missing. Without ffmpeg videos are not prepared: macOS `brew install ffmpeg`, Windows `winget install Gyan.FFmpeg`, then `pult restart`.
- An item that could not be prepared: the error is in the `pult add` output and in the batch's batch.json (`items[].error`), usually a broken or unsupported file.
- Server log: the Pult settings folder, file `server.log` (`pult doctor` or Settings › About Pult shows the path).
- Dictation not available: `pult dictation install` (once, takes a while), or the user pastes an ElevenLabs API key in Settings › Dictation.
- Microphone on iPad or for colleagues on the network: browsers allow it only over https. With sharing on, Pult has a secure address on the port one higher (7859) with its own certificate. On iPad: open `http://<computer>.local:7858/pult-ca.crt` in Safari, Settings › Profile Downloaded › Install, Settings › General › About › Certificate Trust Settings › turn on Pult, then open `https://<computer>.local:7859/?k=CODE` (Settings › Dictation shows the links). Audio from the iPad is transcribed by the computer running Pult. Needs `openssl` (macOS has it; Windows with Git).
- Cloud transcription (ElevenLabs Scribe v2, the most accurate): the user pastes their own API key in Settings › Dictation (or `pult dictation key`, the key is entered hidden). Never put the key on a command line, in files or in the chat. Model: `pult dictation model elevenlabs` / `whisper-large`.
- Never delete the user's originals.

## Fixing Pult

Pult is open code: a Python server (standard library only), plain JavaScript for the web UI and, on macOS, a small Swift app window that the installer compiles. You can read, debug and fix it.

1. Diagnose: `pult doctor`, `pult status --json`, the server log `server.log` in the settings folder (macOS `~/Library/Application Support/Pult/`, Windows `%APPDATA%\Pult\` or `%LOCALAPPDATA%\Pult\`). Browser errors go to `debug.log` next to it (the page with `?debug=1` logs more).
2. Code: the installed copy is in the `app` folder next to the settings (macOS `~/Library/Application Support/Pult/app`, Windows `%LOCALAPPDATA%\Pult\app`): `server.py` (HTTP and API), `library.py` (batches, previews, reviews), `dictation.py` + `asr.py` (dictation), `tls.py` (https), `static/js/*.js` (UI). On macOS the app window is `macapp/Pult.swift`.
3. Fix it preferably in the folder Pult was installed from (the git clone) and run `install.py` again: the copy in `app` is overwritten by every install. A quick fix directly in `app` works too, but the next update removes it.
4. After a Python change `pult restart`; after a web change reloading the page is enough (`pult reload` reloads all devices).
5. Describe the fix briefly so the user can pass it to Pult's author (Jan Pils, https://github.com/janpils/pult) and it gets into the next version.

Pult itself never deletes anything permanently (old batches go to the `kos` trash folder in the library).
