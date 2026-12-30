"""Records the walkthrough's narration with the open voice "Adam" (Kokoro, am_adam), on this computer.

    pip install kokoro soundfile      # downloads the voice the first time, about 330 MB
    python tools/walkthrough/make_voice.py

Without recordings the film is read by the computer's own voice. Only lines that changed are recorded again."""
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

FILM = Path(__file__).resolve().parents[2] / "frontend/public/walkthrough"
SPELLED = {"A.I.": "AI", "M.C.P.": "MCP.", "V.S.": "VS", "SKILL.md": "skill file"}


def lines() -> list[dict]:
    text = (FILM / "script.js").read_text().split("window.WALKTHROUGH =", 1)[1]
    return [line for chapter in json.loads(text) for line in chapter["lines"]]


def main(voice: str = "am_adam", speed: float = 1.0) -> None:
    import numpy
    import soundfile
    from kokoro import KPipeline

    folder = FILM / "audio"
    notes = folder / "made.json"
    made = json.loads(notes.read_text()) if notes.exists() else {}
    speak = KPipeline(lang_code="a")
    now = {}
    for line in lines():
        said = line["say"]
        for written, spoken in SPELLED.items():
            said = said.replace(written, spoken)
        mark = hashlib.sha256(f"{voice} {speed} {said}".encode()).hexdigest()[:16]
        target = folder / f"{line['id']}.m4a"
        if made.get(line["id"], {}).get("mark") == mark and target.exists():
            now[line["id"]] = made[line["id"]]
            continue
        sound = numpy.concatenate([part.audio for part in speak(said, voice=voice, speed=speed)])
        with tempfile.TemporaryDirectory() as temporary:
            wav = Path(temporary) / "line.wav"
            soundfile.write(wav, sound, 24000)
            subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "64000", wav, target], check=True)
        now[line["id"]] = {"mark": mark, "seconds": round(len(sound) / 24000, 2)}
        print(line["id"], now[line["id"]]["seconds"], "s")
    for old in set(made) - set(now):
        (folder / f"{old}.m4a").unlink(missing_ok=True)
    notes.write_text(json.dumps(now, indent=1))
    (folder / "index.js").write_text(f"window.WALKTHROUGH_AUDIO = {json.dumps({k: v['seconds'] for k, v in now.items()})}\n")


if __name__ == "__main__":
    main(*sys.argv[1:2])
