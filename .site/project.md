---
schemaVersion: 1
slug: omp-lane
title: "omp-lane"
tagline: "Policy-enforced $0-only and zero-data-retention model routing lanes for omp."
why: "Model routing conventions are easy to break accidentally when switching projects or testing prompts. omp-lane enforces hard $0-only or zero-data-retention provider-routing constraints per project at the request level."
kind: tool
tags: ["ai-agents", "privacy", "typescript"]
launched: 2026-08-21
links:
  repo: https://github.com/seanperkins/omp-lane
facts:
  platform: ["macOS", "Linux"]
  tech: ["TypeScript", "OpenRouter"]
  builtWith: "TypeScript, written with Claude Code"
---

- Routes omp sessions through policy-enforced `$0-only` or `zero-data-retention` lanes configured per project.
- Enforces routing via explicit OpenRouter provider-routing constraints rather than soft prompt conventions, failing closed if a model violates policy.
- Supports size tiers so you can switch capability levels without leaving your active safety or cost lane.
