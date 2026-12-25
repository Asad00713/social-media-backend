import { STATIC_SYSTEM_PROMPT } from './system-prompt';

/**
 * Prompt tests: they assert the instruction is present and unambiguous, not
 * that the model obeys it (checked live).
 */
describe('image generation policy', () => {
  const section = STATIC_SYSTEM_PROMPT.slice(
    STATIC_SYSTEM_PROMPT.indexOf('### Simple image or branded post graphic?'),
  );

  it('asks simple vs branded BEFORE generating an image for a post', () => {
    expect(section).toContain('call ask_user BEFORE generate_image');
    expect(section).toContain('"Simple image" or "Branded post graphic"');
    expect(section).toContain('One compact card, never a chain');
  });

  it('offers headlines it wrote, an offer/CTA line and the logo in that card', () => {
    expect(section).toMatch(/headlines you wrote from the conversation/);
    expect(section).toMatch(/call-to-action line/);
    expect(section).toContain('"Add our logo"');
  });

  it('does not ask for a plainly generic picture or when details were given', () => {
    expect(section).toContain('Do NOT ask for a plainly generic picture');
    expect(section).toContain('already said simple vs branded');
  });

  it('passes the confirmed text exactly, and the branded fields', () => {
    expect(section).toContain("style 'branded'");
    expect(section).toContain('EXACTLY the words they picked or typed');
    expect(section).toContain('includeLogo');
  });

  it('a picture for a post is always a 2-3 option pick, simple or branded', () => {
    expect(section).toContain(
      'For a post, the picture is a CHECKPOINT either way: 2-3 options in ONE generate_images call with selectable: true',
    );
    expect(section).toContain('never one picture you then post yourself');
    expect(section).toContain(
      'Simple → generate_image as usual (for a post: generate_images, 2-3 items)',
    );
  });

  it('after a branded graphic, offers the caption and the post, never schedules', () => {
    expect(section).toContain('offer to write the caption and create the post');
    expect(section).toContain('never schedule or publish on your own');
  });
});

describe('image batch policy', () => {
  const prompt = STATIC_SYSTEM_PROMPT;

  it('sends 2+ images to ONE generate_images call, variations as repeated prompts', () => {
    expect(prompt).toContain(
      'Two or more (up to 4) → ONE generate_images call',
    );
    expect(prompt).toContain('repeats the same prompt N times');
    expect(prompt).toContain(
      'Never call generate_image several times for a set',
    );
  });

  it('asks simple vs branded once for the whole set', () => {
    expect(prompt).toContain('ask this ONCE for the whole set');
  });
});
