---
schemaVersion: 1
slug: omp-lane
title: "omp-lane"
tagline: "Policy-enforced $0-only and zero-data-retention model lanes for omp over OpenRouter."
why: "Keeping an AI coding session strictly free or strictly zero-data-retention is easy to violate by accident when switching models. omp-lane enforces OpenRouter provider-routing policies per project with automatic small, medium, and large size tiers."
kind: tool
tags: ["cli", "ai-agents", "openrouter"]
launched: 2026-08-22
links:
  repo: https://github.com/seanperkins/omp-lane
cover: ./cover.png
coverAlt: "omp-lane hero showing the free, free-zdr, and zdr policy lanes alongside verified router-level 404 fail-closed enforcement over OpenRouter."
screenshots:
  - src: ./shots/enforcement.png
    alt: "Request-time enforcement pipeline showing CLI/project precedence, live OpenRouter model and ZDR endpoint feeds, before_provider_request guardrails, local engine fallback tail, and size tier mapping."
    device: desktop
palette:
  source: "docs/hero.png (deep slate-teal #0b1215 and privacy mint #2dd4bf, plus light counterpart)"
  light:
    ground: "#f2f8f8"
    surface: "#ffffff"
    ink: "#102026"
    muted: "#455d66"
    rule: "#c8dce0"
    accent: "#0f766e"
  dark:
    ground: "#0b1215"
    surface: "#131e24"
    ink: "#ebf5f7"
    muted: "#9cb5bd"
    rule: "#263942"
    accent: "#2dd4bf"
facts:
  platform: ["macOS", "Linux"]
  tech: ["TypeScript", "Bun", "OpenRouter"]
  license: MIT
  builtWith: "TypeScript and OpenRouter routing policies, written with Claude Code"
---

- Enforces three OpenRouter policy lanes (`free`, `free-zdr`, and `zdr`) on every request via `before_provider_request` so non-compliant calls fail closed with HTTP 404 instead of silently billing or logging prompts.
- Derives lane membership and `small`/`medium`/`large` size tiers from live OpenRouter model and ZDR endpoint feeds—probing `:free` endpoints to drop retired variants.
- Supports per-project `.omp/lane` pinning, in-session `/lane` switching, `Ctrl+P` tier cycling, and local engine fallback chains (`lm-studio`, `llama.cpp`, `ollama`).
