import { describe, expect, it } from 'vitest';
import {
  describeEfforts,
  extremeEffortOf,
  lightEffortOf,
  proModelNameOf,
  proModelOf,
  renderTierCell,
  shiftEffort,
  tierSettingsFor,
  VIBE_DEFAULT_TIER,
  VIBE_MODES,
  VIBE_TIERS,
} from './tiers';
import { vibeAddon } from './vibe';

const files = vibeAddon.targets[0]!.files;
const fileAt = (path: string) => files.find((file) => file.path === path)?.content ?? '';

function frontmatter(content: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (!match) return {};
  return Object.fromEntries(
    match[1]!.split('\n').map((line) => {
      const index = line.indexOf(':');
      return [line.slice(0, index), line.slice(index + 1).trim()];
    })
  );
}

describe('vibe add-on', () => {
  it('pins each kind of work to the agreed model and effort', () => {
    const tiers = Object.fromEntries(
      VIBE_TIERS.map((tier) => [tier.name, `${tier.modelName} ${tier.effort}/${tier.proEffort}`])
    );
    expect(tiers).toEqual({
      'vibe-architect': 'Opus 5.6 high/xhigh',
      'vibe-planner': 'Opus 5.6 medium/high',
      'vibe-builder': 'Opus 5.6 medium/high',
      'vibe-engineer': 'Opus 5.6 medium/high',
      'vibe-designer': 'Opus 5.6 medium/xhigh',
      'vibe-runner': 'Sonnet 5.6 low/medium',
    });
    expect(VIBE_TIERS.map((tier) => tier.name)).toContain(VIBE_DEFAULT_TIER);
  });

  it('runs every tier on the same model in every mode', () => {
    const proModels = Object.fromEntries(
      VIBE_TIERS.map((tier) => [tier.name, `${proModelNameOf(tier)} ${proModelOf(tier)}`])
    );
    expect(proModels).toEqual({
      'vibe-architect': 'Opus 5.6 opus',
      'vibe-planner': 'Opus 5.6 opus',
      'vibe-builder': 'Opus 5.6 opus',
      'vibe-engineer': 'Opus 5.6 opus',
      'vibe-designer': 'Opus 5.6 opus',
      'vibe-runner': 'Sonnet 5.6 sonnet',
    });
    const skill = fileAt('skills/vibe/SKILL.md');
    expect(skill).not.toContain('fable');
    expect(skill).toContain(
      '| `vibe-architect` | Opus 5.6: `opus`, `medium` | Opus 5.6: `opus`, `high` | ' +
        'Opus 5.6: `opus`, `xhigh` | Opus 5.6: `opus`, `max` |'
    );
    expect(skill).toContain(
      '| `vibe-designer` | Opus 5.6: `opus`, `low` | Opus 5.6: `opus`, `medium` | ' +
        'Opus 5.6: `opus`, `xhigh` | Opus 5.6: `opus`, `max` |'
    );
  });

  it('writes one agent file per tier whose frontmatter sets that model and effort', () => {
    for (const tier of VIBE_TIERS) {
      expect(frontmatter(fileAt(`agents/${tier.name}.md`))).toMatchObject({
        name: tier.name,
        model: tier.model,
        effort: tier.effort,
      });
    }
    expect(files.map((file) => file.path)).not.toContain('agents/vibe-fast.md');
    expect(files.map((file) => file.path)).not.toContain('agents/vibe-good.md');
  });

  it('derives light mode one effort level below standard and extreme one above pro', () => {
    const efforts = Object.fromEntries(
      VIBE_TIERS.map((tier) => [
        tier.name,
        VIBE_MODES.map((mode) => tierSettingsFor(tier, mode).effort).join('/'),
      ])
    );
    expect(efforts).toEqual({
      'vibe-architect': 'medium/high/xhigh/max',
      'vibe-planner': 'low/medium/high/xhigh',
      'vibe-builder': 'low/medium/high/xhigh',
      'vibe-engineer': 'low/medium/high/xhigh',
      'vibe-designer': 'low/medium/xhigh/max',
      'vibe-runner': 'low/low/medium/high',
    });
    for (const tier of VIBE_TIERS) {
      expect(lightEffortOf(tier)).toBe(shiftEffort(tier.effort, -1));
      expect(extremeEffortOf(tier)).toBe(shiftEffort(tier.proEffort, 1));
      expect(tierSettingsFor(tier, 'light').model).toBe(tier.model);
      expect(tierSettingsFor(tier, 'extreme').model).toBe(proModelOf(tier));
    }
  });

  it('follows a changed standard or pro effort instead of fixing light and extreme', () => {
    const [architect] = VIBE_TIERS;
    const raised = { ...architect!, effort: 'high' as const, proEffort: 'xhigh' as const };
    expect(lightEffortOf(raised)).toBe('medium');
    expect(extremeEffortOf(raised)).toBe('max');
    expect(shiftEffort('max', 1)).toBe('max');
    expect(shiftEffort('low', -1)).toBe('low');
  });

  it('tells the director the same model and effort for every tier and mode', () => {
    const skill = fileAt('skills/vibe/SKILL.md');
    expect(skill).not.toContain('{{');
    for (const tier of VIBE_TIERS) {
      expect(skill).toContain(
        `| \`${tier.name}\` | ` + VIBE_MODES.map((mode) => renderTierCell(tier, mode)).join(' | ')
      );
    }
    expect(skill).toContain('| Tier | Light | Standard | Pro | Extreme |');
    expect(skill).toContain('# Modes');
    for (const mode of ['`light`', '`pro`', '`extreme`', '`standard`']) {
      expect(skill).toContain(mode);
    }
    expect(frontmatter(skill).name).toBe('vibe');
  });

  it('tells each worker its effort in every mode', () => {
    for (const tier of VIBE_TIERS) {
      const content = fileAt(`agents/${tier.name}.md`);
      expect(frontmatter(content).description).toContain(describeEfforts(tier));
      expect(content).toContain(
        `${tier.effort} effort in standard mode; ${lightEffortOf(tier)} in light mode, ` +
          `${tier.proEffort} in pro mode, ${extremeEffortOf(tier)} in extreme mode)`
      );
    }
    expect(frontmatter(fileAt('agents/vibe-runner.md')).description).toContain(
      '(Sonnet, low effort; low in light mode, medium in pro mode, high in extreme mode)'
    );
    expect(frontmatter(fileAt('agents/vibe-architect.md'))).toMatchObject({
      model: 'opus',
      effort: 'high',
    });
  });

  it('is a newer version than the release that still ran tiers on Fable', () => {
    expect(vibeAddon.version).toBeGreaterThanOrEqual(7);
  });
});
