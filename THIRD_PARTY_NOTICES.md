# Third-party notices

## herdr-web-ui

Parts of the terminal attachment (`src/pane-attachments.mjs`, `src/output-window.mjs`,
`src/attach-output.mjs`, `public/secret-prompt.js`, `public/xterm-terminal.js`,
`public/terminal-widths.js`), the Claude and Codex conversation readers (`src/conversation/pages.mjs`,
`src/conversation/claude.mjs`, `src/conversation/codex.mjs`, `src/conversation/monitor.mjs`, and the Codex
rollout fixtures in `test/conversation-codex.test.mjs`), the Chat lens (`public/chat/chat-view.js`,
`public/chat/chat-view.css`, `public/chat/markdown.js`, `public/chat/diff.js`, `public/chat/work-blocks.js`,
`public/chat/conversation-refresh.js`), the prompt cards (`src/prompt/screen.mjs`, `src/prompt/claude.mjs`,
`src/prompt/codex.mjs`, `src/prompt/fallback.mjs`, `src/prompt/service.mjs`, `public/chat/prompt-card.js`,
`public/chat/prompt-card.css`, and the Claude and Codex screens in `test/prompt-claude.test.mjs`,
`test/prompt-codex.test.mjs` and `test/fixtures/codex-prompt.mjs`), the editable extra-keys bar
(`public/key-bar-preference.js`, `public/key-bar.css`), the per-pane composer drafts
(`public/composer-draft-preference.js`) and the xterm composition patch
(`vendor/xterm/xterm-5.5.0-ime.patch`, applied by `scripts/build-xterm.mjs`) are adapted from herdr-web-ui,
https://github.com/devswha/herdr-web-ui

MIT License. Copyright (c) 2026 devswha. Permission is hereby granted, free of
charge, to any person obtaining a copy of this software and associated documentation files
(the "Software"), to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do so, subject to
the following conditions: The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED
"AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.

## Ovis

The Kiro program mark (the `kiro` entry of `AGENT_MARKS` in `public/app/sidebar-rows.js`), the
Antigravity conversation reader (`src/conversation/agy.mjs`, from `server/agy.ts`) and the
record shapes of its test (`test/conversation-agy.test.mjs`) are adapted from Ovis,
https://github.com/devswha/ovis

In `public/chat/chat-activity.js`, the pending message's timing (`PENDING_MS`,
`PENDING_CLOCK_MS`, from `src/lib/sentWaiting.ts`) and the long user message fold
(`USER_FOLD_LINES`, `USER_FOLD_CHARS`, `foldsUserMessage`, from `src/lib/userMessageFold.ts`,
itself adapted from t3code's `shouldCollapseUserMessage`, https://github.com/pingdotgg/t3code,
MIT, Copyright (c) 2026 T3 Tools Inc.) are adapted from Ovis at revision
`527e93bde58369bdce2248f7f89274e9f2086ac8`, https://github.com/devswha/ovis

The Codex `shell_command` verb, the `exec` script that applies a patch reading as an edit, and the
work rows that read as the agent's own
sentence about a call (`toolVerb` and `isToolNarration` in `public/chat/work-blocks.js`, drawn by
`public/chat/chat-view.js`) are adapted from Ovis, https://github.com/devswha/ovis --
`src/lib/toolVerbs.ts` and the `WorkRow` of `src/components/ChatView.tsx`.

The local-image rules of the chat's Markdown (`chatImageTarget` in `public/chat/markdown.js`, from
`src/lib/markdownImages.ts`) and the gallery stepping and arrow-key arithmetic of the chat's image viewer
(`wrapIndex` and `arrowAction` in `public/chat/image-viewer.js`, from `src/lib/imageViewer.ts`) are adapted
from Ovis, https://github.com/devswha/ovis

The reading of Claude Code's Code Mode in the chat (`src/conversation/claude-code-mode.mjs`, from
`server/claude-code-mode.ts`) and the review of several answers read from a screen whose question tabs
scrolled away, with its answer list (`claudeReviewAnswers` and `joinWrapped` in `src/prompt/claude.mjs`),
are adapted from Ovis at revision `07bbd38`, https://github.com/devswha/ovis

MIT License. Copyright (c) 2026 devswha. Same permission notice and warranty disclaimer as above.

## xterm.js and its addons

`public/vendor/xterm.mjs` and `public/vendor/xterm.css` contain xterm.js 5.5.0,
@xterm/addon-fit, @xterm/addon-unicode-graphemes, @xterm/addon-web-links and @xterm/addon-webgl,
https://github.com/xtermjs/xterm.js

MIT License. Copyright (c) 2017-2019, The xterm.js authors; Copyright (c) 2014-2016,
SourceLair Private Company; Copyright (c) 2012-2013, Christopher Jeffrey. Same permission
notice and warranty disclaimer as above.

## node-pty

`@lydell/node-pty` repackages node-pty (MIT, Copyright (c) 2012-2015 Christopher Jeffrey,
Copyright (c) 2016 Microsoft Corporation), https://github.com/microsoft/node-pty

## Lobe Icons

The marks that stand for Claude Code, Codex, Antigravity, Cursor, Pi, GitHub Copilot, Devin, Kimi, Kilo Code,
Hermes Agent, Qoder, Qwen, Mastra and Grok (`public/app/agent-icons.js`) are the SVG artwork from
`@lobehub/icons-static-svg` 1.102.0, https://github.com/lobehub/lobe-icons, copied as path data and brand colours.
The logos themselves are trademarks of their owners and are shown only to name the program they stand for.

MIT License. Copyright (c) 2023 LobeHub. Same permission notice and warranty disclaimer as above.
