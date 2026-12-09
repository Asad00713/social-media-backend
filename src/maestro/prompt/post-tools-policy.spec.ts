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

  it('describes the setting-dependent direct schedule, not a blanket confirm', () => {
    const line = STATIC_SYSTEM_PROMPT.split('\n').find((l) =>
      l.includes('- schedule_post —'),
    );
    expect(line).toMatch(
      /confirm-before-send is OFF it schedules on the first call/,
    );
    expect(line).not.toMatch(/first call writes nothing/);
  });

  it('never lets the model self-confirm a schedule', () => {
    expect(STATIC_SYSTEM_PROMPT).toContain(
      'Never pass confirmed:true to schedule_post on your own',
    );
  });

  it('lists schedule_post among the outward tools that confirm themselves', () => {
    const outward = CONFIRM_BEFORE_SEND_POLICY.split('\n').find((l) =>
      l.includes('Just call the outward tool normally'),
    );
    expect(outward).toContain('schedule_post');
  });
});
