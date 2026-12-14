<div align="center">

# 🪶 BB Persona Weaver

**Turn moments from roleplay into entries in your persona’s lorebook**

A SillyTavern extension · [Русский](README.md) / **English**

[Install](#installation) · [Quick start](#quick-start) · [User guide](docs/guide.en.md) · [What’s new](CHANGELOG.md#english)

</div>

Start with a few lines about your persona and discover the rest as you play. **Weaver** spots new details in your chat, shows the original dialogue and suggests updates to your lorebook.

[![Persona Weaver showing sources, lorebook sections, compression and automatic analysis](docs/assets/persona-weaver-github-en.png)](docs/assets/persona-weaver-github-en.png)

## How it works

> “Pass me the needle. Mum taught me to stitch wounds before I even started school.”

Your **Skills** entry already says “Knows how to set a splint.” Weaver might suggest this update.

> Knows how to set a splint. Her mother taught her to stitch wounds as a child.

Check the quote and who said it, then edit the wording. Saving updates the same entry. If you change your mind, you can restore the previous version from **History**.

- **Play at your own pace.** Pick a scene or trigger analysis after a message or token threshold. Autosave is a separate option.
- **Trim long entries.** Compare shorter versions with the originals and accept them individually.
- **Choose your model.** Use your current SillyTavern connection, a Connection Manager profile or a separate OpenAI-compatible API.

## Installation

In SillyTavern, open **Extensions → Install extension** and paste the repository URL.

```text
https://github.com/maxkara14/BB-Persona-Weaver
```

Confirm and reload the page. You’ll find Weaver in the **magic wand** menu.

## Quick start

The interface is in Russian. The labels below match what you’ll see on screen.

1. Open a saved chat, select your persona and launch **Persona Weaver**.
2. Choose a connection and model under **⚙**. Click **«Готово»** (Done).
3. Set the first and last message numbers under **«От»** (From) and **«До»** (To). Click **«Анализировать»** (Analyze).
4. Check the finding and its sources. Click **«Принять и сохранить»** (Accept and save). If your persona has no linked lorebook, Weaver creates and links one on the first save.

> [!NOTE]
> The selected model receives scene text and persona details. SillyTavern stores a separate API key in plain text in its settings. [More about connections](docs/guide.en.md#-connections)

---

**For players** · [User guide](docs/guide.en.md) · [Automation](docs/guide.en.md#-automatic-entries) · [History and undo](docs/guide.en.md#-scenes-history-and-recovery)

**For developers** · [ST integration](docs/integration-notes.md) · [Testing](docs/testing.md) · [Technical audit (RU)](AUDIT_REPORT.md)
