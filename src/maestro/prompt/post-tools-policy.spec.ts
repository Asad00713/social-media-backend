import {
  CONFIRM_BEFORE_SEND_POLICY,
  STATIC_SYSTEM_PROMPT,
} from './system-prompt';

/**
 * The prompt and the post tools have to agree, or the model is told one thing
 * by the prompt and another by the tool it is about to call.
 */
describe('post composing in the prompt', () => {
  it('names both compose tools', () => {
    expect(STATIC_SYSTEM_PROMPT).toContain('create_post');
    expect(STATIC_SYSTEM_PROMPT).toContain('schedule_post');
  });

  it('no longer sends the user to the Planner to ADD a post', () => {
    expect(STATIC_SYSTEM_PROMPT).not.toMatch(/adding a post happens on/i);
  });

  it('keeps the model out of date arithmetic for a stated time', () => {
    expect(STATIC_SYSTEM_PROMPT).toContain('"tuesday 17:00"');
  });

  it('lists schedule_post among the outward tools that confirm themselves', () => {
    const outward = CONFIRM_BEFORE_SEND_POLICY.split('\n').find((l) =>
      l.includes('Just call the outward tool normally'),
    );
    expect(outward).toContain('schedule_post');
  });
});
