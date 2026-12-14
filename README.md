# HarFinX

**Har**ness for **Fin**ance e**X**perts: an open-source (MIT) AI agent harness for financial analysts, running on your own computer. It is built on the Pi agent core (`pi-ai` + `pi-agent-core`), works with different models, and is local-first.

> Early stage (v0.0.1). Expect rough edges, and check any figure against its cited source.

## What it does

Put filings and reports (10-K, 10-Q, earnings releases) in one folder and ask questions about them in a terminal chat or in a local web page. The agent finds the right pages, reads them, and answers with citations.

- **Cited figures.** Every figure in an answer is a quote from a page the model read, a calculator result, or a number from your question. Each one carries a mark such as `[1]` that leads to the file, page and row. A figure that cannot be traced is left out.
- **Exact arithmetic.** The model never does maths itself. A decimal calculator does, using standard finance formulas (margins, liquidity, leverage, growth, returns) kept in an editable `formulas.json`.
- **Local first.** It runs with a local model through Ollama, so nothing leaves your machine. Remote models (Anthropic, Amazon Bedrock) are optional.
- **Safe by default.** The model can read one workspace folder and nothing else. Every question has limits, text inside files is treated as data, and every session is written to a local audit log.
- **Optional extras.** Facts saved across chats, your own procedures as skills, and token tracking with limits.

Text-based PDFs only for now. Excel and HTML filings are not supported yet.

## How it compares

Same question, three tools, 15 Nov 2026: *Which business segment of 3M was the most profitable in 2022?* The harness had the 3M 2022 10-K in its workspace.

![Google, Bing and HarFinX answering the same question](assets/comparison-3m-segment.png)

| | Answer | Checked against the filing (10-K p.25) | Shows where it read it |
|---|---|---|---|
| Google AI Overview | Health Care, $1.876 billion | Segment right, figure wrong (printed: $1,815 million) | Links to a website |
| Bing AI Overview | Safety and Industrial | Wrong (it earned $1,199 million) | Links to websites, no figures |
| HarFinX (local model) | Health Care, $1,815 million | Right | File, page and the matching row |

One question is an illustration, not a benchmark.

## Getting started

You need:
- **Node.js 22** or newer.
- **[Ollama](https://ollama.com)**, with the default model: `ollama pull gemma4:12b` (about 8 GB; fits a 12 GB GPU).
- **A 16k context window in Ollama.** Set the user environment variable `OLLAMA_CONTEXT_LENGTH=16384` **and** the "Context length" in the Ollama app's settings, then restart Ollama. The harness warns you if the two disagree.

```
npm install
copy .env.example .env
npm start             # the chat in this terminal
npm run ui           # the same, in a web page (the same as npm start -- --ui)
```

Both modes use the same settings (`.env`), the same engine and the same folders. Your files live in workspaces: one folder each under `workspaces/`. The chat opens `workspaces/default` (created on first run); `npm start -- --workspace acme` opens `workspaces/acme`. Put your PDFs there and ask, for example: *What was the company's net working capital at the end of 2021?* For a single answer without the chat, use `npm start -- "your question"`.

In chat:

| Command | What it does |
|---|---|
| `/files` | List the workspace and the filing each PDF is |
| `/model` | List the models you can use, local and remote, or switch to another Ollama model (a number, a name such as `gemma`, or `provider/model`). Any other model needs a new chat with `--model` |
| `/usage` | Tokens used (input and output), context window, limits |
| `/context` | How much of the earlier conversation the model sees |
| `/formulas`, `/skills`, `/facts` | What the calculator, skills and saved facts have loaded |
| `/settings` | Every setting and where it came from |
| `/new`, `exit` | Clear the conversation; quit (Ctrl+C stops an answer) |

## The web page

`npm run ui` (the same as `npm start -- --ui`) prints an address to open in your browser. The page runs on `127.0.0.1` only, and the address carries a one-off token (`UI_PORT` in `.env` changes the port). When you open a session you pick the model, from every model you can use: the models installed in Ollama, plus a remote model whenever its key is set in `.env`. The model stays with the session. The page lists every workspace under `workspaces/`: pick or name one, drop your PDFs on it, and ask. The answer is formatted, with its figure marks linked to the citations at the right, and "View page" draws the cited PDF page. Settings are the same as in the chat. When a session runs on a remote model, the page says so in its top bar, and your questions and the files it reads are sent to that provider.

## How answers are checked

- **Before an answer is shown**, each figure is checked against the pages read, the calculator and your question. If one cannot be traced, the model gets one chance to fix it. Anything still untraced is left out, with a note.
- **Under the answer**, the references give the file, page, heading, units and matching row of each figure. For a calculation, they give the formula and the rows its inputs came from.
- **Traceable is not the same as right.** A citation shows that a figure was printed or calculated. It does not show that the row, period or definition is the one you meant, so confirm it on the page.

## Settings

Settings live in `.env`, and `.env.example` explains every option. The ones you are most likely to change:

- `OLLAMA_MODEL`: the local model. `--model <name>` on the command line picks the model for one run from every model you can use: a short name (`gemma`, `qwen`), an Ollama tag, or `provider/model`, for example `npm start -- --model bedrock/us.amazon.ergo-1.0`.
- `PROVIDER`: `ollama` (default), `anthropic` or `bedrock`. The model backend of the terminal chat, and the one the web page preselects; the page can start a session on any model you can use.
- `FACTS=ask|auto`: keep cited figures and your `/remember` notes for later chats. They are stored in `.harfinx/` inside the workspace.
- `SKILLS_DIR`: a folder of your own procedures, written as Markdown in the open Agent Skills format. Skills hold instructions only and cannot change a safety rule.
- `TOKEN_LIMIT_QUESTION`, `TOKEN_LIMIT_SESSION`: caps on token use (off by default).

## Privacy

- **With Ollama, everything stays on your machine.** No attribution headers are sent.
- **With a remote model**, your prompts leave your machine, and so do the workspace files the model reads. The harness says so when it starts. Put only files you mean to share in the workspace. Remote models are less tested than local ones.
- **The audit log** (`audit/`) holds your questions, answers and what was read, so treat it like your data.

## More

- **Evaluation:** `eval/` runs questions from the public FinanceBench sample through the real CLI. It downloads the dataset on demand, and the scores are not comparable to published results.
- **Code:** `src/` holds the harness (`engine.ts` does the work around one question, `tools/`, `documents/` reads PDFs, `calc/` is the calculator). `src/ui/` is the web page (the server, and `src/ui/page/` the page). Tests are in `test/` (the page's in `test/ui/`); run them with `npm test` (no model needed).
- **License:** MIT, see [LICENSE](LICENSE). Licences of dependencies: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
