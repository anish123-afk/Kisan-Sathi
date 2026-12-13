---
description: Trigger ONLY when the user sends a voice note (audio message). Transcribes the voice note to text using Groq Whisper, routes the transcribed query through the appropriate farming skill (irrigation, spraying, harvest, or sell), and converts the final reply to OGG/Opus using edge-tts so it is sent back as a voice note.
---

# Voice note handling

Use this workflow **only** when the farmer sends a voice note:

1. **Transcribe:** Convert the incoming WhatsApp voice note (`audioMessage`)
   into text.
2. **Route to the matching skill:** Based on the transcribed text, apply
   `irrigation`, `spraying`, `harvest`, or `sell` (along with `farmer_profiles`
   and `fertilizer_details` in `memory.db`).
3. **Synthesize (`edge-tts` → OGG/Opus) — voice note only:** Convert the reply
   text into an OGG/Opus audio file (`scripts/voice.py tts`) and **always**
   send the reply back to the farmer **only as a WhatsApp voice note**
   (`ptt: true`, `audio/ogg; codecs=opus`), never as a text message.
4. **Final output format:** Final output of the voice note should be in voice    note only
