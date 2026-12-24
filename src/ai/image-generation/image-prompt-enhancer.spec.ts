import {
  ENHANCER_JSON_SCHEMA,
  ENHANCER_SYSTEM_PROMPT,
  ImagePromptEnhancer,
  enhancerUserMessage,
  userStatesColours,
} from './image-prompt-enhancer';
import { CLAUDE_FAST_MODEL } from '../claude-text.service';

const KIT = { colors: ['#0b3d91', '#ffcc00'] };

function fakeClaude(reply: unknown, ready = true) {
  return {
    isReady: jest.fn(() => ready),
    generate: jest.fn(() =>
      reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve({
            text: typeof reply === 'string' ? reply : JSON.stringify(reply),
            inputTokens: 900,
            outputTokens: 300,
            model: CLAUDE_FAST_MODEL,
          }),
    ),
  };
}

describe('userStatesColours', () => {
  it.each([
    'a poster in red and gold',
    'logo on a #ff6600 background',
    'black and white portrait of a barista',
    'B&W street photo',
    'a monochrome skyline',
    'pastel spring flatlay',
    'sale banner without brand colours',
    'no brand colors please, just a cat',
  ])('"%s" states its own colours', (prompt) => {
    expect(userStatesColours(prompt)).toBe(true);
  });

  it.each([
    'eid sale poster, 30% off',
    'use our brand colours for a launch graphic',
    'a Black Friday sale banner',
    'coffee shop at golden hour',
    'a cosy watercolor illustration of a bakery',
  ])('"%s" leaves the colours to the kit', (prompt) => {
    expect(userStatesColours(prompt)).toBe(false);
  });
});

describe('the enhancer input contract', () => {
  it('offers the brand colours when the person named none', () => {
    const msg = enhancerUserMessage({
      prompt: 'eid sale poster',
      brandKit: KIT,
    });
    expect(msg).toContain('Brand colours: #0b3d91, #ffcc00');
  });

  it('a colour the person names beats the kit: the kit is not even offered', () => {
    const msg = enhancerUserMessage({
      prompt: 'eid sale poster in green and white',
      brandKit: KIT,
    });
    expect(msg).not.toContain('#0b3d91');
    expect(msg).not.toContain('#ffcc00');
    expect(msg).toContain('Brand colours: not applied');
  });

  it('"black and white" beats the kit', () => {
    const msg = enhancerUserMessage({
      prompt: 'black and white photo of our cafe',
      brandKit: KIT,
    });
    expect(msg).not.toContain('#0b3d91');
  });

  it('says none when there is no kit', () => {
    expect(enhancerUserMessage({ prompt: 'a cat' })).toContain(
      'Brand colours: none',
    );
  });

  it('carries the request, the aspect and the reference images by index', () => {
    const msg = enhancerUserMessage({
      prompt: '  put my mug on a beach  ',
      purpose: 'Instagram post',
      aspect: 'portrait',
      referenceCount: 2,
    });
    expect(msg).toContain('<<<\nput my mug on a beach\n>>>');
    expect(msg).toContain('Purpose / platform: Instagram post');
    expect(msg).toContain('Aspect: portrait');
    expect(msg).toContain('image 0, image 1');
  });

  it('the system prompt encodes the FLUX.2 guide and the brand rule', () => {
    expect(ENHANCER_SYSTEM_PROMPT).toContain('No negative prompts');
    expect(ENHANCER_SYSTEM_PROMPT).toContain(
      'Subject + Action + Style + Context',
    );
    expect(ENHANCER_SYSTEM_PROMPT).toContain('their words always win');
    expect(ENHANCER_SYSTEM_PROMPT).toContain('"color_palette"');
  });
});

describe('ImagePromptEnhancer.enhance', () => {
  it('returns the model prompt and pick, on Haiku with structured output', async () => {
    const claude = fakeClaude({
      prompt: 'A bold Eid sale poster…',
      model: 'dev',
      aspect: 'portrait',
      reason: 'text in the image',
    });
    const out = await new ImagePromptEnhancer(claude as never).enhance({
      prompt: 'eid sale poster with "30% OFF"',
    });

    expect(out).toEqual({
      prompt: 'A bold Eid sale poster…',
      model: 'dev',
      aspect: 'portrait',
      reason: 'text in the image',
      enhanced: true,
      inputTokens: 900,
      outputTokens: 300,
    });
    const [system, , opts] = claude.generate.mock.calls[0] as unknown as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(system).toBe(ENHANCER_SYSTEM_PROMPT);
    expect(opts.model).toBe('claude-haiku-5-5');
    expect(opts.jsonSchema).toBe(ENHANCER_JSON_SCHEMA);
  });

  it("the caller's aspect wins over the model's guess", async () => {
    const claude = fakeClaude({
      prompt: 'x',
      model: 'klein',
      aspect: 'square',
      reason: '',
    });
    const out = await new ImagePromptEnhancer(claude as never).enhance({
      prompt: 'a story',
      aspect: 'story',
    });
    expect(out.aspect).toBe('story');
  });

  it.each([
    ['a reply that is not JSON', 'sorry, I cannot'],
    [
      'a reply with an unknown model',
      { prompt: 'x', model: 'pro', aspect: 'square', reason: '' },
    ],
    [
      'a reply with an empty prompt',
      { prompt: ' ', model: 'dev', aspect: 'square', reason: '' },
    ],
    ['a thrown call', new Error('timeout')],
  ])('%s falls back to the raw prompt on klein', async (_label, reply) => {
    const out = await new ImagePromptEnhancer(
      fakeClaude(reply) as never,
    ).enhance({
      prompt: '  a red bicycle  ',
      aspect: 'landscape',
    });
    expect(out).toMatchObject({
      prompt: 'a red bicycle',
      model: 'klein',
      aspect: 'landscape',
      enhanced: false,
    });
  });

  it('does not call Claude when no key is configured', async () => {
    const claude = fakeClaude({}, false);
    const out = await new ImagePromptEnhancer(claude as never).enhance({
      prompt: 'a cat',
    });
    expect(claude.generate).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      prompt: 'a cat',
      model: 'klein',
      aspect: 'square',
    });
  });
});
