import { beforeEach, describe, expect, it } from 'vitest';
import {
  developerPromptedSince,
  developerSubmissionsSince,
  developerTypedSince,
  developerTyping,
  forgetDeveloperTyping,
  lastDeveloperKeystroke,
  noteConductorSubmit,
  noteDeveloperChatPrompt,
  noteDeveloperInput,
  noteDictatedText,
  noteUnsentMessage,
  onDeveloperPrompt,
  resetDeveloperTyping,
} from './developer-typing';

const SESSION = 'proj:task:conv';

beforeEach(() => resetDeveloperTyping());

describe('developer typing record', () => {
  it('records keystrokes under the conversation the PTY session belongs to', () => {
    noteDeveloperInput(SESSION, 'h', 1_000);
    noteDeveloperInput(SESSION, 'i', 1_200);
    expect(lastDeveloperKeystroke('conv')).toBe(1_200);
    expect(developerTypedSince('conv', 1_100)).toBe(true);
    expect(developerTypedSince('conv', 1_200)).toBe(false);
    expect(developerTyping('conv')).toEqual({
      lastKeystrokeAt: 1_200,
      lastKeyWasSubmit: false,
      lastSubmitAt: null,
      draft: 'text',
      unsentText: true,
    });
    expect(lastDeveloperKeystroke('other')).toBeNull();
  });

  it("ignores the terminal's own reports to the program", () => {
    const reports = [
      '\x1b[I', // focus in
      '\x1b[O', // focus out
      '\x1b[12;40R', // cursor position
      '\x1b[?62;22c', // device attributes
      '\x1b[>0;276;0c',
      '\x1b[?2004;1$y', // mode report
      '\x1b[<0;10;5M\x1b[<0;10;5m', // SGR mouse
      '\x1b[M !!', // X10 mouse
      '\x1b]11;rgb:0000/0000/0000\x1b\\', // background color
      '\x1b]10;rgb:ffff/ffff/ffff\x07',
      '\x1bP1+r544e=787465726d\x1b\\', // capability answer
      '\x1b[?1u', // keyboard protocol flags
    ];
    for (const report of reports) noteDeveloperInput(SESSION, report, 5_000);
    expect(developerTyping('conv')).toBeNull();
  });

  it('counts keys mixed with reports', () => {
    noteDeveloperInput(SESSION, '\x1b[Ia', 5_000);
    expect(lastDeveloperKeystroke('conv')).toBe(5_000);
  });

  it('tracks whether typed text is still unsent', () => {
    noteDeveloperInput(SESSION, 'fix it', 1);
    expect(developerTyping('conv')?.unsentText).toBe(true);
    noteDeveloperInput(SESSION, '\r', 2);
    expect(developerTyping('conv')).toMatchObject({
      unsentText: false,
      lastKeyWasSubmit: true,
      lastSubmitAt: 2,
    });

    noteDeveloperInput(SESSION, 'ab', 3);
    noteDeveloperInput(SESSION, '\x7f\x7f', 4);
    expect(developerTyping('conv')?.unsentText).toBe(false);

    noteDeveloperInput(SESSION, 'again', 5);
    noteDeveloperInput(SESSION, '\x03', 6); // Ctrl+C clears the input
    expect(developerTyping('conv')?.unsentText).toBe(false);

    noteDeveloperInput(SESSION, 'again', 7);
    noteDeveloperInput(SESSION, '\x15', 8); // Ctrl+U
    expect(developerTyping('conv')?.unsentText).toBe(false);

    noteDeveloperInput(SESSION, 'again', 9);
    noteDeveloperInput(SESSION, '\x1b', 10);
    noteDeveloperInput(SESSION, '\x1b', 400); // Esc twice clears it in Claude Code
    expect(developerTyping('conv')?.draft).toBe('empty');
  });

  it('shrinks the draft with Backspace, Ctrl+W and Alt+Backspace; an emptied one is no draft', () => {
    noteDeveloperInput(SESSION, 'fix the', 1);
    noteDeveloperInput(SESSION, '\x17', 2); // Ctrl+W: "fix "
    expect(developerTyping('conv')?.draft).toBe('text');
    noteDeveloperInput(SESSION, '\x17', 3); // ""
    expect(developerTyping('conv')).toMatchObject({ draft: 'empty', unsentText: false });

    noteDeveloperInput(SESSION, 'go on', 4);
    noteDeveloperInput(SESSION, '\x1b\x7f', 5); // Alt+Backspace: "go "
    noteDeveloperInput(SESSION, '\x7f\x7f', 6); // "g"
    expect(developerTyping('conv')).toMatchObject({ draft: 'empty', unsentText: false });

    noteDeveloperInput(SESSION, '   ', 7);
    expect(developerTyping('conv')?.draft).toBe('empty');
  });

  it('follows the length through cursor moves, but not a word deletion after one', () => {
    noteDeveloperInput(SESSION, 'abc', 1);
    noteDeveloperInput(SESSION, '\x1b[D\x1b[D', 2); // Left twice
    noteDeveloperInput(SESSION, '\x7f\x1b[3~', 3); // Backspace and Delete: one character left
    expect(developerTyping('conv')?.draft).toBe('empty');
    noteDeveloperInput(SESSION, 'more text', 4);
    noteDeveloperInput(SESSION, '\x1b[H\x17', 5); // Home, then Ctrl+W
    expect(developerTyping('conv')?.draft).toBe('unknown');
  });

  it('loses track on keys that rewrite the input, until it is certainly emptied', () => {
    const rewriting = {
      'Up (history)': '\x1b[A',
      'Down (history)': '\x1b[B',
      'application-mode Up': '\x1bOA',
      Tab: '\t',
      'Ctrl+R': '\x12',
      'Escape once': '\x1b',
      'kitty Tab': '\x1b[9u',
    };
    for (const [name, key] of Object.entries(rewriting)) {
      resetDeveloperTyping();
      noteDeveloperInput(SESSION, 'draft text', 1);
      noteDeveloperInput(SESSION, key, 2);
      expect(developerTyping('conv'), name).toMatchObject({ draft: 'unknown', unsentText: false });
      // Typing more does not make it known again.
      noteDeveloperInput(SESSION, 'more', 3);
      expect(developerTyping('conv')?.draft, name).toBe('unknown');
      noteDeveloperInput(SESSION, '\x15', 4);
      expect(developerTyping('conv')?.draft, name).toBe('empty');
    }
  });

  it('reads kitty-encoded Ctrl keys like their plain ones', () => {
    noteDeveloperInput(SESSION, 'abc', 1);
    noteDeveloperInput(SESSION, '\x1b[117;5u', 2); // Ctrl+U
    expect(developerTyping('conv')?.draft).toBe('empty');
  });

  it('treats a one-key answer as no draft', () => {
    noteDeveloperInput(SESSION, '1', 1);
    expect(developerTyping('conv')?.unsentText).toBe(false);
  });

  it('keeps Shift+Enter and Enter inside a paste as newlines, not submits', () => {
    noteDeveloperInput(SESSION, 'line one\n', 1);
    noteDeveloperInput(SESSION, '\x1b[200~two\rthree\x1b[201~', 2);
    expect(developerTyping('conv')).toMatchObject({ unsentText: true, lastSubmitAt: null });
    noteDeveloperInput(SESSION, '\x1b[13;2u', 3); // kitty Shift+Enter
    expect(developerTyping('conv')?.lastSubmitAt).toBeNull();
    noteDeveloperInput(SESSION, '\x1b[13u', 4); // kitty Enter
    expect(developerTyping('conv')).toMatchObject({ unsentText: false, lastSubmitAt: 4 });
  });

  it('counts arrow keys as typing without making a draft', () => {
    noteDeveloperInput(SESSION, '\x1b[A', 1);
    expect(developerTyping('conv')).toMatchObject({ lastKeystrokeAt: 1, unsentText: false });
  });

  it('keeps dictated words unsent until something submits or clears them', () => {
    noteDictatedText('conv');
    expect(developerTyping('conv')).toMatchObject({
      lastKeystrokeAt: null,
      draft: 'text',
      unsentText: true,
    });
    expect(lastDeveloperKeystroke('conv')).toBeNull();
    noteConductorSubmit('conv');
    expect(developerTyping('conv')?.unsentText).toBe(false);

    noteDictatedText('conv');
    noteDeveloperInput(SESSION, '\r', 5);
    expect(developerTyping('conv')?.unsentText).toBe(false);
  });

  it('forgets a conversation', () => {
    noteDeveloperInput(SESSION, 'abc', 1);
    forgetDeveloperTyping('conv');
    expect(developerTyping('conv')).toBeNull();
  });
});

describe('what the developer submitted', () => {
  it('keeps each prompt they sent with their own Enter, with its text when the keys show it', () => {
    noteDeveloperInput(SESSION, 'Publish this, go with your recommendations', 1_000);
    noteDeveloperInput(SESSION, '\r', 1_100);
    // A bare Enter (a menu, an empty input) submits nothing of theirs.
    noteDeveloperInput(SESSION, '\r', 1_200);
    // A paste with a newline in it, then Enter.
    noteDeveloperInput(SESSION, '\x1b[200~line one\rline two\x1b[201~', 1_300);
    noteDeveloperInput(SESSION, '\r', 1_400);
    // History recall: the keys cannot tell what was sent.
    noteDeveloperInput(SESSION, '\x1b[A', 1_500);
    noteDeveloperInput(SESSION, '\r', 1_600);

    expect(developerSubmissionsSince('conv', 0)).toEqual([
      { at: 1_100, text: 'Publish this, go with your recommendations' },
      { at: 1_400, text: 'line one\nline two' },
      { at: 1_600, text: null },
    ]);
    expect(developerSubmissionsSince('conv', 1_400)).toEqual([{ at: 1_600, text: null }]);
    expect(developerSubmissionsSince('other', 0)).toEqual([]);
  });

  it('counts dictated words sent with their Enter, without their text when it is unknown', () => {
    noteDictatedText('conv');
    noteDeveloperInput(SESSION, '\r', 2_000);
    expect(developerSubmissionsSince('conv', 0)).toEqual([{ at: 2_000, text: null }]);
  });

  it('records dictated words with what the developer typed around them, sent by their Enter', () => {
    noteDeveloperInput(SESSION, 'Publish this,', 2_000);
    noteDictatedText('conv', 'go with your recommendations');
    noteDeveloperInput(SESSION, ' please', 2_100);
    noteDeveloperInput(SESSION, '\r', 2_200);
    expect(developerSubmissionsSince('conv', 0)).toEqual([
      { at: 2_200, text: 'Publish this, go with your recommendations please' },
    ]);
  });

  it('records dictated words the conductor submits for them, once', () => {
    noteDictatedText('conv', 'add a retry');
    noteConductorSubmit('conv', 3_000);
    noteConductorSubmit('conv', 3_100);
    noteDeveloperInput(SESSION, '\r', 3_200);
    expect(developerSubmissionsSince('conv', 0)).toEqual([{ at: 3_000, text: 'add a retry' }]);
  });

  it('never records what the conductor submits', () => {
    noteDeveloperInput(SESSION, 'half typed', 3_000);
    noteConductorSubmit('conv');
    expect(developerSubmissionsSince('conv', 0)).toEqual([]);
  });
});

describe('the developer prompting an agent', () => {
  const heard = () => {
    const prompts: { conversationId: string; text: string | null }[] = [];
    const stop = onDeveloperPrompt((conversationId, prompt) =>
      prompts.push({ conversationId, text: prompt.text })
    );
    return { prompts, stop };
  };

  it('tells listeners when their own words are submitted in the terminal', () => {
    const { prompts, stop } = heard();
    noteDeveloperInput(SESSION, 'use postgres', 1_000);
    expect(prompts).toEqual([]);
    noteDeveloperInput(SESSION, '\r', 1_100);
    expect(prompts).toEqual([{ conversationId: 'conv', text: 'use postgres' }]);
    expect(developerPromptedSince('conv', 1_000)).toBe(true);
    expect(developerPromptedSince('conv', 1_100)).toBe(false);
    stop();
    noteDeveloperInput(SESSION, 'again\r', 1_200);
    expect(prompts).toHaveLength(1);
  });

  it('does not count a bare Enter, a keypress answer, a recalled line or terminal reports', () => {
    const { prompts, stop } = heard();
    noteDeveloperInput(SESSION, '\r', 1_000);
    noteDeveloperInput(SESSION, '1\r', 1_100);
    noteDeveloperInput(SESSION, '\x1b[A\r', 1_200);
    noteDeveloperInput(SESSION, '\x1b[I\x1b[?62;22c\x1b[12;40R', 1_300);
    expect(prompts).toEqual([]);
    expect(developerPromptedSince('conv', 0)).toBe(false);
    stop();
  });

  it('does not count what Maestro types or submits into the agent', () => {
    const { prompts, stop } = heard();
    // The conductor's relays and replies reach the PTY without the developer's keys: all that
    // is seen of them is its submit and, when the agent did not take one, the unsent mark.
    noteUnsentMessage('conv');
    noteConductorSubmit('conv', 1_000);
    noteConductorSubmit('other', 1_100);
    expect(prompts).toEqual([]);
    expect(developerPromptedSince('conv', 0)).toBe(false);
    stop();
  });

  it('counts a prompt sent from a chat agent’s own input', () => {
    const { prompts, stop } = heard();
    noteDeveloperChatPrompt('chat', '   ', 1_000);
    expect(prompts).toEqual([]);
    noteDeveloperChatPrompt('chat', ' go with option B \r\n', 1_100);
    expect(prompts).toEqual([{ conversationId: 'chat', text: 'go with option B' }]);
    expect(developerPromptedSince('chat', 1_000)).toBe(true);
    expect(developerTyping('chat')?.unsentText).toBe(false);
    stop();
  });
});
