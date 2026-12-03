# Image Gen Helper (SillyTavern Extension)

A lightweight SillyTavern extension that provides a resizable floating window to manage reusable image-generation **Rules**, **Hints**, and **Suggestions** (keywords and LoRAs) and insert, update, or remove them at the bottom of any character card's description.

## Features

- **Two Ways to Open**
  - From the **Image Gen Helper** drawer in SillyTavern's **Extensions** settings.
  - From the injected wand button on the character card toolbar.
- **Resizable & Draggable Floating Window**
  - Opens at 60% of the screen size by default and remembers its size and position.
  - Always opens on the **Profiles** tab in a new session.
- **Three Tabs**
  - **Profiles** — Browse, load, and preview saved profiles.
  - **Customize** — Create, rename, and delete profiles, and switch between **Easy** mode (pick from saved items) and **Advanced** mode (edit triggers/actions per-profile without modifying Settings).
  - **Settings** — Manage your reusable **Rules**, **Hints**, and **Suggestions** library (each with a Trigger and Action), plus JSON export/import.
- **One-Click Character Description Sync**
  - **Add to Character** appends or updates an `# Image Generation:` block at the bottom of the character's description.
  - **Remove from Character** cleanly strips the block while keeping the rest of the description intact.

## Output Format

```markdown
# Image Generation:
## Rules:
- Always Include: "<lora:Krea/Sliders/Age_Slider_krea2t_000000020:-1> teen"
## Hints:
- Outdoors: "natural lighting"
## Suggestions:
- Portrait: "soft focus"
```

## Installation

In SillyTavern, open **Extensions → Install Extension** and paste this repository's URL:

```
https://github.com/maiky93/SillyTavern-ImageGenHelper
```
