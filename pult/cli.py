#!/usr/bin/env python3
"""Pult z příkazové řádky (pro Clauda i lidi).

  pult add [-t NÁZEV] [--copy] [--wait] SOUBORY_NEBO_SLOŽKY…   nová dávka na pult
  pult add --to DÁVKA SOUBORY…                                  přidat do existující dávky
  pult status [--json]                                          server, nové revize, rozpracované dávky
  pult reviews [--json] [--all]                                 revize k zpracování (cesty k revize.md)
  pult archive SLOŽKA_REVIZE|all                                revize je zpracovaná (přesun do archivu)
  pult open | url | doctor | start | stop | restart | reload | version
  pult settings [KLÍČ HODNOTA]                                  zobrazit / změnit nastavení
"""
import argparse
import json
import shutil
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import config  # noqa: E402
import library  # noqa: E402
import dictation  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):  # Windows konzole: čeština bez otazníků
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except (OSError, ValueError):
        pass


def base():
    return "http://127.0.0.1:%d" % int(config.load().get("port") or config.DEFAULT_PORT)


def api(method, path, body=None, timeout=10):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(base() + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", "Host": "localhost"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8") or "{}")


def server_up():
    try:
        return api("GET", "/api/status", timeout=2)
    except (OSError, ValueError):
        return None


def out(obj, as_json):
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=1))
    return as_json


# ---------- služba (automatické spouštění) ----------
LABEL = "cz.pult.server"


def service():
    return library.load_json(os.path.join(config.config_dir(), "service.json"), {})


def start_server(wait=8):
    if server_up():
        return True
    svc = service()
    py = svc.get("python") or sys.executable
    srv = svc.get("server") or os.path.join(config.APP_DIR, "server.py")
    if config.IS_MAC and svc.get("plist") and os.path.isfile(svc["plist"]):
        uid = os.getuid()
        subprocess.run(["launchctl", "bootstrap", "gui/%d" % uid, svc["plist"]], capture_output=True)
        subprocess.run(["launchctl", "kickstart", "gui/%d/%s" % (uid, LABEL)], capture_output=True)
    else:
        logf = open(os.path.join(config.config_dir(), "server.log"), "ab")
        kw = {}
        if config.IS_WIN:
            pyw = py.replace("python.exe", "pythonw.exe")
            py = pyw if os.path.isfile(pyw) else py
            kw["creationflags"] = 0x00000008 | 0x00000200 | 0x08000000  # bez okna, odpojeně
        else:
            kw["start_new_session"] = True
        subprocess.Popen([py, srv], stdout=logf, stderr=logf, stdin=subprocess.DEVNULL, close_fds=True, **kw)
    for _ in range(int(wait * 5)):
        time.sleep(0.2)
        if server_up():
            return True
    return False


def stop_server():
    svc = service()
    if config.IS_MAC and svc.get("plist"):
        subprocess.run(["launchctl", "bootout", "gui/%d/%s" % (os.getuid(), LABEL)], capture_output=True)
    pid = library.load_json(os.path.join(config.config_dir(), "server.pid.json"), {}).get("pid")
    if pid:
        try:
            if config.IS_WIN:
                subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, creationflags=library.NO_WINDOW)
            else:
                os.kill(int(pid), 15)
        except (OSError, ValueError):
            pass
    for _ in range(25):
        if not server_up():
            return True
        time.sleep(0.2)
    return not server_up()


# ---------- příkazy ----------
def cmd_add(a):
    files = library.collect(a.files)
    if not files:
        sys.exit("No supported files (images: jpg png webp gif avif heic tif, videos: mp4 mov webm mkv …).")
    names, names_seq = name_args(a)
    stems, stems_seq = stem_args(a.stem)
    body = {"title": a.title, "files": files, "batch": a.to, "origin": origin(), "notes": note_args(a), "names": names, "names_seq": names_seq,
            "stems": stems, "stems_seq": stems_seq}
    if a.copy:
        body["copy"] = True
    if server_up() or start_server():
        files = stage_unreadable(files)
        body["files"] = files
        body["stems"], body["stems_seq"] = stage_stems(stems, stems_seq)
        r = api("POST", "/api/add", body, timeout=120)
        bid = r["batch"]
        if a.wait:
            t0 = time.time()
            while time.time() - t0 < a.wait_max:
                b = api("GET", "/api/batch/" + bid)["batch"]
                if all(it.get("state") in ("ready", "error") for it in b["items"]):
                    break
                time.sleep(1)
    else:  # server nejde spustit: připravit přímo tady
        bid = a.to or library.create_batch(a.title or os.path.splitext(os.path.basename(files[0]))[0], origin())
        added = library.add_items(bid, files, copy=a.copy)
        if body["notes"]:
            library.set_agent_notes(bid, body["notes"])
        nm = library.names_for(added, names, names_seq)
        if nm:
            library.set_item_names(bid, nm)
        st = library.stems_for(added, stems, stems_seq)
        if st:
            library.add_stems(bid, st)
        while not library.jobs.empty():
            library.run_job(library.jobs.get(), emit=lambda m: None)
    for x in a.ask or []:
        n, sep, text = x.partition(":")
        num = int(n.strip().lstrip("#")) if sep and n.strip().lstrip("#").isdigit() else 0
        ask_one(bid, text.strip() if num else x.strip(), num, [])
    replaced, kept = [], []
    for old in a.replaces or []:
        if old == bid:
            continue
        r = dismiss_one(old, "replaced by %s" % (a.title or bid), bid)
        if r.get("ok"):
            replaced.append(old)
        else:
            kept.append({"batch": old, "reason": r.get("reason")})
    b, _ = library.get_batch(bid)
    res = {"batch": bid, "title": b["title"], "count": len(b["items"]), "folder": library.batch_dir(bid),
           "url": base().replace("127.0.0.1", "localhost") + "/#" + bid,
           "items": [{"n": it["n"], "kind": it["kind"], "name": it["name"], "state": it.get("state"),
                      "error": it.get("error")} for it in b["items"]],
           "next": T3_NEXT if t3_delivers(bid) else "Run `pult wait %s` in the background (Claude Code: Bash with run_in_background): when the user sends "
                   "a review with feedback, the command exits and prints it, so it lands straight in this chat. If they only "
                   "approve or delete the batch, it stays silent on purpose (nothing wakes the chat)." % bid}
    nostems = [it["n"] for it in b["items"] if it["kind"] == "video" and not it.get("stems") and it.get("audio") is not False]
    if nostems:  # připomínka i pro dlouho běžící chaty, které si skill načetly dřív, než se stemy staly výchozí
        res["stems_hint"] = ("Videos %s were sent without audio stems. If you mixed their sound from several tracks (voice, music, "
                             "effects), send the stems too, it is the default: `pult stems %s -i N dialog=FILE music=FILE sfx=FILE`. "
                             "The reviewer then sets the volumes in Pult (Stem mix) and the dB changes come back in the review. "
                             "Skip it only for a single audio source or a finished mix without separate tracks."
                             % (", ".join("#%d" % n for n in nostems), bid))
    if replaced:
        res["replaced"] = replaced
    if kept:
        res["not_replaced"] = kept
    print(json.dumps(res, ensure_ascii=False, indent=1))


def dismiss_one(bid, note="", replaced_by=None):
    """Odklidí dávku (přes server, ať to Pult hned ukáže). Vrací {"ok", "title", "reason"…}."""
    if server_up():
        try:
            return api("POST", "/api/batch/%s/dismiss" % urllib.parse.quote(bid), {"note": note, "replaced_by": replaced_by})
        except urllib.error.HTTPError as e:
            return {"ok": False, "reason": "batch not found" if e.code == 404 else "server error %d" % e.code}
    try:
        return library.dismiss_settled(bid, note)
    except (OSError, ValueError):
        return {"ok": False, "reason": "batch not found"}


def cmd_dismiss(a):
    failed = False
    for bid in a.batch:
        if a.undo:
            try:
                if server_up():
                    api("POST", "/api/batch/%s/status" % urllib.parse.quote(bid), {"status": "open", "from": "cli"})
                else:
                    library.set_status(bid, "open")
                print("Back in Pult: %s" % bid)
            except (OSError, ValueError):
                failed = True
                print("Not changed: %s (batch not found)" % bid, file=sys.stderr)
            continue
        r = dismiss_one(bid, a.message or "")
        if r.get("ok"):
            print("Removed from To review: %s (it can be restored: pult dismiss --undo %s)" % (r.get("title") or bid, bid))
        else:
            failed = True
            print("Not removed: %s, %s. Leave it to the user." % (r.get("title") or bid, r.get("reason")), file=sys.stderr)
    if failed:
        sys.exit(1)


def stage_unreadable(files):
    """macOS občas nepustí server Pultu (LaunchAgent) na externí disk, i když má povolení.
    Co server nepřečte, zkopíruje tenhle příkaz (běží v Claude, které přístup má) do knihovny."""
    try:
        bad = set(api("POST", "/api/can-read", {"paths": files}, timeout=60).get("unreadable") or [])
    except Exception:
        return files
    if not bad:
        return files
    dest = os.path.join(library.root(), "prenos", time.strftime("%Y-%m-%d_%H%M%S"))
    os.makedirs(dest, exist_ok=True)
    out = []
    for f in files:
        if f in bad:
            t = os.path.join(dest, os.path.basename(f))
            i = 2
            while os.path.exists(t):
                b, e = os.path.splitext(os.path.basename(f))
                t = os.path.join(dest, "%s (%d)%s" % (b, i, e))
                i += 1
            shutil.copy2(f, t)
            out.append(t)
        else:
            out.append(f)
    print("Pult cannot read %d files on an external drive, copied them to %s" % (len(bad), dest), file=sys.stderr)
    return out


def note_args(a):
    """-m "k celé dávce" a --item-note "2: k položce #02" → {"0": …, "2": …}"""
    notes = {}
    if getattr(a, "message", None):
        notes["0"] = a.message
    for x in getattr(a, "item_note", None) or []:
        n, sep, text = x.partition(":")
        if not sep or not n.strip().lstrip("#").isdigit():
            sys.exit("--item-note expects \"NUMBER: text\", e.g. --item-note \"2: shorter ending\"")
        notes[str(int(n.strip().lstrip("#")))] = text.strip()
    return notes


def name_args(a):
    """--name "2: Rychlý zoom" → položka #02; --name "Rychlý zoom" bez čísla → další soubor v pořadí."""
    numbered, seq = {}, []
    for x in getattr(a, "name", None) or []:
        n, sep, text = x.partition(":")
        if sep and n.strip().lstrip("#").isdigit():
            numbered[str(int(n.strip().lstrip("#")))] = text.strip()
        else:
            seq.append(x.strip())
    return numbered, seq


def stem_args(vals):
    """--stem "dialog=a.wav" k prvnímu přidanému videu, --stem "2:hudba=b.wav" k položce #02."""
    numbered, seq = {}, []
    for x in vals or []:
        n, sep, rest = x.partition(":")
        if sep and n.strip().lstrip("#").isdigit() and "=" in rest:
            key, x = str(int(n.strip().lstrip("#"))), rest
        else:
            key = None
        name, eq, path = x.partition("=")
        if not eq or not name.strip():
            sys.exit("--stem expects \"NAME=FILE\" or \"N:NAME=FILE\", e.g. --stem \"dialog=dialog.wav\"")
        path = os.path.abspath(os.path.expanduser(path.strip())) if path.strip() else ""
        if path and not os.path.isfile(path):
            sys.exit("Stem not found: %s" % path)
        if key:
            numbered.setdefault(key, {})[name.strip()] = path
        else:
            seq.append({name.strip(): path})
    return numbered, seq


def stage_stems(numbered, seq):
    """Stemy, které server nepřečte (externí disk), zkopírovat do knihovny jako u videí."""
    paths = [p for d in list(numbered.values()) + seq for p in d.values() if p]
    if not paths:
        return numbered, seq
    staged = dict(zip(paths, stage_unreadable(paths)))
    fix = lambda d: {k: staged.get(v, v) for k, v in d.items()}
    return {k: fix(v) for k, v in numbered.items()}, [fix(d) for d in seq]


def cmd_stems(a):
    """Stemy k videu v existující dávce: pult stems ID -i 1 dialog=a.wav hudba=b.wav (prázdná cesta stem smaže)."""
    numbered, seq = stem_args(a.stems)
    stems = {}
    for d in list(numbered.values()) + seq:
        stems.update(d)
    if server_up():
        numbered, seq = stage_stems({"x": stems}, [])
        r = api("POST", "/api/batch/%s/stems" % a.batch, {"n": a.item, "stems": numbered["x"]})["stems"]
    else:
        r = {str(k): v for k, v in library.add_stems(a.batch, {str(a.item): stems}).items()}
    print(json.dumps({"batch": a.batch, "stems": r}, ensure_ascii=False, indent=1))


def ask_one(bid, text, n=0, choices=None):
    if server_up():
        return api("POST", "/api/batch/%s/ask" % urllib.parse.quote(bid), {"text": text, "n": n, "choices": choices or []})["question"]
    return library.add_question(bid, text, n, choices)


def answers_of(bid):
    b = library.load_json(os.path.join(library.batch_dir(bid), "batch.json"), {})
    return {q["id"]: q for q in b.get("questions") or []}


def answer_text(qs):
    out = []
    for q in qs:
        a = q.get("answer") or {}
        out.append("Q%s: %s\nA (%s): %s" % ((" (#%02d)" % q["n"]) if q.get("n") else "", q["text"], a.get("by") or "user", a.get("text")))
    return "\n\n".join(out)


T3_NEXT = ("Nothing to wait for: do NOT run `pult wait`. Pult itself sends the review (and answers to your questions) into this "
           "T3 Code chat as a new message, even hours later. If the user only approves or deletes the batch, it stays silent on purpose.")


def t3_delivers(bid):
    """Dávka patří chatu v T3 Code, ze kterého se příkaz pouští: revizi doručí server, čekat na ni nemá smysl
    (T3 procesy chatu po chvíli nečinnosti vypíná a Claude Code ukončí čekání na pozadí po dvou hodinách)."""
    me = os.environ.get("T3CODE_THREAD_ID")
    if not me or not os.path.exists(library.T3_BIN) or not server_up():
        return False
    d = library.batch_dir(bid)
    with library.lock:
        b = library.load_json(os.path.join(d, "batch.json"), {})
        if b and not (b.get("origin") or {}).get("t3_thread"):  # dávka z doby před doručováním přes T3: převezme ji tenhle chat
            b["origin"] = {**(b.get("origin") or {}), "t3_thread": me}
            library.save_json(os.path.join(d, "batch.json"), b)
    return bool(b) and b["origin"]["t3_thread"] == me


def cmd_ask(a):
    """Otázka od Clauda do Pultu; uživatel odpoví přímo tam. --wait počká na odpověď (pusť na pozadí)."""
    if a.text == "-":
        a.text = sys.stdin.read()
    q = ask_one(a.batch, a.text, a.item or 0, a.choice)
    if t3_delivers(a.batch):
        print(json.dumps({"batch": a.batch, "question": q, "next": T3_NEXT}, ensure_ascii=False, indent=1))
        return
    if not a.wait:
        print(json.dumps({"batch": a.batch, "question": q, "next": "The user answers in Pult. `pult wait %s` (running in the background) "
                          "ends with the answer, or run `pult ask ... --wait` next time." % a.batch}, ensure_ascii=False, indent=1))
        return
    while True:
        cur = answers_of(a.batch).get(q["id"])
        if cur and cur.get("answer"):
            print("Answer from the user in Pult:\n\n" + answer_text([cur]))
            return
        time.sleep(2)


def cmd_name(a):
    """Název varianty u existující dávky; prázdný text ho smaže."""
    names = {str(a.item): a.text}
    if server_up():
        r = api("POST", "/api/batch/%s/item-names" % a.batch, {"names": names})["names"]
    else:
        r = library.set_item_names(a.batch, names)
    print(json.dumps({"batch": a.batch, "names": r}, ensure_ascii=False, indent=1))


def cmd_note(a):
    """Poznámka od Clauda k existující dávce (bez -i k celé dávce); prázdný text ji smaže."""
    notes = {str(a.item or 0): sys.stdin.read() if a.text == "-" else a.text}
    if server_up():
        r = api("POST", "/api/batch/%s/agent-notes" % a.batch, {"notes": notes})["notes"]
    else:
        r = library.set_agent_notes(a.batch, notes)
    print(json.dumps({"batch": a.batch, "notes": r}, ensure_ascii=False, indent=1))


def origin():
    """Odkud dávka přišla: chat Claude Code (aby revize došla zpátky do něj)."""
    o = {"session": os.environ.get("CLAUDE_CODE_SESSION_ID"), "host_session": os.environ.get("CLAUDE_CODE_HOST_SESSION_ID"),
         "cwd": os.getcwd() if os.environ.get("CLAUDECODE") else None,
         "t3_thread": os.environ.get("T3CODE_THREAD_ID")}  # chat v T3 Code: revizi tam pošle přímo server Pultu
    return {k: v for k, v in o.items() if v} or None


def cmd_dictation(a):
    """Diktování: stav, instalace přepisu řeči (Whisper large-v3-turbo) nebo použití existujícího prostředí."""
    if a.action == "install":
        import platform  # noqa: PLC0415
        venv = os.path.join(config.config_dir(), "asr")
        mac_arm = sys.platform == "darwin" and platform.machine() == "arm64"
        base_py = a.python or newer_python() or sys.executable
        pkg = "mlx-whisper" if mac_arm else "faster-whisper"
        print("Installing speech-to-text (%s) into %s…" % (pkg, venv), flush=True)
        if subprocess.run([base_py, "-m", "venv", venv]).returncode != 0:
            sys.exit("Could not create a Python environment (python -m venv).")
        vpy = os.path.join(venv, "Scripts", "python.exe") if config.IS_WIN else os.path.join(venv, "bin", "python")
        subprocess.run([vpy, "-m", "pip", "install", "-q", "--upgrade", "pip"])
        if subprocess.run([vpy, "-m", "pip", "install", "-q", pkg]).returncode != 0:
            sys.exit("Installing %s failed (needs internet; on Windows Python 3.9 to 3.13)." % pkg)
        asr = os.path.join(os.path.dirname(os.path.abspath(__file__)), "asr.py")
        if mac_arm:  # detektor řeči: bez něj si Whisper v tichu vymýšlí věty (faster-whisper má vlastní)
            subprocess.run([vpy, "-m", "pip", "install", "-q", "silero-vad"])
        if mac_arm and subprocess.run([vpy, "-m", "pip", "install", "-q", "parakeet-mlx"]).returncode == 0:
            print("Downloading NVIDIA Parakeet v3 (second model to choose from)…", flush=True)
            subprocess.run([vpy, asr, "--download", "--model", "parakeet-v3"])
        print("Downloading the Whisper large-v3 model (about 3 GB, only the first time)…", flush=True)
        if subprocess.run([vpy, asr, "--download", "--model", "whisper-large" if mac_arm else "whisper-turbo"]).returncode != 0:
            sys.exit("Could not download the model.")
        config.update({"asr_python": "", "dictation": True})
    elif a.action == "model":
        if a.python not in ("whisper-large", "whisper-turbo", "parakeet-v3", "elevenlabs"):
            sys.exit("Model: whisper-large, whisper-turbo, parakeet-v3 nebo elevenlabs (pult dictation model whisper-large)")
        config.update({"asr_model": a.python})
    elif a.action == "key":
        # klíč se nikdy nepíše do příkazové řádky: zadá ho člověk (skrytě) nebo přijde na standardní vstup
        import getpass  # noqa: PLC0415
        key = getpass.getpass("ElevenLabs API key: ") if sys.stdin.isatty() else sys.stdin.readline()
        try:
            print("✓ Key verified and saved: %s" % dictation.save_el_key(key))
        except (ValueError, RuntimeError, OSError) as e:
            sys.exit("✗ %s" % e)
        config.update({"asr_model": "elevenlabs"})
    elif a.action == "use":
        if not a.python or not os.path.isfile(a.python):
            sys.exit("Give the path to a Python with mlx-whisper or faster-whisper installed: pult dictation use /path/python")
        config.update({"asr_python": os.path.abspath(a.python), "dictation": True})
    elif a.action in ("on", "off"):
        config.update({"dictation": a.action == "on"})
    st = dictation.status(force=True)
    if server_up():
        try:
            api("POST", "/api/command", {"cmd": "reload"})  # prohlížeče si načtou nový stav
        except OSError:
            pass
    if out(st, a.json):
        return
    print(("✓ Dictation ready: %s · %s%s" % (st["engine"], st["model"], " (the model downloads on first use)" if st.get("cached") is False else ""))
          if st["ready"] else "✗ Dictation not ready: %s" % st["reason"])


def newer_python():
    """Python 3.10+ pro prostředí s přepisem (NVIDIA Parakeet starší nebere); systémový macOS má jen 3.9."""
    import shutil  # noqa: PLC0415
    if sys.version_info >= (3, 10):
        return sys.executable
    for v in ("3.13", "3.12", "3.11", "3.10"):
        for p in (shutil.which("python" + v), "/opt/homebrew/bin/python" + v, "/usr/local/bin/python" + v,
                  "/Library/Frameworks/Python.framework/Versions/%s/bin/python%s" % (v, v)):
            if p and os.path.isfile(p):
                return p
    return None


def review_text(bid, r):
    """Revize tak, jak ji dostane chat Claude (pult wait i hlídač)."""
    out = ["New review in Pult: %s (%s)\nFolder: %s\n" % (r["title"], r.get("by") or "", r["folder"])]
    try:
        with open(r["md"], encoding="utf-8") as f:
            out.append(f.read())
    except OSError:
        pass
    out.append("The frame images with drawings are in the review folder.\n"
               "Pult now shows the user that you are working. Post short updates (one sentence): pult progress %s \"…\"\n"
               "When done: pult archive \"%s\" -m \"what is done\"" % (bid, r["folder"]))
    return "\n".join(out)


def cmd_wait(a):
    """Čeká, až uživatel odešle revizi dávky, a vypíše ji (Claude to pouští na pozadí → revize přijde do chatu).

    Skončí jen tehdy, když chat má něco řešit: přišla revize se zpětnou vazbou, nebo odpověď na otázku.
    Schválení bez připomínek a smazání dávky v Pultu čekání jen uspí (nic nevypíše a neskončí), protože každé
    skončení procesu na pozadí chat probudí, pošle notifikaci a pálí tokeny. Když se dávka vrátí (Vrátit,
    Obnovit), čekání se samo probere. Uspané čekání skončí, až skončí chat, který ho spustil."""
    bid = a.batch
    d = library.batch_dir(bid)
    if not os.path.isdir(d):
        sys.exit("Batch %s does not exist." % bid)
    if t3_delivers(bid):
        print(T3_NEXT + " No need to mention this to the user.")
        return
    seen = {r["name"] for r in library.reviews(include_archived=True) if r.get("batch") == bid}
    answered = {k: (q.get("answer") or {}).get("at") for k, q in answers_of(bid).items()}
    mark = os.path.join(d, library.WAITING)
    try:
        owner = int(os.environ.get("CLAUDE_PID") or 0) or os.getppid()
    except ValueError:
        owner = os.getppid()
    t0 = time.time()
    last = 0
    try:
        while True:
            b = library.load_json(os.path.join(d, "batch.json"), {})
            sub = (b.get("submissions") or [{}])[-1]
            quiet = b.get("status") == "dismissed" or (b.get("status") == "done" and sub.get("silent"))
            if quiet:  # schváleno bez připomínek nebo smazáno: nic nehlásit, jen počkat, jestli se dávka nevrátí
                if os.path.exists(mark) and library.load_json(mark, {}).get("pid") == os.getpid():
                    try:
                        os.remove(mark)
                    except OSError:
                        pass
                last = 0
                if owner > 1 and not pid_alive(owner):
                    return  # chat, který čekání spustil, skončil: nikdo nebude probuzen
            elif time.time() - last > 15:  # značka pro Pult: „Claude čeká na revizi“
                library.save_json(mark, {"pid": os.getpid(), "since": library.now_iso(), "origin": origin(), "by": "wait"})
                last = time.time()
            new = [r for r in library.reviews(include_archived=True) if r.get("batch") == bid and r["name"] not in seen and not r.get("silent")]
            if new:
                r = new[-1]
                if not library.claim_review(r["folder"]):  # mezitím ji do chatu doručil hlídač (pult guard)
                    print("The review %s was already delivered to this chat by the Pult guard." % r["name"])
                    return
                library.set_working(bid, r["name"])  # Pult ukáže „Claude pracuje“
                print(review_text(bid, r))
                return
            fresh = [q for q in b.get("questions") or [] if q.get("answer") and q["answer"].get("at") != answered.get(q["id"])]
            if fresh:
                time.sleep(4)  # víc odpovědí najednou: chvíli počkat, ať přijdou spolu
                b = library.load_json(os.path.join(d, "batch.json"), {})
                fresh = [q for q in b.get("questions") or [] if q.get("answer") and q["answer"].get("at") != answered.get(q["id"])]
                print("The user answered your question%s in Pult:\n\n%s\n\nAct on it. The review itself has not been sent yet: run "
                      "`pult wait %s` again in the background to get it." % ("s" if len(fresh) > 1 else "", answer_text(fresh), bid))
                return
            if not quiet and a.timeout and time.time() - t0 > a.timeout * 3600:
                print("No review within %g h. When the user sends it, find it with: pult status" % a.timeout)
                sys.exit(3)
            time.sleep(5 if quiet else 2)
    finally:
        try:
            if library.load_json(mark, {}).get("pid") == os.getpid():
                os.remove(mark)
        except OSError:
            pass


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def remind_unfinished(sid):
    """Revize doručená do chatu, ale nezpracovaná (chat ji převzal a nearchivoval).

    Stává se, když chat při doručení revize narazí na limit, spadne, nebo se jeho konverzace zhustí dřív,
    než si výsledek `pult wait` přečte: v souhrnu pak zůstane jen „čeká se na revizi“ a agent si myslí,
    že žádná nepřišla. Po zhuštění (SessionStart compact) nebo obnovení chatu se mu proto revize připomene
    celá. Chat, který na ní zrovna pracuje, jen pokračuje.
    """
    from datetime import datetime, timedelta  # noqa: PLC0415
    fresh = (datetime.now() - timedelta(days=3)).isoformat(timespec="seconds")
    todo = []
    for r in library.reviews():
        bid = r.get("batch")
        if (r.get("submitted") or "") < fresh or not library.safe_id(bid or "") or not library.delivered(r["folder"]):
            continue
        d = library.batch_dir(bid)
        b = library.load_json(os.path.join(d, "batch.json"), None)
        if not b or (b.get("origin") or {}).get("session") != sid or (library.working(d) or {}).get("review") != r["name"]:
            continue
        todo.append(review_text(bid, r))
    if not todo:
        return
    sys.stderr.write("Pult: after the conversation was compacted or resumed, reminding you of %s you already received "
                     "but have not finished (not archived). Your summary may say you are still waiting for it: you are not. "
                     "If you are already working on it, just continue. If it is done, archive it.\n\n%s\n"
                     % ("a review" if len(todo) == 1 else "%d reviews" % len(todo), "\n\n---\n\n".join(todo)))
    sys.stderr.flush()
    sys.exit(2)


def cmd_guard(a):
    """Hlídač revizí pro jeden chat Claude Code (hook SessionStart a Stop s asyncRewake).

    `pult wait` běží jako proces na pozadí chatu. Restart appky Claude, znovunačtení chatu nebo pád ho
    zabije a revize pak do chatu nedojde. Hlídač se spouští znovu při každém startu chatu a na konci
    každé jeho odpovědi: když dorazí revize dávky z tohoto chatu a žádný `pult wait` na ni nečeká,
    vypíše ji a skončí kódem 2. Claude Code tím chat probudí, i když zrovna nic nedělá.
    """
    info = {}
    if not sys.stdin.isatty():
        try:
            info = json.loads(sys.stdin.read() or "{}")
        except ValueError:
            info = {}
    sid = a.session or info.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
    if not sid or not library.safe_id(sid):
        return
    if info.get("hook_event_name") == "SessionStart" and info.get("source") in ("compact", "resume"):
        remind_unfinished(sid)  # po zhuštění nebo obnovení chatu: revize, kterou chat převzal a nedokončil
    gdir = os.path.join(config.config_dir(), "guards")
    os.makedirs(gdir, exist_ok=True)
    pidf = os.path.join(gdir, sid + ".pid")
    try:
        owner = int(os.environ.get("CLAUDE_PID") or 0) or os.getppid()  # proces Claude Code tohoto chatu
    except ValueError:
        owner = os.getppid()
    old = library.load_json(pidf, {})
    if old.get("pid") != os.getpid() and pid_alive(old.get("pid")) and old.get("owner") == owner:
        return  # pro tenhle chat už hlídač běží
    library.save_json(pidf, {"pid": os.getpid(), "owner": owner, "since": library.now_iso()})
    logf = os.path.join(gdir, "guard.log")

    def glog(msg):
        try:
            if os.path.getsize(logf) > 200000:
                os.replace(logf, logf + ".1")
        except OSError:
            pass
        try:
            with open(logf, "a", encoding="utf-8") as f:
                f.write("%s %s pid %d: %s\n" % (library.now_iso(), sid[:8], os.getpid(), msg))
        except OSError:
            pass

    import signal  # noqa: PLC0415

    def stop(signum, _frame):
        glog("signal %d" % signum)
        sys.exit(0)  # úklid ve finally (značka „čeká“, pid soubor)
    for sg in (signal.SIGTERM, signal.SIGINT, getattr(signal, "SIGHUP", None)):
        if sg:
            signal.signal(sg, stop)
    started = False
    others = set()
    from datetime import datetime, timedelta  # noqa: PLC0415
    fresh = (datetime.now() - timedelta(days=3)).isoformat(timespec="seconds")
    marked = set()
    mine = {}  # dávky z tohoto chatu: id → otevřená?
    scanned = 0
    try:
        while True:
            if not pid_alive(owner) or os.getppid() == 1:
                glog("chat process ended")
                return  # chat skončil (restart appky, zavření chatu)
            if time.time() - scanned > 30:
                mine = {}
                for name in (os.listdir(library.davky()) if os.path.isdir(library.davky()) else []):
                    b = library.load_json(os.path.join(library.davky(), name, "batch.json"), None)
                    if b and (b.get("origin") or {}).get("session") == sid and b.get("status") != "dismissed":
                        mine[name] = b.get("status") == "open"
                scanned = time.time()
                pending = [r for r in library.reviews() if r.get("batch") in mine and (r.get("submitted") or "") >= fresh
                           and not library.delivered(r["folder"])
                           and (library.working(library.batch_dir(r["batch"])) or {}).get("review") != r["name"]]
                if not any(mine.values()) and not pending:
                    if started:
                        glog("nothing left to guard")
                    return  # chat nemá v Pultu nic, na co by revize mohla přijít (hook ho spustí znovu po další odpovědi)
                if not started:
                    glog("start (%s), batches: %s" % (info.get("hook_event_name") or "manual", ", ".join(mine)))
                    started = True
                for bid, is_open in mine.items():  # „Claude čeká na revizi“, i když pult wait zemřel
                    d = library.batch_dir(bid)
                    mp = os.path.join(d, library.WAITING)
                    m = library.load_json(mp, {})
                    if is_open and (m.get("pid") == os.getpid() or not library.waiting(d)):
                        library.save_json(mp, {"pid": os.getpid(), "since": library.now_iso(), "origin": {"session": sid}, "by": "guard"})
                        marked.add(bid)
            for r in library.reviews():
                bid = r.get("batch")
                if bid in others or (r.get("submitted") or "") < fresh:
                    continue  # cizí chat, nebo stará revize z doby před hlídačem
                if bid not in mine:  # dávka mohla vzniknout po posledním průchodu
                    b = library.load_json(os.path.join(library.batch_dir(bid), "batch.json"), None) if library.safe_id(bid) else None
                    if not b or (b.get("origin") or {}).get("session") != sid:
                        others.add(bid)
                        continue
                    mine[bid] = False
                d = library.batch_dir(bid)
                m = library.load_json(os.path.join(d, library.WAITING), {})
                if m.get("by") != "guard" and pid_alive(m.get("pid")) and library.waiting(d):
                    continue  # běží normální pult wait, doručí ji sám
                if (library.working(d) or {}).get("review") == r["name"] or library.delivered(r["folder"]):
                    continue
                if not library.claim_review(r["folder"]):
                    continue
                library.set_working(bid, r["name"])
                glog("delivered %s" % r["name"])
                sys.stderr.write("Pult: the user sent a review of your batch \"%s\". Your `pult wait` was not running "
                                 "(the chat was restarted), so the Pult guard delivers it now. Process it right away.\n\n%s\n"
                                 % (r["title"], review_text(bid, r)))
                sys.stderr.flush()
                sys.exit(2)
            time.sleep(3)
    finally:
        for bid in marked:
            mp = os.path.join(library.batch_dir(bid), library.WAITING)
            if library.load_json(mp, {}).get("pid") == os.getpid():
                try:
                    os.remove(mp)
                except OSError:
                    pass
        if library.load_json(pidf, {}).get("pid") == os.getpid():
            try:
                os.remove(pidf)
            except OSError:
                pass


def notes_cs(n):
    return "%d %s" % (n, "note" if n == 1 else "notes")


def ago(iso):
    try:
        from datetime import datetime
        s = (datetime.now() - datetime.fromisoformat(iso)).total_seconds()
    except (TypeError, ValueError):
        return "?"
    if s < 90:
        return "%d s ago" % s
    if s < 5400:
        return "%d min ago" % (s // 60)
    if s < 129600:
        return "%.1f h ago" % (s / 3600)
    return "%d days ago" % (s // 86400)


def cmd_status(a):
    srv = server_up()
    revs = library.reviews()
    allrev = library.reviews(include_archived=True)
    batches = library.list_batches()
    open_b = [b for b in batches if b["status"] == "open"]
    unsent = [b for b in open_b if b["unsent"]]
    res = {"server": bool(srv), "server_info": srv, "library": library.root(), "new_reviews": revs,
           "last_review": allrev[-1] if allrev else None,
           "open_batches": [{"id": b["id"], "title": b["title"], "count": b["count"], "created": b["created"],
                             "drawings": b["drawings"], "comments": b["comments"], "unsent": b["unsent"]} for b in open_b]}
    if out(res, a.json):
        return
    print("Server: %s" % (("running, version %s, connected: %s" % (srv["version"], ", ".join(srv["clients"]) or "nobody")) if srv else "NOT RUNNING (pult start)"))
    if revs:
        print("New reviews (%d):" % len(revs))
        for r in revs:
            print("  %s · %s · %s · %s\n    %s" % (r["title"], r.get("by") or "", notes_cs(r["notes"]), ago(r["submitted"]), r["md"]))
    else:
        lr = res["last_review"]
        print("New reviews: none." + (" Last: %s (%s)." % (lr["title"], ago(lr["submitted"])) if lr else ""))
    for b in unsent:
        print("In progress (not sent): %s · %d drawings, %d comments" % (b["title"], b["drawings"], b["comments"]))
    print("Open batches: %d · library %s" % (len(open_b), library.root()))


def cmd_reviews(a):
    revs = library.reviews(include_archived=a.all)
    if out({"reviews": revs}, a.json):
        return
    if not revs:
        print("No new reviews.")
    for r in revs:
        print("%s%s · %s · %s\n  %s" % ("[archiv] " if r["archived"] else "", r["title"], r["submitted"], notes_cs(r["notes"]), r["md"]))


def batch_of(target):
    """ID dávky z ID dávky nebo ze složky revize."""
    if library.safe_id(target) and os.path.isdir(library.batch_dir(target)):
        return target
    for base in (target, os.path.join(library.revize(), os.path.basename(os.path.normpath(target))),
                 os.path.join(library.archiv(), os.path.basename(os.path.normpath(target)))):
        r = library.load_json(os.path.join(base, "revize.json"), None)
        if isinstance(r, dict) and r.get("batch"):
            return r["batch"]
    sys.exit("Batch %s not found." % target)


def cmd_progress(a):
    """Krátká zpráva do Pultu, na čem Claude právě pracuje (prázdný text = jen „pracuje“)."""
    bid = batch_of(a.target)
    if a.done:
        library.finish_working(bid, a.text)
    else:
        library.set_progress(bid, a.text)
    print(json.dumps({"batch": bid, "working": library.working(bid), "done": bool(a.done)}, ensure_ascii=False))


def cmd_archive(a):
    done = library.archive_review(a.target, a.message or "")
    print("Archived: %s" % (", ".join(done) if done else "nothing (review not found)"))


def cmd_settings(a):
    if a.key:
        if a.value is None:
            sys.exit("Missing value: pult settings %s VALUE" % a.key)
        if a.key not in config.DEFAULTS:
            sys.exit("Unknown setting. Keys: %s" % ", ".join(config.DEFAULTS))
        val = a.value
        if isinstance(config.DEFAULTS[a.key], bool):
            val = a.value.lower() in ("1", "true", "ano", "yes", "on")
        if server_up():
            api("POST", "/api/settings", {"settings": {a.key: val}})
        else:
            config.update({a.key: val})
    cfg = config.load()
    cfg["library"] = library.root()
    cfg["inbox"] = config.inbox(cfg)
    print(json.dumps(cfg, ensure_ascii=False, indent=1))


def git(src, *args, timeout=180):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")  # soukromé repo bez přihlášení: chyba, ne viset na hesle
    return subprocess.run(["git", "-C", src] + list(args), capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=timeout, env=env)


def update_stop(text, code=3):
    print(text, file=sys.stderr)
    sys.exit(code)


def source_version(src):
    try:
        with open(os.path.join(src, "pult", "config.py"), encoding="utf-8") as f:
            for line in f:
                if line.startswith("VERSION = "):
                    return line.split('"')[1]
    except (OSError, IndexError):
        pass
    return ""


def cmd_update(a):
    """Nová verze Pultu z repozitáře, odkud byl nainstalovaný. Knihovna a nastavení zůstávají, cizí úpravy se nepřepíšou."""
    is_src = lambda p: p and os.path.isfile(os.path.join(p, "install.py")) and os.path.isfile(os.path.join(p, "pult", "server.py"))
    src = next((p for p in [a.source and os.path.abspath(os.path.expanduser(a.source)), service().get("source"),
                            os.path.expanduser("~/pult-source")] if is_src(p)), None)
    if not src:
        update_stop("Cannot find the folder Pult was installed from. Run: pult update --from FOLDER", 1)
    if not shutil.which("git"):
        update_stop("git is not installed, so Pult cannot update itself.", 1)
    if not os.path.exists(os.path.join(src, ".git")):
        update_stop("%s is not a git clone (installed from a zip?). Download the new version and run install.py again." % src, 1)
    dirty = git(src, "status", "--porcelain", "--untracked-files=no").stdout.strip()
    if dirty:
        update_stop("Not updated: %s has local changes. They were left untouched:\n%s" % (src, dirty))
    if git(src, "symbolic-ref", "-q", "HEAD").returncode:
        update_stop("Not updated: %s is not on a branch." % src)
    r = git(src, "fetch", "--quiet")
    if r.returncode:
        update_stop("Could not download the new version (no internet, or no access to the repository):\n%s" % r.stderr.strip()[-400:], 1)
    new = git(src, "rev-parse", "@{u}").stdout.strip()
    if not new:
        update_stop("Not updated: the branch in %s does not follow any repository." % src)
    old = git(src, "rev-parse", "HEAD").stdout.strip()
    base = git(src, "merge-base", "HEAD", "@{u}")
    log = ""
    if base.returncode:  # repozitář má přepsanou historii: staré commity zůstanou v záložní větvi
        backup = "before-update-" + time.strftime("%Y%m%d-%H%M%S")
        git(src, "branch", backup)
        if git(src, "reset", "--hard", "@{u}").returncode:
            update_stop("Not updated: could not switch %s to the new version." % src, 1)
        print("The repository history was rewritten; your previous state is kept in branch %s." % backup)
    elif old != new and base.stdout.strip() == old:
        log = git(src, "log", "--format=- %s", "-15", "%s..%s" % (old, new)).stdout.strip()
        r = git(src, "merge", "--ff-only", "--quiet", "@{u}")
        if r.returncode:
            update_stop("Not updated: %s" % r.stderr.strip()[-400:], 1)
    elif old != new and base.stdout.strip() != new:
        update_stop("Not updated: %s has its own commits that differ from the repository. They were left untouched." % src)
    head = git(src, "rev-parse", "HEAD").stdout.strip()
    target = source_version(src)
    pending = os.path.join(config.config_dir(), "update-pending")  # stažené, ale instalace nedoběhla: příště znovu
    if head == old and target == config.VERSION and not os.path.exists(pending):
        print("Pult is up to date (%s)." % config.VERSION)
        return
    with open(pending, "w", encoding="utf-8") as f:
        f.write(head)
    r = subprocess.run([sys.executable, os.path.join(src, "install.py"), "--no-open"], cwd=src, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=900)
    if r.returncode:
        update_stop("The new version was downloaded, but the install failed:\n%s" % ((r.stderr or r.stdout).strip()[-800:]), 1)
    os.remove(pending)
    print("Pult updated to %s. The library and settings are unchanged." % (target or head[:7])
          if target == config.VERSION else
          "Pult updated: %s -> %s. The library and settings are unchanged." % (config.VERSION, target or head[:7]))
    if log:
        print("What changed:\n%s" % log)


def cmd_url(a):
    cfg = config.load()
    print("On this computer: http://localhost:%d" % cfg["port"])
    if not cfg.get("share"):
        print("Network sharing is off (turn it on in Settings › Team or: pult settings share true).")
        return
    try:
        v = api("GET", "/api/settings")
        for u in v.get("invite") or []:
            print("Pro kolegy: %s" % u)
        print("Access code: %s" % cfg.get("access_code"))
    except OSError:
        print("Server is not running.")


def cmd_doctor(a):
    ok = True

    def line(good, text, fix=""):
        nonlocal ok
        ok = ok and good
        print(("✓ " if good else "✗ ") + text + (("\n    → " + fix) if (fix and not good) else ""))
    line(sys.version_info >= (3, 9), "Python %s" % sys.version.split()[0], "Needs Python 3.9 or newer.")
    ff, fp = config.tool("ffmpeg"), config.tool("ffprobe")
    line(bool(ff), "ffmpeg: %s" % (ff or "not found"), "macOS: brew install ffmpeg · Windows: winget install Gyan.FFmpeg")
    line(bool(fp), "ffprobe: %s" % (fp or "not found"), "Comes with ffmpeg.")
    if ff:
        r = library.run([ff, "-hide_banner", "-encoders"], timeout=20)
        line("libx264" in (r.stdout or ""), "ffmpeg can encode H.264 (libx264)", "Install a full ffmpeg build (brew / Gyan.FFmpeg).")
    lib = library.root()
    try:
        os.makedirs(lib, exist_ok=True)
        test = os.path.join(lib, ".zapis-test")
        open(test, "w").close()
        os.remove(test)
        line(True, "Library: %s" % lib)
    except OSError as e:
        line(False, "Library %s: %s" % (lib, e), "Choose another folder: pult settings library PATH")
    srv = server_up()
    line(bool(srv), "Server: %s" % (("running at %s" % base()) if srv else "not running"), "pult start")
    svc = service()
    again = "%s install.py" % ("py" if config.IS_WIN else "python3")
    line(bool(svc), "Starts at login: %s" % ("yes" if svc else "no"), "Run the installer again: " + again)
    if config.IS_MAC:
        line(bool(config.native_app()), "Native app: %s" % ("yes" if config.native_app() else "no"), "xcode-select --install, then run the installer again: " + again)
    print("\nEverything is OK." if ok else "\nSomething is missing, see above.")
    sys.exit(0 if ok else 1)


def cmd_open(a):
    if not server_up():
        start_server()
    if config.native_app():
        subprocess.run(["open", config.native_app()])  # na Macu vždy nativní aplikace, ne prohlížeč
        return
    webbrowser.open(base().replace("127.0.0.1", "localhost") + "/")


def cmd_reload(a):
    try:
        api("POST", "/api/command", {"cmd": "reload"})
        print("Sent")
    except OSError:
        print("Server is not running")


def main():
    p = argparse.ArgumentParser(prog="pult", description="Pult: image and video review (drawing, comments, team).")
    sub = p.add_subparsers(dest="cmd")
    pa = sub.add_parser("add", help="new batch in Pult")
    pa.add_argument("files", nargs="+")
    pa.add_argument("-t", "--title")
    pa.add_argument("--to", help="add to an existing batch (id)")
    pa.add_argument("--copy", action="store_true", help="copy the originals into the library")
    pa.add_argument("-m", "--message", help="short key note for the whole batch (the user sees it in Pult)")
    pa.add_argument("--item-note", action="append", metavar="N: TEXT", help="note for item #N (repeatable)")
    pa.add_argument("--name", action="append", metavar="[N:] NAME", help="short name of a variant, shown in Pult instead of the file name; \"2: Fast zoom\" for item #2, without a number for the next file in order (repeatable)")
    pa.add_argument("--stem", action="append", metavar="[N:]NAME=FILE", help="audio stem of a video (dialog, music, sfx…) so the reviewer can mix their volumes; without a number it goes to the first video added (repeatable)")
    pa.add_argument("--ask", action="append", metavar="[N:] QUESTION", help="a question for the user, answered right in Pult (repeatable)")
    pa.add_argument("--replaces", action="append", metavar="BATCH", help="this is a new version of BATCH: remove the old batch if nobody reviewed it (repeatable)")
    pa.add_argument("--wait", action="store_true", help="wait until previews are ready")
    pa.add_argument("--wait-max", type=int, default=900)
    pa.set_defaults(fn=cmd_add)
    pn = sub.add_parser("note", help="your note for a batch (or with -i for an item); empty text deletes it")
    pn.add_argument("batch")
    pn.add_argument("text")
    pn.add_argument("-i", "--item", type=int, help="item number (#N)")
    pn.set_defaults(fn=cmd_note)
    pnm = sub.add_parser("name", help="name of a variant (item #N) in a batch; empty text deletes it")
    pnm.add_argument("batch")
    pnm.add_argument("text")
    pnm.add_argument("-i", "--item", type=int, required=True, help="item number (#N)")
    pnm.set_defaults(fn=cmd_name)
    pq = sub.add_parser("ask", help="ask the user a question in Pult; they answer there (pult wait ends with the answer)")
    pq.add_argument("batch")
    pq.add_argument("text")
    pq.add_argument("-i", "--item", type=int, help="item number (#N)")
    pq.add_argument("-c", "--choice", action="append", metavar="OPTION", help="answer option shown as a button (repeatable)")
    pq.add_argument("--wait", action="store_true", help="wait for the answer and print it (run in the background)")
    pq.set_defaults(fn=cmd_ask)
    pse = sub.add_parser("stems", help="audio stems of a video (item #N) for the volume mixer; NAME= without a file deletes it")
    pse.add_argument("batch")
    pse.add_argument("stems", nargs="+", metavar="NAME=FILE")
    pse.add_argument("-i", "--item", type=int, default=1, help="item number (#N), default 1")
    pse.set_defaults(fn=cmd_stems)
    pu = sub.add_parser("update", help="update Pult to the newest version (keeps the library and settings)")
    pu.add_argument("--from", dest="source", metavar="FOLDER", help="the git clone Pult was installed from, if it cannot be found")
    pu.set_defaults(fn=cmd_update)
    px = sub.add_parser("dismiss", help="remove batches that were settled in the chat (refuses batches with someone's notes)")
    px.add_argument("batch", nargs="+")
    px.add_argument("-m", "--message", help="why, in a few words (the user sees it in Pult)")
    px.add_argument("--undo", action="store_true", help="put the batch back in To review")
    px.set_defaults(fn=cmd_dismiss)
    pd = sub.add_parser("dictation", help="microphone dictation: status | install | use PYTHON | model whisper-large|whisper-turbo|parakeet-v3|elevenlabs | key | on | off")
    pd.add_argument("action", nargs="?", default="status", choices=["status", "install", "use", "model", "key", "on", "off"])
    pd.add_argument("python", nargs="?")
    pd.add_argument("--json", action="store_true")
    pd.set_defaults(fn=cmd_dictation)
    pw = sub.add_parser("wait", help="wait for the batch review (run it in the background)")
    pw.add_argument("batch")
    pw.add_argument("--timeout", type=float, default=0, help="max hours (0 = no limit)")
    pw.set_defaults(fn=cmd_wait)
    pgd = sub.add_parser("guard", help="review guard for one Claude Code chat (run by the SessionStart/Stop hook)")
    pgd.add_argument("--session", help="chat session ID (otherwise read from the hook input)")
    pgd.set_defaults(fn=cmd_guard)
    ps = sub.add_parser("status", help="server and review status")
    ps.add_argument("--json", action="store_true")
    ps.set_defaults(fn=cmd_status)
    pr = sub.add_parser("reviews", help="new reviews")
    pr.add_argument("--json", action="store_true")
    pr.add_argument("--all", action="store_true", help="include archived")
    pr.set_defaults(fn=cmd_reviews)
    pv = sub.add_parser("archive", help="review handled (move to archive)")
    pv.add_argument("target")
    pv.add_argument("-m", "--message", help="briefly what is done (the user sees it in Pult)")
    pv.set_defaults(fn=cmd_archive)
    pg = sub.add_parser("progress", help="what you are working on right now (shown in Pult at the batch)")
    pg.add_argument("target", help="batch ID or review folder")
    pg.add_argument("text", nargs="?", default="")
    pg.add_argument("--done", action="store_true", help="hotovo (bez archivace revize)")
    pg.set_defaults(fn=cmd_progress)
    pst = sub.add_parser("settings", help="settings")
    pst.add_argument("key", nargs="?")
    pst.add_argument("value", nargs="?")
    pst.set_defaults(fn=cmd_settings)
    for name, fn, hlp in (("url", cmd_url, "adresy pro kolegy"), ("doctor", cmd_doctor, "kontrola instalace"),
                          ("open", cmd_open, "open Pult"), ("reload", cmd_reload, "reload Pult on all devices"),
                          ("start", lambda a: print("Running" if start_server() else "Could not start the server (pult doctor)."), "start the server"),
                          ("stop", lambda a: print("Stopped" if stop_server() else "Could not stop"), "stop the server"),
                          ("restart", lambda a: print("Running" if (stop_server() or True) and start_server() else "Failed"), "restart the server"),
                          ("version", lambda a: print("Pult %s" % config.VERSION), "verze")):
        sp = sub.add_parser(name, help=hlp)
        sp.set_defaults(fn=fn)
    a = p.parse_args()
    if not getattr(a, "fn", None):
        p.print_help()
        return
    a.fn(a)


if __name__ == "__main__":
    main()
