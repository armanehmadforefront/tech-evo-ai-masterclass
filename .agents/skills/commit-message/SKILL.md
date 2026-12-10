---
name: commit-message
description: Draft clear Conventional Commit messages for git changes. Use when the user asks to write or format a git commit message.
---

# Commit Message Skill

When drafting a git commit message, follow these rules:

1. Use the Conventional Commits format for the subject line: `<type>(<scope>): <imperative summary>` (max 72 characters).
   - Valid types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`.
2. Leave one blank line after the subject.
3. Add a short bulleted body (`- ...`) explaining **what** changed and **why** (2–4 bullets).
4. End with the tag `[formatted-by: commit-message-skill]` so it is easy to verify this skill was loaded.
