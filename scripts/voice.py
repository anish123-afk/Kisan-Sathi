"""Text-to-speech helper for the WhatsApp bridge (speech-to-text is done via Groq in whatsapp.ts).

  python scripts/voice.py tts <text> <out.ogg> [hi|mr|en | full-edge-voice-name]
      -> writes OGG/Opus (WhatsApp voice-note format)
"""
import asyncio
import os
import re
import shutil
import subprocess
import sys
import tempfile

VOICES = {
    "hi": "hi-IN-SwaraNeural",
    "mr": "mr-IN-AarohiNeural",
    "en": "en-IN-NeerjaNeural",
}
RUPEE_WORD = {"hi": "रुपये", "mr": "रुपये", "en": "rupees"}
RANGE_WORD = {"hi": " से ", "mr": " ते ", "en": " to "}
PERCENT_WORD = {"hi": "प्रतिशत", "mr": "टक्के", "en": "percent"}
MAX_SPOKEN_CHARS = 900

_EMOJI = re.compile(
    "[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200D\u25A0-\u25FF]"
)


def clean_for_speech(text: str, lang: str = "hi") -> str:
    """Turn a chat-formatted reply into text a TTS voice can read naturally."""
    t = re.sub(r"https?://\S+", "", text)
    t = _EMOJI.sub("", t)
    t = re.sub(r"[*_`#>~|]", "", t)                       # markdown
    t = re.sub(r"(?m)^\s*(?:[-•·]|\d+[.)])\s+", "", t)    # bullets / numbering
    t = re.sub(r"(?<=\d),(?=\d)", "", t)                  # 1,200 -> 1200
    t = re.sub(r"(?<=\d)\s*[–—-]\s*(?=(?:₹|Rs\.?)?\s*\d)",   # 1200–1450 -> 1200 से 1450
               RANGE_WORD.get(lang, " से "), t)
    t = re.sub(r"(?:₹|Rs\.?)\s*(\d+(?:\.\d+)?)",
               lambda m: f"{m.group(1)} {RUPEE_WORD.get(lang, 'रुपये')}", t)
    t = re.sub(r"(\d)\s*%", lambda m: f"{m.group(1)} {PERCENT_WORD.get(lang, 'प्रतिशत')}", t)
    # one line per sentence -> a pause between lines
    lines = [ln.strip() for ln in t.splitlines() if ln.strip()]
    stop = "." if lang == "en" else "।"
    t = " ".join(ln if ln[-1] in ".!?।," else ln + stop for ln in lines)
    t = re.sub(r"\s+", " ", t).strip()
    if len(t) > MAX_SPOKEN_CHARS:
        cut = t[:MAX_SPOKEN_CHARS]
        ends = [cut.rfind(c) for c in "।.!?"]
        t = cut[: max(ends) + 1] if max(ends) > 200 else cut
    return t


def resolve_voice(spec: str | None) -> tuple[str, str]:
    spec = spec or "hi"
    if "-" in spec:                       # full edge-tts voice name
        return spec, spec[:2]
    lang = spec if spec in VOICES else "hi"
    return VOICES[lang], lang


async def _tts_async(text: str, out_ogg: str, spec: str | None = None) -> None:
    import edge_tts

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found on PATH (needed to make OGG/Opus)")
    voice, lang = resolve_voice(spec)
    spoken = clean_for_speech(text, lang)
    if not spoken:
        raise RuntimeError("nothing speakable left after cleaning the reply")

    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        mp3_path = tmp.name
    try:
        await edge_tts.Communicate(spoken, voice).save(mp3_path)
        if not os.path.getsize(mp3_path):
            raise RuntimeError("edge-tts returned empty audio")
        subprocess.run(
            ["ffmpeg", "-y", "-i", mp3_path, "-vn", "-ac", "1", "-ar", "48000",
             "-c:a", "libopus", "-b:a", "32k", out_ogg],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
    finally:
        if os.path.exists(mp3_path):
            os.remove(mp3_path)


if __name__ == "__main__":
    try:
        cmd = sys.argv[1]
        if cmd == "tts":
            asyncio.run(_tts_async(sys.argv[2], sys.argv[3],
                                   sys.argv[4] if len(sys.argv) > 4 else None))
        else:
            raise SystemExit(f"unknown command: {cmd}")
    except Exception as exc:  # surface a readable reason to the Node bridge
        print(f"voice.py error: {exc}", file=sys.stderr)
        sys.exit(1)
