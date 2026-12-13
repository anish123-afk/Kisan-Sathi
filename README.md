# Kisan Saathi (किसान साथी)

## Problem statement

A small farmer has to decide every morning whether to irrigate, spray, harvest or sell. The information needed is scattered, often old and sometimes unreliable: rain forecasts, mandi prices, pesticide label rules and WhatsApp forwards. A wrong call costs real money. Kisan Saathi is an [eve](https://eve.dev) agent that gives the farmer a short, clear answer with its reason, on WhatsApp, in Hindi, Marathi or English.

## How to run

### 1. Requirements

- Node.js 26.x and npm
- An [OpenRouter](https://openrouter.ai) API key (language model)
- A [data.gov.in](https://data.gov.in) API key (mandi prices)
- For WhatsApp voice notes: a [Groq](https://console.groq.com) API key, Python 3, `ffmpeg` and `edge-tts`

### 2. Install

```bash
npm install
pip install edge-tts   # voice replies only
```

### 3. Set environment variables

Copy `.env.example` to `.env.local` in the project root and fill in the values:

```bash
cp .env.example .env.local
```

The main variables are:

```bash
OPENROUTER_API_KEY=
DATA_GOV_IN_API_KEY=
NOMINATIM_USER_AGENT=   # e.g. KisanSaathi/1.0 (you@yourdomain.in)
GROQ_API_KEY=           # voice notes only
```

Use a real contact email in `NOMINATIM_USER_AGENT`. OpenStreetMap rejects placeholder addresses.

Optional variables:

| Name | Purpose |
|---|---|
| `ALLOWED_NUMBERS` | Comma-separated phone numbers allowed to message the bot |
| `OSRM_USER_AGENT` | User-Agent for road distance requests |
| `EVE_URL`, `EVE_TOKEN` | Connect the WhatsApp bridge to a non-local agent |
| `PYTHON_BIN` | Path to Python |
| `GROQ_STT_MODEL`, `WHISPER_LANGUAGE` | Speech-to-text settings |
| `GEOCODE_CACHE_DIR`, `GEOCODE_MIN_INTERVAL_MS`, `OSRM_MIN_INTERVAL_MS` | Caching and rate limits |

### 4. Start the agent

```bash
npm run dev
```

This opens the eve terminal chat, where you can ask farming questions.

### 5. Connect WhatsApp

In a second terminal:

```bash
npm run whatsapp
```

Scan the QR code from **WhatsApp → Linked Devices → Link a Device**. Then message the linked number, or use "Message Yourself".

If `ALLOWED_NUMBERS` is not set, the bot replies to **every** one-to-one chat on the linked account.

| Command | Effect |
|---|---|
| `/new` | Starts a fresh session and keeps saved details |
| `/reset` | Deletes saved details and history |

Onboarding and scheduled messages work only through WhatsApp, not the terminal chat.

### 6. Run tests

```bash
npm test
npm run typecheck
```

## What we have built

### Four daily decisions

Each decision has its own skill in `agent/skills/`.

| Decision | What the agent checks |
|---|---|
| **Irrigation** | Rain chance in the next 6 and 24 hours, crop watering interval, last irrigation date, the farmer's own soil observation |
| **Spraying** | 7-day gap between sprays, rain-free hours, wind speed (waits at 15 km/h or more) |
| **Harvest** | Pre-harvest interval (PHI) first, then recent mandi price. Price never overrides the label rule |
| **Selling** | Official mandi prices with their date and age, road distance, transport at an assumed ₹100 per km, net profit when quantity is given |

### Tools

| Tool | Source |
|---|---|
| `get_coordinates` | OpenStreetMap Nominatim |
| `get_precipitation_probability` | Open-Meteo forecast |
| `get_wind_speed` | Open-Meteo forecast |
| `get_irrigation_status` | Rules in `config/crop-water.json` and `config/thresholds.json` |
| `get_mandi_prices` | data.gov.in (Agmarknet) |
| `get_nearest_district` | District list and OSRM road distance |

### eve features used, and why

| Feature | Why |
|---|---|
| **Instructions** | Sets the tone, language and trust rules: never invent numbers, treat forwards as unverified, never go against a pesticide label |
| **Dynamic instructions** | Adds the farmer's profile and recent conversation to each turn |
| **Skills** | Keeps each decision's steps separate and loads them only when needed |
| **Tools** | Gets weather and prices from real sources instead of model memory |
| **Memory** | Stores farmer details and up to 6 recent turns in SQLite |
| **Channels** | A custom `threads` channel connects WhatsApp to the agent |
| **Schedules** | Prepares a morning advice message and an evening check-up |

### WhatsApp experience

- **Onboarding:** asks one question at a time for name, village, crop, land area, last irrigation, PHI days, rain-free hours and last spray.
- **Voice notes:** Groq Whisper converts speech to text, and `edge-tts` speaks the reply in Hindi, Marathi or English.
- **Morning message:** drafted at 05:00 and sent at 05:30 (IST).
- **Evening check-up:** at 17:50, asks what was done in the field and updates the records.

Times are set in `config/time.json`. `eve dev` does not fire schedules by itself, so during development the WhatsApp bridge triggers them.

The bridge clears the model's session history before each new message. This keeps the prompt small, and saved memory supplies the context.

### Example conversations

These lines are the fixed replies written in the code.

**Onboarding**

```
Farmer: नमस्ते
Bot:    आपका नाम क्या है?
Farmer: रमेश
Bot:    आपका गाँव या शहर कौन-सा है?
```

**Evening check-up**

```
Bot:    नमस्ते! आज आपने खेत में क्या किया? (जैसे: सिंचाई की, बारिश हुई, या खाद/दवाई का छिड़काव किया?)
Farmer: आज सिंचाई की
Bot:    धन्यवाद! आपकी जानकारी अपडेट कर दी गई है। अगर आपको किसी भी प्रकार की मदद चाहिए तो बताएं।
```

### Known limitations

- Transport cost is an estimate, not a real tempo quote.
- Weather forecasts are probabilities and mandi prices can be days old. The final decision is the farmer's.

### Data attribution

Geocoding data © OpenStreetMap contributors. Weather data by [Open-Meteo.com](https://open-meteo.com) (CC BY 4.0).
