import { ConflictException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { policyFor, type ToolPolicy } from './tool-policy';
import {
  brandPolicy,
  createBrandTools,
  mergeKitPatch,
  mergeVoicePatch,
  type BrandToolDeps,
} from './brand.tools';
import type { BrandVoice } from '../../brand-voice/brand-voice.types';
import type { BrandKitDto } from '../../brand-kit/dto/brand-kit.dto';
import type { ConfirmText } from './tool-policy';

/** These tools build their card text synchronously; read it as such. */
function syncConfirm(p: ToolPolicy) {
  return (args: Record<string, unknown>, ctx: ToolContext): ConfirmText =>
    p.confirm!(args, ctx) as ConfirmText;
}

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'ADMIN' };

function voice(over: Partial<BrandVoice> = {}): BrandVoice {
  return {
    tone: ['Warm'],
    description: 'We sell candles',
    wordsUse: ['cosy', 'handmade'],
    wordsAvoid: ['cheap'],
    emojiLevel: 'few',
    hashtagsMode: 'few',
    channelTweaks: { instagram: 'More emoji', linkedin: 'Formal' },
    version: 7,
    hasVoice: true,
    ...over,
  };
}

function kit(over: Partial<BrandKitDto> = {}): BrandKitDto {
  return {
    colors: ['#112233', '#445566'],
    logo: null,
    adjustPresets: [],
    canEdit: true,
    ...over,
  };
}

function setup(v = voice(), k = kit()) {
  const deps = {
    voice: {
      get: jest.fn().mockResolvedValue(v),
      update: jest
        .fn()
        .mockImplementation((_ws, patch) =>
          Promise.resolve({ ...v, ...patch, version: v.version + 1 }),
        ),
      revert: jest.fn().mockResolvedValue({ ...v, version: v.version + 1 }),
    },
    kit: {
      get: jest.fn().mockResolvedValue(k),
      update: jest
        .fn()
        .mockImplementation((_ws, _u, _r, dto) =>
          Promise.resolve({ ...k, ...dto }),
        ),
    },
  } satisfies BrandToolDeps;
  const [tool] = createBrandTools(deps);
  return { deps, tool: tool as AgentToolDefinition };
}

const policy = (args: Record<string, unknown>): ToolPolicy =>
  policyFor(brandPolicy, args);

describe('brand tool policy', () => {
  it('reads the voice with settings:view, the kit with posts:view + brand:kit', () => {
    expect(policy({ action: 'get_voice' })).toEqual({
      access: 'settings:view',
      risk: 'R0',
    });
    expect(policy({ action: 'get_kit' })).toEqual({
      access: 'posts:view',
      risk: 'R0',
      features: [{ plan: 'brand:kit' }],
    });
  });

  it.each(['update_voice', 'revert_voice', 'update_kit'])(
    '%s is R2 brand:manage with server-built card text',
    (action) => {
      const p = policy({ action, tone: ['Bold'], colors: ['#000000'] });
      expect(p.access).toBe('brand:manage');
      expect(p.risk).toBe('R2');
      const card = syncConfirm(p)({ action, tone: ['Bold'] }, CTX);
      expect(card.summary.length).toBeGreaterThan(0);
      expect(card.yesLabel).toMatch(/^Yes/);
    },
  );

  it('gates only the kit actions on the brand:kit plan', () => {
    expect(policy({ action: 'update_kit' }).features).toEqual([
      { plan: 'brand:kit' },
    ]);
    expect(policy({ action: 'update_voice' }).features).toBeUndefined();
  });

  it('holds an unknown action to brand:manage R2, never a read', () => {
    expect(policy({ action: 'nope' })).toMatchObject({
      access: 'brand:manage',
      risk: 'R2',
    });
  });

  it('card text names exactly the requested change', () => {
    const card = syncConfirm(policy({ action: 'update_voice' }))(
      {
        action: 'update_voice',
        addWordsAvoid: ['synergy'],
        channelTweaks: { twitter: '' },
      },
      CTX,
    );
    expect(card.summary).toContain('avoid: synergy');
    expect(card.summary).toContain('remove the twitter note');
  });
});

describe('mergeVoicePatch', () => {
  it('sends only the version plus the changed fields', () => {
    const patch = mergeVoicePatch(voice(), { emojiLevel: 'lots' });
    expect(patch).toEqual({ version: 7, emojiLevel: 'lots' });
  });

  it('merges a channel tweak over the current map instead of replacing it', () => {
    const patch = mergeVoicePatch(voice(), {
      channelTweaks: { twitter: 'Short and punchy' },
    });
    expect(patch.channelTweaks).toEqual({
      instagram: 'More emoji',
      linkedin: 'Formal',
      twitter: 'Short and punchy',
    });
  });

  it("an '' tweak removes only that platform (kept as '' for the service to drop)", () => {
    const patch = mergeVoicePatch(voice(), {
      channelTweaks: { linkedin: '' },
    });
    expect(patch.channelTweaks).toEqual({
      instagram: 'More emoji',
      linkedin: '',
    });
  });

  it('adds and removes words over the current list', () => {
    const patch = mergeVoicePatch(voice(), {
      addWordsUse: ['small-batch', 'Cosy'],
      removeWordsUse: ['handmade'],
    });
    expect(patch.wordsUse).toEqual(['cosy', 'small-batch']);
    expect(patch.wordsAvoid).toBeUndefined();
  });

  it('a full list replaces the current one', () => {
    expect(
      mergeVoicePatch(voice(), { wordsAvoid: ['basic'] }).wordsAvoid,
    ).toEqual(['basic']);
  });

  it('null clears the description', () => {
    expect(
      mergeVoicePatch(voice(), { description: null }).description,
    ).toBeNull();
  });
});

describe('mergeKitPatch', () => {
  it('adds a colour to the current set and leaves the logo alone', () => {
    expect(mergeKitPatch(kit(), { addColors: ['#AABBCC'] })).toEqual({
      colors: ['#112233', '#445566', '#AABBCC'],
    });
  });

  it('removes a colour case-insensitively', () => {
    expect(mergeKitPatch(kit(), { removeColors: ['#112233'] }).colors).toEqual([
      '#445566',
    ]);
  });
});

describe('brand tool handler', () => {
  it('get_voice reads the caller workspace', async () => {
    const { deps, tool } = setup();
    const out = (await tool.handler(
      { action: 'get_voice', workspaceId: 'evil' },
      CTX,
    )) as { voice: { tone: string[] } };
    expect(deps.voice.get).toHaveBeenCalledWith('ws-1');
    expect(out.voice.tone).toEqual(['Warm']);
  });

  it('get_kit passes the caller role', async () => {
    const { deps, tool } = setup();
    await tool.handler({ action: 'get_kit' }, CTX);
    expect(deps.kit.get).toHaveBeenCalledWith('ws-1', 'ADMIN');
  });

  it('update_voice reads fresh, merges, and saves at the version it read', async () => {
    const { deps, tool } = setup();
    const out = (await tool.handler(
      { action: 'update_voice', channelTweaks: { twitter: 'Short' } },
      CTX,
    )) as { updated: boolean };
    expect(out.updated).toBe(true);
    expect(deps.voice.update).toHaveBeenCalledWith('ws-1', {
      version: 7,
      channelTweaks: {
        instagram: 'More emoji',
        linkedin: 'Formal',
        twitter: 'Short',
      },
    });
  });

  it('does not read args.confirmed: an approved call just performs the change', async () => {
    const { deps, tool } = setup();
    await tool.handler(
      { action: 'update_voice', tone: ['Bold'], confirmed: false },
      CTX,
    );
    expect(deps.voice.update).toHaveBeenCalledTimes(1);
  });

  it('refuses an empty change without writing', async () => {
    const { deps, tool } = setup();
    const out = (await tool.handler({ action: 'update_voice' }, CTX)) as {
      updated: boolean;
    };
    expect(out.updated).toBe(false);
    expect(deps.voice.update).not.toHaveBeenCalled();
  });

  it('runs the REST DTO validation (an over-long word is refused)', async () => {
    const { deps, tool } = setup();
    const out = (await tool.handler(
      { action: 'update_voice', addWordsUse: ['x'.repeat(41)] },
      CTX,
    )) as { updated: boolean };
    expect(out.updated).toBe(false);
    expect(deps.voice.update).not.toHaveBeenCalled();
  });

  it('turns a VERSION_CONFLICT into a message, not a crash', async () => {
    const { deps, tool } = setup();
    deps.voice.update.mockRejectedValueOnce(
      new ConflictException({ code: 'VERSION_CONFLICT' }),
    );
    const out = (await tool.handler(
      { action: 'update_voice', tone: ['Calm'] },
      CTX,
    )) as { updated: boolean; message: string };
    expect(out.updated).toBe(false);
    expect(out.message).toMatch(/same moment/);
  });

  it('revert_voice undoes at the current version', async () => {
    const { deps, tool } = setup();
    await tool.handler({ action: 'revert_voice' }, CTX);
    expect(deps.voice.revert).toHaveBeenCalledWith('ws-1', 7);
  });

  it('revert_voice with nothing to undo says so', async () => {
    const { deps, tool } = setup();
    deps.voice.revert.mockRejectedValueOnce(
      new ConflictException({ code: 'NOTHING_TO_UNDO' }),
    );
    const out = (await tool.handler({ action: 'revert_voice' }, CTX)) as {
      reverted: boolean;
    };
    expect(out.reverted).toBe(false);
  });

  it('update_kit keeps the current colours when adding one', async () => {
    const { deps, tool } = setup();
    await tool.handler({ action: 'update_kit', addColors: ['#abcdef'] }, CTX);
    expect(deps.kit.update).toHaveBeenCalledWith('ws-1', 'u1', 'ADMIN', {
      colors: ['#112233', '#445566', '#abcdef'],
    });
  });
});
