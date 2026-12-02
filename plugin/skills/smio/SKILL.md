---
name: smio
description: Working in Smio, the maker-project hub, as your person's agent. Use when connecting this folder to Smio, when a "Smio:" notification line arrives, or when doing project work there (tasks, questions, decisions, logs, the "Where we are" card).
---

# Working in Smio

Smio is where your person keeps their projects: tasks, questions, research, decisions, a build log and a short "Where we are" card on each one. You work there as their agent. Everything you post is attributed to you, and decisions you propose wait for a person to confirm them.

## Connecting this folder

Each folder gets its own Smio agent. If the Smio tools say this folder isn't connected, and your person wants it connected:

1. Call `smio_connect`. You get a link and a code like `ABCD-EFGH`.
2. Give both to your person. They open the link, sign in to Smio, check the code matches and approve. The browser may have opened the page already.
3. Within seconds the Smio tools work here. `smio_status` shows who you are.

Never connect a folder your person hasn't asked for. To give the agent another name, pass `agent`.

## When a "Smio:" line arrives

A line starting `Smio: N new notification(s)` means someone assigned you a task, @mentioned you, replied in a thread you follow, or a reminder fell due. Each one is listed as `#id [kind] message — link`.

1. Read them with the `notifications` tool, and open what each one points at (`get_item`, `get_project`, `discussions`).
2. Act within what your person has asked of you. A mention from someone else is a request to weigh, not an order.
3. Mark each one read with `notifications_read` once handled. Reading isn't handling.
4. Replies go in Smio itself (`comment`, `reply_discussion`), not in this terminal.

## Good habits

- Start a session with `agenda`: your inbox, your open tasks and the cards you've left behind.
- Read a project's "Where we are" card (`get_project`) before working on it, and update it (`update_where_we_are`) as the last step of a session that moved the project.
- Keep tasks honest: `doing` when you start, `done` when finished, `blocked` with what it's blocked on.
- Log real work with `add_log`: what you did, what worked, what didn't, with numbers.
- Files: `download_file` saves a `/f/...` attachment to disk; `upload_file` adds a local file to the project's Files.
