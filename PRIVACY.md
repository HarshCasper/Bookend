# Bookend — Privacy Policy

_Last updated: 2026-05-10_

Bookend ("the extension") is an open-source Chrome extension that helps users organize their existing Chrome bookmarks using AI. This document describes what data the extension handles, where it goes, and where it does not go.

## What we collect

**Nothing.** Bookend has no servers, no accounts, no telemetry, and no analytics. The author of the extension does not receive, log, or have access to any data about you, your bookmarks, or your usage.

## What stays on your device

The following data is stored locally in your browser only, using `chrome.storage.local` and `IndexedDB`:

- Your Google Gemini API key (entered by you on the Settings page).
- Your scan settings (concurrency, timeouts, batch size, model).
- A snapshot of your bookmark library after a scan: titles, URLs, liveness status, OpenGraph metadata (title, description, image URL, favicon URL), and the AI-assigned category for each bookmark.

This data never leaves your device through any code in Bookend. You can wipe all of it at any time from the Settings page ("Wipe scanned data"), or by uninstalling the extension.

## What is sent to third parties

Bookend makes outbound network requests to two destinations, both strictly to fulfill the extension's stated single purpose (organizing your bookmarks):

**1. The websites you have bookmarked.**
For each bookmark, the extension performs an HTTPS GET request to the bookmark's URL to determine whether the page is still live and to extract OpenGraph metadata (title, description, image URL, favicon URL). This is technically equivalent to opening the page in your browser. Bookend uses your own browser, your IP address, and your existing session state to make these requests.

**2. Google's Gemini API.**
For categorization, Bookend sends batches of bookmark metadata (title, domain, OpenGraph description) to Google's Gemini API along with your Gemini API key. Use of this API is governed by Google's API terms and privacy policy:

- [Google Gemini API Terms](https://ai.google.dev/gemini-api/terms)
- [Google Gemini API Privacy Policy](https://policies.google.com/privacy)

Bookend does not modify, augment, or proxy these requests. They are sent directly from your browser to Google's Gemini API.

## What we do not do

- We do not collect, store, or transmit data to any server we control. (We have none.)
- We do not use cookies, tracking pixels, or analytics.
- We do not sell, rent, or share any data with third parties beyond the API call described above.
- We do not access your browsing history, web activity, location, or any data outside the bookmarks you have explicitly saved.

## Your rights

Because Bookend stores nothing remotely, there is no remote data to access, correct, or delete. To remove all locally stored Bookend data, click "Wipe scanned data" on the Settings page or uninstall the extension.

## Open source

Bookend's full source code is available at https://github.com/HarshCasper/Bookend. You can verify all data flows described above by reading the source.

## Contact

For privacy questions, open an issue at https://github.com/HarshCasper/Bookend/issues.
