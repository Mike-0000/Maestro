import { describe, expect, it } from 'vitest';
import { isRequestTurnTool } from './agent-requests';
import { isFollowUpTool } from './completion-follow-up';
import { readsAgentText, taintClass } from './tainted-turn';
import {
  CONFIRM_REQUIRED_TOOLS,
  conductorToolDefinitions,
  conductorToolNames,
  conductorToolSchemas,
  DIRECT_TOOLS,
} from './tools';
import { isLineInstantTool } from './voice-line';

describe('conductor tools', () => {
  it("appends the conductor's own tools after the others, before the code check", () => {
    expect(run('canvas_desks', 6)).toEqual([
      'canvas_desks',
      'review_instructions',
      'adjust_instructions',
      'change_setting',
      'move_agent_account',
      'agent_diagnostics',
    ]);
    // They run on the developer's own words; reading back changes nothing.
    for (const name of ['review_instructions', 'adjust_instructions', 'change_setting'] as const) {
      expect(DIRECT_TOOLS.has(name)).toBe(false);
      expect(CONFIRM_REQUIRED_TOOLS.has(name)).toBe(false);
      // An agent's finished reply never reaches the conductor's own instructions.
      expect(isFollowUpTool(name)).toBe(false);
    }
    expect(
      conductorToolSchemas.adjust_instructions.safeParse({ action: 'add', text: 'Be brief.' })
        .success
    ).toBe(true);
    expect(
      conductorToolSchemas.change_setting.safeParse({ setting: 'model', value: 'x' }).success
    ).toBe(false);
  });

  // Each group was appended after the ones before it and must stay in place: a tool inserted or
  // reordered earlier would change the cached prefix. Positions are counted from each group's
  // first tool, so appending a new tool at the end never disturbs these.
  const run = (first: string, count: number) => {
    const at = conductorToolNames.indexOf(first as (typeof conductorToolNames)[number]);
    return conductorToolNames.slice(at, at + count);
  };

  it('appends the app tools after the agent tools (prompt-cache order)', () => {
    expect(run('stop_agent', 7)).toEqual([
      'stop_agent',
      'start_app',
      'show_app',
      'look_at_app',
      'use_app',
      'stop_app',
      'close_app',
    ]);
  });

  it('appends the canvas layout, delivery, data, and request tools after them', () => {
    expect(run('close_app', 21)).toEqual([
      'close_app',
      'describe_canvas',
      'arrange_canvas',
      'canvas_view',
      'delivery_status',
      'enable_delivery',
      'prepare_delivery',
      'resume_delivery',
      'validate_delivery',
      'promote_delivery',
      'push_delivery_backup',
      'schedule_delivery',
      'cancel_delivery',
      'rollback_delivery',
      'agent_details',
      'recent_activity',
      'find_conversations',
      'read_clipboard',
      'rename_agent',
      'filter_canvas',
      'answer_request',
    ]);
    expect(
      conductorToolSchemas.arrange_canvas.safeParse({
        steps: [{ op: 'group', windows: ['Atlas', 'Bravo'], name: 'Review' }],
      }).success
    ).toBe(true);
    expect(conductorToolSchemas.arrange_canvas.safeParse({ steps: [] }).success).toBe(false);
    expect(conductorToolSchemas.canvas_view.safeParse({ action: 'zoom' }).success).toBe(false);
  });

  it('appends the Canvas Pro desk tool after the request tool', () => {
    expect(run('answer_request', 2)).toEqual(['answer_request', 'canvas_desks']);
    const desks = conductorToolSchemas.canvas_desks;
    expect(desks.safeParse({ action: 'switch', desk: 'next' }).success).toBe(true);
    expect(
      desks.safeParse({ action: 'create', name: 'Triage', gather: 'needs-you', follow: false })
        .success
    ).toBe(true);
    expect(
      desks.safeParse({ action: 'move_windows', windows: ['Atlas'], desk: 'Review', follow: true })
        .success
    ).toBe(true);
    expect(desks.safeParse({ action: 'set_mode', mode: 'pro' }).success).toBe(true);
    expect(desks.safeParse({ action: 'overview' }).success).toBe(false);
    expect(desks.safeParse({ action: 'reorder', position: 'middle' }).success).toBe(false);
    expect(desks.safeParse({ action: 'create', gather: 'waiting' }).success).toBe(false);
    expect(desks.safeParse({ action: 'set_mode', mode: 'glass' }).success).toBe(false);
    // A desk change is layout: it previews like one and needs no confirmation of its own.
    expect(DIRECT_TOOLS.has('canvas_desks')).toBe(false);
    expect(CONFIRM_REQUIRED_TOOLS.has('canvas_desks')).toBe(false);
  });

  it('keeps the code-check and lookup tools last, behind no confirmation', () => {
    // Last of 49: the tool list without them is then a plain prefix of the list with them. A
    // tool added later goes just before them, and this moves with it.
    expect(conductorToolNames.slice(-2)).toEqual(['investigate', 'find_in_project']);
    expect(conductorToolNames).toHaveLength(49);
    const lookup = conductorToolSchemas.find_in_project;
    expect(lookup.safeParse({ terms: ['talk line', 'talkLine'], project: 'chorus' }).success).toBe(
      true
    );
    expect(lookup.safeParse({ terms: [] }).success).toBe(false);
    expect(lookup.safeParse({ terms: ['a'] }).success).toBe(false);
    expect(lookup.safeParse({ terms: Array.from({ length: 6 }, () => 'term') }).success).toBe(
      false
    );
    for (const name of ['investigate', 'find_in_project'] as const) {
      expect(DIRECT_TOOLS.has(name)).toBe(false);
      expect(CONFIRM_REQUIRED_TOOLS.has(name)).toBe(false);
      expect(isFollowUpTool(name)).toBe(false);
    }
    const investigate = conductorToolSchemas.investigate;
    expect(investigate.safeParse({ questions: ['Is there a retry helper?'] }).success).toBe(true);
    expect(
      investigate.safeParse({
        questions: ['Where is the upload code?', 'Which tests cover it?', 'Is there a queue?'],
        project: 'chorus',
        agent: 'Atlas',
      }).success
    ).toBe(true);
    expect(investigate.safeParse({ questions: [] }).success).toBe(false);
    expect(investigate.safeParse({ questions: ['short'] }).success).toBe(false);
    expect(investigate.safeParse({ questions: ['x'.repeat(401)] }).success).toBe(false);
    expect(
      investigate.safeParse({ questions: Array.from({ length: 4 }, () => 'Is there a helper?') })
        .success
    ).toBe(false);
    // It only reads, so it runs at once. What follows a check is gated by the tainted-turn rule.
    expect(DIRECT_TOOLS.has('investigate')).toBe(false);
    expect(CONFIRM_REQUIRED_TOOLS.has('investigate')).toBe(false);
    // A finished agent's reply is untrusted, so it can never start a check.
    expect(isFollowUpTool('investigate')).toBe(false);
  });

  it('runs app starts and stops at once, asking only in a tainted turn', () => {
    expect(DIRECT_TOOLS.has('start_app')).toBe(true);
    expect(DIRECT_TOOLS.has('stop_app')).toBe(true);
    expect(DIRECT_TOOLS.has('look_at_app')).toBe(false);
  });

  it('moves an agent to another Claude account at once, asking only in a tainted turn', () => {
    const move = conductorToolSchemas.move_agent_account;
    expect(move.safeParse({ agent: 'Atlas', account: 'Work 2' }).success).toBe(true);
    // The old name still works, as an alias.
    expect(move.safeParse({ agent: 'Atlas', claude_account: 'Work 2' }).success).toBe(true);
    expect(move.safeParse({ agent: 'Atlas' }).success).toBe(false);
    expect(DIRECT_TOOLS.has('move_agent_account')).toBe(true);
    expect(CONFIRM_REQUIRED_TOOLS.has('move_agent_account')).toBe(false);
    // A finished agent's reply can never move an agent between accounts.
    expect(isFollowUpTool('move_agent_account')).toBe(false);
  });

  it('takes a provider-neutral account on spawn_agent, keeping claude_account as an alias', () => {
    const spawn = conductorToolSchemas.spawn_agent;
    const base = { provider: 'codex', task_name: 'Fix it', prompt: 'Go.' };
    expect(spawn.safeParse({ ...base, account: 'Work' }).success).toBe(true);
    expect(spawn.safeParse({ ...base, claude_account: 'Work' }).success).toBe(true);
    expect(spawn.safeParse({ ...base, account: '' }).success).toBe(false);
  });

  it('tells the model that account, moves and diagnostics apply to oh-my-pi agents too', () => {
    const tool = (name: string) =>
      conductorToolDefinitions().find((definition) => definition.name === name);
    const spawn = JSON.stringify(tool('spawn_agent')?.input_schema);
    expect(spawn).toContain('\\"oh-my-pi\\"');
    expect(spawn).toContain('Oh My Pi accounts for oh-my-pi');
    expect(tool('move_agent_account')?.description).toContain('Claude Code, Codex or Oh My Pi');
    expect(tool('agent_diagnostics')?.description).toContain('for an Oh My Pi agent');
  });

  it('diagnoses an agent read-only, in every turn that may read', () => {
    const diagnose = conductorToolSchemas.agent_diagnostics;
    expect(diagnose.safeParse({ agent: 'Atlas' }).success).toBe(true);
    expect(diagnose.safeParse({}).success).toBe(false);
    expect(DIRECT_TOOLS.has('agent_diagnostics')).toBe(false);
    expect(CONFIRM_REQUIRED_TOOLS.has('agent_diagnostics')).toBe(false);
    expect(isFollowUpTool('agent_diagnostics')).toBe(true);
    expect(isRequestTurnTool('agent_diagnostics')).toBe(true);
    expect(isLineInstantTool('agent_diagnostics')).toBe(true);
    expect(taintClass('agent_diagnostics')).toBe('view');
    // Its result holds text Codex and the agent wrote (errors, log lines).
    expect(readsAgentText('agent_diagnostics')).toBe(true);
  });

  it('requires explicit confirmation for delivery rollback', () => {
    expect(CONFIRM_REQUIRED_TOOLS.has('rollback_delivery')).toBe(true);
    expect(conductorToolSchemas.rollback_delivery.safeParse({ candidate_id: 'bad' }).success).toBe(
      false
    );
  });

  it('validates app tool input', () => {
    expect(conductorToolSchemas.look_at_app.safeParse({ mode: 'outline' }).success).toBe(true);
    expect(conductorToolSchemas.look_at_app.safeParse({ mode: 'video' }).success).toBe(false);
    expect(
      conductorToolSchemas.use_app.safeParse({ agent: 'Atlas', action: 'click', ref: 'e3' }).success
    ).toBe(true);
    expect(conductorToolSchemas.use_app.safeParse({ action: 'hover' }).success).toBe(false);
  });
});
