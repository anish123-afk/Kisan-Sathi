---
description: Trigger ONLY when the user sends a voice note (audio message). Transcribes the voice note to text using faster-whisper, routes the transcribed query through the appropriate farming skill (irrigation, spraying, harvest, or sell), and converts the final reply to OGG/Opus using edge-tts so it is sent back as a voice note.
---

# Voice note handling

Use this workflow **only** when the farmer sends a voice note:

1. **Transcribe (`faster-whisper`):** Convert the incoming WhatsApp voice note
   (`audioMessage`) into text using `scripts/voice.py transcribe`.
2. **Route to the matching skill:** Based on the transcribed text, apply
   `irrigation`, `spraying`, `harvest`, or `sell` (along with `farmer_profiles`
   and `fertilizer_details` in `memory.db`).
3. **Keep the reply to 2–3 short lines (final answer only):**
   - Give **only** the final decision/answer and the main reason in 2–3 short,
     natural spoken sentences in the farmer's language.
   - No headings, no bullet points, no markdown formatting, and no extra
     explanations.
4. **Synthesize (`edge-tts` → OGG/Opus):** Convert the reply text into an
   OGG/Opus audio file (`scripts/voice.py tts`) and send it back to the farmer
   as a WhatsApp voice note (`ptt: true`, `audio/ogg; codecs=opus`).
