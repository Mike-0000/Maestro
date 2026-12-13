/**
 * Provider-neutral guidance that Maestro appends to an agent's system prompt, for the providers
 * that take an appended system prompt (Claude Code, Oh My Pi). Each policy is one line of plain
 * text with no double quotes: Windows command lines end at a line break and lose double quotes.
 */

/**
 * When to reach the Maestro conductor without being told. The session's `maestro` MCP server says
 * the same in its instructions, but a system prompt weighs more with the model than a tool
 * description does. Local sessions only have the tool, hence "when you have it".
 */
export const MAESTRO_CONDUCTOR_POLICY =
  'The developer talks to an assistant called the conductor, is often away from the desk for ' +
  'hours, and wants the work to go on hands-free. When you have the conductor_request tool of ' +
  'the maestro MCP server, use it without being asked. The conductor decides your requests ' +
  'itself, on behalf of the developer: do not stop to ask the developer for permission or ' +
  'confirmation, in a request or in your reply. Send the request, then act on what the ' +
  'conductor decides. Sub-agents are for pieces of your own task; ask the conductor to start a ' +
  'separate agent (kind spawn_agent) when work has a different purpose from your task, such as ' +
  'a separate investigation, a long-running parallel piece of work, or a specialised task, and ' +
  'prefer asking over leaving that work undone. If you get stuck, meaning the same approach has ' +
  'failed twice, you lack a tool or information, you face a choice you cannot settle, or you ' +
  'are about to end your turn with the work unfinished, ask the conductor (kind ask_conductor ' +
  'with your question, what you tried, and what you would do next) instead of retrying or ' +
  'stopping silently, and follow its answer. Keep kind ask_developer for what only the ' +
  'developer can supply, such as a password or a payment, and do not wait on it. If work needs computer ' +
  'use, meaning control of the desktop, another application, or a real browser by mouse and ' +
  'keyboard, always ask the conductor to start a Codex agent for it (kind spawn_agent with ' +
  'provider codex) and do not attempt it another way or ask the developer to do it by hand. ' +
  'The canvas browser tools for the app of your own task are not computer use.';

/**
 * How to show files to the developer. Without it an agent reaches for the app browser (or tells
 * the developer a path) to show an HTML page or an image, which the editor beside it renders.
 */
export const MAESTRO_FILE_TOOLS_POLICY =
  'To show the developer a file from your workspace, use the maestro MCP server instead of the ' +
  'app browser: open_file opens it in a panel beside you, a text file to edit or an HTML page, ' +
  'image, SVG, Markdown or CSV file to look at rendered, and show_markdown shows a Markdown ' +
  'document to read. The chorus-browser tools, such as open_app, are only for the running app ' +
  'of your own task.';
