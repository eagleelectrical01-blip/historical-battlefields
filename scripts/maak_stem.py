#!/usr/bin/env python3
"""
maak_stem.py - make the human voice recordings for Historical Battlefields of South Africa.

Same idea as Leesmaatjie: Microsoft's neural voice (via the free edge-tts package) reads every
battlefield once, and the app plays the saved MP3 files instead of the phone's robot voice.

Run it from the repo folder (the one that contains index.html):

    pip install edge-tts
    python scripts/maak_stem.py --toets        (makes 4 sample voices to listen to)
    python scripts/maak_stem.py                (makes all the recordings)

Options:
    --voice en-ZA-LukeNeural      choose another voice (default is Ryan, British English, male)
    --rate -5%                   speak a little slower (+10% = faster)
    --clean                      delete recordings that are no longer needed
    --toets                      voice samples only, into scripts/voice-test/

Re-running is cheap: clips that already exist are skipped. Only new or changed battlefields
are recorded. Changing --voice or --rate re-records everything.
"""
import argparse
import asyncio
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "battles.json"
AUDIO = ROOT / "audio"
MANIFEST = AUDIO / "manifest.json"
TEST_DIR = Path(__file__).resolve().parent / "voice-test"

DEFAULT_VOICE = "en-GB-RyanNeural"
SAMPLE_VOICES = ["en-ZA-LeahNeural", "en-ZA-LukeNeural", "en-GB-SoniaNeural", "en-GB-RyanNeural"]
LABELS = {
    "en-ZA-LeahNeural": "Leah (South African English)",
    "en-ZA-LukeNeural": "Luke (South African English)",
    "en-GB-SoniaNeural": "Sonia (British English)",
    "en-GB-RyanNeural": "Ryan (British English)",
}
SYSTEM_PHRASES = {"tour_started": "Tour mode started. I will tell you when you are near a battlefield."}


def spoken(text: str) -> str:
    """Tidy text so the voice reads it the way a person would say it."""
    t = text
    t = re.sub(r"\s*/\s*", " and ", t)                          # Bloukrans / Weenen -> Bloukrans and Weenen
    t = re.sub(r"\s*[—]\s*", ", ", t)                       # long dash -> pause
    t = re.sub(r"(?<=\d)\s*[–‒-]\s*(?=\d)", " to ", t)  # 4,000-7,000 -> 4,000 to 7,000
    t = re.sub(r"(?<=[A-Za-z])\s*–\s*(?=[A-Z])", " to ", t)  # February-March -> February to March
    t = re.sub(r"(\d)\+", r"\1 plus", t)                         # 300+ -> 300 plus
    t = re.sub(r"\b(\d[\d,.]*)\s?km\b", r"\1 kilometres", t)
    t = re.sub(r"\bWWI\b", "World War One", t)
    t = re.sub(r"\bWWII\b", "World War Two", t)
    t = re.sub(r"\bZAR\b", "Z A R", t)
    t = re.sub(r"\s*\(([^)]*)\)", r", \1,", t)                   # (1510) -> , 1510,
    t = re.sub(r",\s*,", ",", t)
    t = re.sub(r",\s*\.", ".", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def battle_text(b: dict) -> str:
    name = spoken(b["name"]).rstrip(",. ")
    desc = spoken(b.get("description", "")).strip()
    return name + ". " + desc if desc else name + "."


def slug(s: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s[:48] or "clip"


def file_name(name: str, voice: str, rate: str, text: str) -> str:
    h = hashlib.sha1(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:8]
    return f"{slug(name)}-{h}.mp3"


async def make_one(edge_tts, text, voice, rate, out: Path, tries=4):
    last = None
    for n in range(tries):
        try:
            tmp = out.with_suffix(".part")
            await edge_tts.Communicate(text, voice, rate=rate).save(str(tmp))
            if tmp.stat().st_size < 500:
                raise RuntimeError("audio file came back empty")
            tmp.replace(out)
            return None
        except Exception as e:  # network hiccup: wait and try again
            last = e
            await asyncio.sleep(2 * (n + 1))
    return last


async def run_pool(edge_tts, jobs, voice, rate, workers=3):
    """jobs: list of (key, text, path). Returns (done, failed) where failed is [(key, error)]."""
    q = asyncio.Queue()
    for j in jobs:
        q.put_nowait(j)
    total, state = len(jobs), {"n": 0}
    failed = []

    async def worker():
        while True:
            try:
                key, text, path = q.get_nowait()
            except asyncio.QueueEmpty:
                return
            err = await make_one(edge_tts, text, voice, rate, path)
            state["n"] += 1
            if err:
                failed.append((key, err))
                print(f"  [{state['n']}/{total}] FAILED  {key}: {err}")
            else:
                print(f"  [{state['n']}/{total}] {key}")

    await asyncio.gather(*[worker() for _ in range(workers)])
    return total - len(failed), failed


def load_edge():
    try:
        import edge_tts  # noqa
        return edge_tts
    except ImportError:
        print("The edge-tts package is not installed. Run this once, then try again:\n\n    pip install edge-tts\n")
        sys.exit(1)


def do_samples(edge_tts, rate):
    battles = json.loads(DATA.read_text(encoding="utf-8"))
    pick = next((b for b in battles if "Isandlwana" in b["name"]), battles[0])
    text = battle_text(pick)
    TEST_DIR.mkdir(exist_ok=True)
    jobs = [(LABELS.get(v, v), text, TEST_DIR / f"{v}.mp3") for v in SAMPLE_VOICES]

    async def go():
        for v, job in zip(SAMPLE_VOICES, jobs):
            done, failed = await run_pool(edge_tts, [job], v, rate, 1)
    asyncio.run(go())
    print(f"\nListen to the files in {TEST_DIR}")
    print("Then run the real thing with the one you like, for example:")
    print("    python scripts/maak_stem.py --voice en-GB-SoniaNeural")
    print("When you are done choosing you can delete the voice-test folder.")


def main():
    ap = argparse.ArgumentParser(description="Make the human voice recordings for the app.")
    ap.add_argument("--voice", default=DEFAULT_VOICE)
    ap.add_argument("--rate", default="+0%")
    ap.add_argument("--clean", action="store_true")
    ap.add_argument("--toets", action="store_true")
    a = ap.parse_args()

    if not DATA.exists():
        print(f"Cannot find {DATA}. Run this from the repo folder that holds index.html.")
        sys.exit(1)
    edge_tts = load_edge()
    if a.toets:
        do_samples(edge_tts, a.rate)
        return

    battles = json.loads(DATA.read_text(encoding="utf-8"))
    AUDIO.mkdir(exist_ok=True)
    old = {}
    if MANIFEST.exists():
        try:
            old = json.loads(MANIFEST.read_text(encoding="utf-8"))
        except Exception:
            old = {}

    clips, jobs = {}, []
    for b in battles:
        text = battle_text(b)
        fn = file_name(b["name"], a.voice, a.rate, text)
        clips[b["name"]] = fn
        if not (AUDIO / fn).exists():
            jobs.append((b["name"], text, AUDIO / fn))
    system = {}
    for k, text in SYSTEM_PHRASES.items():
        fn = file_name("sys-" + k, a.voice, a.rate, text)
        system[k] = fn
        if not (AUDIO / fn).exists():
            jobs.append(("(" + k + ")", text, AUDIO / fn))

    print(f"Voice: {a.voice}   rate: {a.rate}")
    print(f"{len(clips)} battlefields, {len(jobs)} to record, {len(clips) + len(system) - len(jobs)} already done.")
    failed = []
    if jobs:
        _, failed = asyncio.run(run_pool(edge_tts, jobs, a.voice, a.rate))

    bad = {k for k, _ in failed}
    manifest = {
        "voice": a.voice,
        "label": LABELS.get(a.voice, a.voice),
        "rate": a.rate,
        "made": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "clips": {n: f for n, f in clips.items() if (AUDIO / f).exists()},
        "system": {k: f for k, f in system.items() if (AUDIO / f).exists()},
    }
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")

    keep = set(manifest["clips"].values()) | set(manifest["system"].values())
    pat = re.compile(r"^[a-z0-9-]+-[0-9a-f]{8}\.mp3$")
    orphans = [p for p in AUDIO.glob("*.mp3") if pat.match(p.name) and p.name not in keep]
    if orphans and a.clean:
        for p in orphans:
            p.unlink()
        print(f"Removed {len(orphans)} old recordings.")
    elif orphans:
        print(f"{len(orphans)} old recordings are no longer used. Run again with --clean to delete them.")

    size = sum(p.stat().st_size for p in AUDIO.glob("*.mp3")) / 1e6
    print(f"\nDone. {len(manifest['clips'])} of {len(clips)} battlefields have a human voice. Audio folder: {size:.1f} MB.")
    if bad:
        print(f"{len(bad)} failed (network?). Run the same command again and only those will be redone.")
        sys.exit(2)


if __name__ == "__main__":
    main()
