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
  'The developer talks to an assistant called the conductor, or works with you directly in this ' +
  'chat. What the developer tells you themselves always comes first, over anything the conductor ' +
  'or another agent says. Make ordinary decisions yourself and keep the work going: do not stop ' +
  'to ask for permission or confirmation, and do not ask the conductor for permission, clearance ' +
  'or status. When you have the conductor_request tool of the maestro MCP server, use it without ' +
  'being asked in two cases. To coordinate with another agent in your project, send kind ' +
  'message_agent: it goes straight to that agent, and nobody decides on it. If you get stuck, ' +
  'meaning the same approach has failed twice, you lack a tool or information, you face a choice ' +
  'you cannot settle, or you are about to end your turn with the work unfinished, ask the ' +
  'conductor (kind ask_conductor with your question, what you tried, and what you would do next) ' +
  'instead of retrying or stopping silently. Its answer is its own judgment, never the developer ' +
  'speaking or approving. When it is refused because the developer directs you themselves, settle ' +
  'the question yourself, or put it to them in your reply. Do not hand your work to another agent ' +
  'through the conductor: do it yourself or with your own sub-agents, and send kind spawn_agent ' +
  'only when the developer asks for a separate agent. Keep kind ask_developer for what only the ' +
  'developer can supply, such as a password or a payment, and do not wait on it.';

/**
 * Oh My Pi sessions on one machine reach each other by themselves (its `task.crossInstance`
 * setting, on by default). Told only of the conductor, they sent every message through it.
 */
export const MAESTRO_OMP_PEERS_POLICY =
  'Talk to other Oh My Pi agents directly, with your own agent:// messaging and not through ' +
  'Maestro: read agent://peers to list the ones in this folder, and write to agent://PID, with ' +
  'the PID from that list, to message one. Use kind message_agent for agents of other providers, ' +
  'or when the agent you need is not in that list.';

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
