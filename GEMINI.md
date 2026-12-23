# Lekka - Gemini Context

Read [README.md](./README.md) and `docs/` (`ledger-flows.md`, `ai-skills.md`, `cache-sync.md`, `durable-writes.md`, `push-notifications.md`) for full architecture and security details.

## Overview
Single-user personal expense tracker with Gmail receipt ingestion, rule + Groq AI categorization, MongoDB ledger, and an encrypted Android app.

## Stack & Structure
- `app/`: React + Vite + Capacitor 6 Android app (`app/android/`, `app/src/`). Encrypted local cache & outbox protected by Android Keystore AES-GCM + PIN/biometrics; FCM push notifications.
- `backend/`: Node.js + Express + TypeScript (`src/controllers/`, `src/models/`, `src/services/` for Groq AI, Gmail IMAP, Tesseract.js OCR, rule engine).

## Security & Env Vars (never commit `.env`)
- Backend expects `PORT`, `MONGODB_URI`, `GROQ_API_KEY`, `LEKKA_API_SECRET`, `CRON_SECRET`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `TARGET_SENDER_EMAILS`, `INGESTION_CRON_SCHEDULE`.
- AI assistant is strictly read-only against the ledger (`AiReference.tsx`, `ChatComposer.tsx`).
