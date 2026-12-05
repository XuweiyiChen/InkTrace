# How it works

Three promises shape InkTrace. This page explains how each one is kept.

1. Every character has an author you can trust.
2. You can stop the agent, and take back exactly what it did, without hurting anyone else's work.
3. A signature can be traced to a person, a moment and a version of the document.

## The pieces

```text
browser (CodeMirror + pdf.js) ─┐
agent worker (a Yjs client)    ├── y-websocket ──▶ room server ──▶ PostgreSQL: update log, sessions, identities, tasks, receipts, signatures
another browser ───────────────┘                     │
                                                     ├──▶ blob store: images and other binary files, by sha256
                                                     └──▶ TeX toolchain in bubblewrap: latexmk, pandoc
```

| Folder | Role |
| --- | --- |
| `packages/document-core` | the document model, shared by everyone: files, authorship, revert plans, LaTeX helpers, signature spots, engine detection |
| `services/server` | the room server, REST API, accounts and roles, TeX toolchain, signing and evidence |
| `services/agent-worker` | the agent: claims a task, opens a one-time session, edits, commits receipts |
| `apps/web` | the browser app |
| `packages/i18n` | interface languages |

## One shared source

A project is one **room**: a Yjs document with

- `files`: a map from a stable file id to `{ path, text }` for text files, or `{ path, blob: { sha256, bytes, mime } }` for binary ones;
- `meta`: the main file and the preferred engine.

The room is the only place text lives. The PDF, the Word export, the outline and the search index are all derived from it and never written back. File ids are stable, so renaming a file keeps its history and authorship.

## Authorship you can trust

Yjs gives every inserted character an item id `(client, clock)`. InkTrace makes the **client** part mean something:

- Each connection belongs to a **session**: a person, or one agent task. The server hands out sessions after checking the person's role.
- The first write from a session binds its Yjs client id to that session. A write that uses someone else's client id closes the connection.
- Read-only sessions (signers and viewers) are closed if they try to write at all.
- The server's own writes, such as imports, uploads, reverts and signatures, go through a session too, so they are attributed like everything else.

Authorship of any character is then a lookup: item id → client → session → person (or task → the person who assigned it). That is what colors the source, what the PDF hover shows, and what the history lists.

To place source text on the PDF, InkTrace projects the source to the text a reader would see. It then finds that text in the PDF's text layer, using a little context on each side to pick the right occurrence.

## Stop and revert

An agent task gets a fresh session. Every operation it performs is checked against a **precondition**, namely the text it expects to find, and leaves a **receipt** recording the items it inserted and deleted.

- **Stop** revokes the task's sessions. The server refuses anything they send afterwards; nothing depends on the agent cooperating.
- **Revert** works on item ids, not on a text diff. It deletes the task's characters that are still visible, and puts back the characters the task deleted, in the same place. Characters written by other people are never touched, even if they sit inside the agent's text; those spots are flagged for review.

The tests replay hundreds of random interleavings of agent and human edits and check that a revert never removes a human's character.

## The agent and its model

The agent worker claims one task at a time. Find and replace needs no model. Any other request becomes an `edit` task.

**In a copy of the paper.** Claude Code, Codex and a person's own key (Anthropic, OpenAI, OpenRouter) work in a copy of the paper's text files, kept for each person and paper (`~/.inktrace/agent` on a person's computer, a temporary folder on a server). Before each request the copy is made the same as the paper. The agent reads and edits the files with its own tools, as many steps as it needs: Claude Code gets only its file tools (`--tools Read,Edit,Write,Glob,Grep`, which cannot read outside the copy); Codex runs with its shell and web search off and writes only inside the copy; a model with a key gets the worker's file tools (list, read, search, edit, write). InkTrace's own tools reach it through an MCP server the agent program starts (`mcp-proxy.ts`): typeset the copy, read a page, read Word, PDF and .doc files, the earlier conversation, the proposals, put decisions to the person, notes, preferences, figures, the bid check, a tender's requirements, the library. When it finishes, the worker compares the copy with the text it was made from (`textChanges`, a line diff grown into lines that occur once) and hands the differences to the server, which places them in the live text and splits them into word-level proposals as before; new text files are created. Its last message is the reply.

**One conversation per paper.** The agent goes on in the conversation it had in this paper: Claude Code with `--resume`, Codex with `exec resume`, a model with a key from its saved messages (older requests kept as request and answer). A new request tells it only what happened since: what became of its last proposals, what was said, which files changed. If the conversation is gone it starts a new one and is told everything; **New conversation** in the chat does that on purpose. Besides its notes on each paper and the person's preferences, it keeps **skills**: ways of working it proposes (`skill_propose`) and the person approves; each brief lists the approved ones, and the agent reads one (`skill`) when it applies.

**Thin on a person's computer.** What the agent is told (`POST /v1/tasks/:id/brief`), which tools it has and what they do (`GET /v1/tasks/:id/tools`, `POST /v1/tasks/:id/tool`) come from the server (`agent-brief.ts`), so better instructions and new tools need no new desktop app. The agent on a computer only makes the copy, runs the program and hands back the changes. The MCP server reads the person's token from a file only they can read, never from a command line. What the person writes while the agent works comes back with the result of its next InkTrace tool.

**The older way.** Small local models (Ollama, an OpenAI-compatible server) and older agents get one prompt with the request and as many files as fit, and answer with JSON: a reply and edits, each an exact `find` → `replace`, in up to eight steps with the same tools for looking and typesetting. Edits that don't match the text, or fall outside a selection, are dropped. The answer can also hold new files (a figure's `data.json` and `plot.py`); they are created as operations with receipts, and a revert deletes them again.

**What the agent remembers, and how it looks.** Each prompt carries the person's preferences (for all their papers), the agent's notes on this paper for this person, the newest messages of their conversation in this paper (numbered), and the proposals waiting. The notes are short plain text the agent rewrites as it finishes a request; every change is a new revision, and one based on an older revision is refused, so a person's own edit always wins. Older messages are not cut to a line: the agent finds them with a history tool. Its tools for looking (read, search, outline, history) run on the server, so a new kind of file needs no new agent: files that are not text are listed by name, and read turns Word and OpenDocument into LaTeX (pandoc) and a PDF into text (pdftotext), once per content, read-only.

Where a task runs depends on its model. Tasks for a person's key run on the server's worker, which fetches the key (sealed with AES-256-GCM under a key derived from the server secret) only while that task runs. Tasks for "my computer" wait for that person's own worker: `npm run agent` on their machine, signed in with a personal token whose hash is stored. It claims only that person's tasks, uses the models that machine has, and reports them in a heartbeat. The desktop app (`apps/desktop`, Tauri) runs the same agent as a background process: the server's page asks the server for that person's agent token and hands it to the app, which keeps it in a file only that account can read and restarts the agent when it stops. The page may call the app only from the server it was set to, and the app opens other sites in the browser.

## Review

In review mode the worker writes nothing. It hands the edits to the server, which finds each `find` in the live text (exactly, or allowing different spacing) and splits it into pieces with a word-level diff (`Intl.Segmenter`, so Chinese and Japanese split into words). Each piece is stored as a **proposal** with Yjs relative positions for its start and end, so it follows other people's typing. A proposal is **stale** when the text between its anchors no longer reads as the original.

- **Accept** is one server-side write under a fresh session of the agent task, with a receipt, exactly like a direct agent write; the proposal records who accepted it. So authorship, the PDF hover, stop and revert work the same for reviewed and direct edits.
- **Reject with a comment** starts a `revise` task: the model sees its old proposal, the comment and the paragraph as it is now, and proposes again. The new proposal replaces pending ones it overlaps.
- **Stop** and **Revert** discard proposals that were not decided.

## Bids

A bid (标书) is written as data and text. `bid/info.json` holds the project and the bidder and lists the volumes (each its own main file, compiled and exported on its own); `bid/prices.json` the price tables; `bid/requirements.json` what the tender asks for (▲/★ terms, scoring items, what makes a bid invalid, the parts, the qualifications). Every snapshot made for typesetting or export adds `bid/fields.tex` from them (`packages/document-core/src/bid.ts`): commands for the fields, the cover, the price tables with their totals and the amount in RMB capitals, the scoring index and the response tables. So a name, a number or a total is written once. `\Req{id}` marks where a requirement is answered; the scoring index gets its pages from those labels.

A first list of requirements is found in the tender by rules (`tender.ts`): its text as the server reads it (Word through pandoc, an old .doc through a small Python reader of the compound file, a PDF through pdftotext) becomes rows of cells, and rows with ▲/★, a scoring table's rows with points, and the lists after "…下列情形…无效", "投标文件组成" and "资格要求" become items. The agent checks and completes it against the tender. The check before a bid goes out (`bidcheck.ts`) is rules only: answers to ▲ terms and parts, negative deviations, prices over their caps or not adding up, prices in other volumes, covers, project numbers and dates, signatures and seals, expired material, and, if asked, each volume typeset (errors, page references that did not resolve).

The library keeps a person's scans and texts with the dates they expire (large images are shrunk to A4 at 300 dpi with Pillow). Putting one in a bid copies it to `materials/` with one system write and lists it in `bid/materials.json`, which the check reads. Word export writes in the pages and numbers of references from the typeset run's `.aux`, turns PDF scans into page pictures, signatures and seals into pictures, and `\newpage` into page breaks (a pandoc Lua filter). Old Word files are imported through LibreOffice where the server has it.

## Figures

A figure is a folder `figures/<name>/` with `data.json` (columns, rows, and the look) and `plot.py`, both ordinary text in the shared document. The server builds a figure by copying the folder into a job directory and running `python plot.py` in the same bubblewrap sandbox as LaTeX, with a matplotlib environment bound read-only. Builds are cached by the hash of the folder's files. The standard `plot.py` also writes a PNG preview and the layout: where the title, labels, legend and every data point landed, in fractions of the figure, plus the axes' limits and scales.

The figure editor sends its current `data.json` to be built, so the preview is the real output, and uses the layout to make the picture editable: a dragged point is turned back into a value through the axes' scale, a dragged legend into anchor coordinates. Every change is a minimal line edit to `data.json` in the Yjs document, so collaboration, authorship, review and GitHub treat figures like any text. Before each compile the server rebuilds figures whose files changed and writes the PDF into the project (one system write per figure, only when the bytes differ; the PDF metadata has no dates, so the same input gives the same file). When the agent touches a figure, the worker builds its version before handing the edits over, and sends a failure back to the model, twice at most.

## GitHub

A project can follow one branch of a GitHub repository, optionally one folder of it, through GitHub's REST API with a person's token; nothing is cloned. Files are compared by git blob hash, so only changes travel. The link stores the commit last synced and each file's hash at that commit.

- **Pull** compares GitHub's tree, the project, and the last synced hashes. Files GitHub changed alone are taken; files both changed are merged line by line (a three-way merge over a Myers diff), and lines both sides changed keep InkTrace's version and are listed as conflicts. All of it is one system write, applied as line edits so untouched lines keep their authors.
- **Push** refuses while there are conflicts or when GitHub moved since the last sync. It uploads the changed files as blobs, builds a tree on top of the last one, commits with the pusher as author (their GitHub identity when they connected one) and a message listing who wrote and which agent tasks ran, and moves the branch forward only (never a force push).

## Compiling

The server writes the project to a build folder and runs `latexmk` inside **bubblewrap**:

- **No network.** TeX Live and pandoc are mounted read-only, and only the job folder is writable. Time, memory and file size are limited, and shell escape is off.
- **The engine:**
  - a `% !TeX program = …` line wins, including the `-dev` formats;
  - otherwise a package that needs a particular engine (`\RequireLuaTeX`, `luatexja`, `fontspec` on pdfLaTeX …) decides;
  - otherwise the project setting.
- **The folder:** InkTrace counts which folder the main file's `\input`, `\documentclass`, `\bibliography` and graphics paths resolve from (the project root, or the main file's own folder), runs there, and searches the other one too.
- **Fonts and caches.** LuaTeX reads a shared font index from the TeX tree, built by `scripts/setup-tex.sh`, and writes its per-run cache into the job folder.

**Tagged documents.** When the main file's `\DocumentMetadata` turns on tagging (a PDF that screen readers can follow), a compile while editing is a draft: latexmk runs TeX with `-pretex` code that adds `tagging=off` as the last metadata key, which wins. The pages look the same and each pass is about a third faster. The PDF a person downloads is compiled with tagging, in a folder of its own, so neither undoes the other's `.aux` files.

Results are cached by the content of the project, and one document compiles at a time. Each PDF keeps its SyncTeX file next to it, so a point on a page leads back to a file and line: the server runs `synctex edit` in the same sandbox and maps the path back into the project.

### Fast preview

A LuaLaTeX project's compile keeps snapshots of TeX: LuaTeX loads `assets/tex/inktrace-snap.lua` first, which forks the running TeX at `\begin{document}` and about every second of typesetting after that. Each copy waits in the sandbox. When the text changes, the server finds the newest copy that has not read the changed text yet and tells it to go on with the new text, into its own folder. It stops as soon as a page and everything TeX will build on (registers, material read but not on a page yet, float queues, marks, where every file is read) match the original run again. Only the pages in between are sent, as a small PDF made with qpdf; the browser puts them in place of the old ones. A one-word change in a 43-page tagged paper shows in about two seconds instead of forty.

The whole compile still runs behind it and is what counts: its pages carry fingerprints, and when they match what a preview showed, nothing is downloaded again. Changes near definitions (`\newcommand`, `\setlength`, `\usepackage` …), to images or packages, or before `\begin{document}` go straight to the whole compile. The document cannot reach the forking code: without shell escape, LuaTeX's startup empties the `ffi` library right after the script has taken what it needs. Snapshots need the bubblewrap sandbox and Linux, and hold memory: the most recent project keeps its own, others are dropped beyond 30% of the machine's memory.

Word import runs pandoc with a custom template and a Lua filter. The document's language is read from its script and from Word's `w:lang` tags, and the LaTeX setup matches it (see [Languages](user-guide.md#languages)). Word export uses the original `.docx` as the style reference when there is one.

## Signing

`findSignSpots` scans the source for labels like "Signature:", "Seal:" or "Date:", in all the interface languages, followed by a blank (underscores, `\underline{\hspace{…}}`, a rule, or the end of a line). It uses the same rules on the server, in tests and in the browser.

Signing a spot is one server-side write, made as the signer:

1. The fresh photo is checked for quality: exactly one face, large enough, sharp, well lit. It is then compared with the enrolled face using OpenCV YuNet and SFace, and a cosine similarity of 0.42 or more is a match.
2. The image is stored, and `\InkSign{image}{name · time · record}` (or `\InkStamp` for a seal) replaces the blank. A following date blank gets `\InkDate{…}`, written the way the document's language writes dates.
3. A record goes into the evidence table: who, when (in UTC and local time), the face score, the photo's hash, the document's hash, the spot, the client address, and the hash of the previous record. Its own hash covers all of these.

Undoing a signature is a new record, not a deletion. Verifying the chain recomputes every hash from the first record on.

## Languages

Interface text is written in Chinese in the code, as `tr('…')` in the browser and `L('…')` on the server. The Chinese text is the key into one JSON catalog per language. The server keeps messages as keys with parameters until it knows who is reading: an error, an agent reply or a compile message is rendered in each reader's language, and the key also serves as a stable `code` for programs. See [Translating](translating.md).
