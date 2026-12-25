import {
  CONFIRM_BEFORE_SEND_POLICY,
  STATIC_SYSTEM_PROMPT,
  bridgeChannelPolicy,
  tonePolicy,
} from './system-prompt';

/**
 * Long tasks: a plan, checkpoints, and the finished post. Prompt tests: they
 * assert the INSTRUCTION is there and unambiguous; obedience is checked live.
 */
describe('long tasks in the system prompt', () => {
  const prompt = STATIC_SYSTEM_PROMPT;
  const section = (heading: string) => {
    const at = prompt.indexOf(heading);
    expect(at).toBeGreaterThan(-1);
    const next = prompt.indexOf('\n## ', at + heading.length);
    return prompt.slice(at, next === -1 ? undefined : next);
  };
  const s = section(
    '## Long tasks: a plan, checkpoints, and the finished post',
  );

  it('starts a long task with a 3-7 step update_plan, kept up to date', () => {
    expect(s).toMatch(/Start with update_plan: 3-7 short steps/);
    expect(s).toMatch(
      /Every call sends the WHOLE plan, and at most one step is active/,
    );
    expect(s).toMatch(/Never repeat the plan in your text/);
  });

  it('gives short tasks no plan', () => {
    expect(s).toMatch(
      /Short tasks get NO plan: one question, one lookup, one action/,
    );
  });

  it('calls platform_requirements before writing for a platform', () => {
    expect(s).toMatch(
      /Before writing for a platform, call platform_requirements/,
    );
  });

  it('stops at a checkpoint: options shown, step blocked, turn ended, never picks', () => {
    expect(s).toMatch(/CHECKPOINT/);
    expect(s).toMatch(
      /mark that step blocked with a note such as "Waiting for your pick", then END your turn/,
    );
    expect(s).toMatch(/Never pick for the user/);
    expect(s).toMatch(/generate_images with 2-3 items and selectable: true/);
    expect(s).toMatch(/search_media with selectable: true/);
    expect(s).toMatch(/ask_user with the options/);
  });

  it('resumes on the next turn and finishes with the post card', () => {
    expect(s).toMatch(
      /On the next turn, read the pick .* mark the blocked step done with update_plan/,
    );
    expect(s).toMatch(/Finish with the post itself: compose_post/);
    expect(s).toMatch(/media \[\{ libraryItemId \}\]/);
    expect(s).toMatch(/Save a draft unless they asked to schedule or publish/);
  });

  it('reasons hashtags, searching only for trends', () => {
    expect(s).toMatch(
      /Hashtags: write them yourself from the topic, the brand kit and the platform's hashtag rules/,
    );
    expect(s).toMatch(
      /web_search for hashtags only when the user asks what is trending/,
    );
  });

  it('keeps the plan in Simple mode, and Simple mode does not forbid it', () => {
    expect(s).toMatch(/every reply style, Simple included/);
    expect(tonePolicy('simple')).not.toMatch(/update_plan/);
  });

  it('drops follow-ups at a checkpoint, as after ask_user', () => {
    expect(prompt).toMatch(
      /EXCEPTION: when your turn ends with an ask_user call or at a plan checkpoint/,
    );
    expect(s).toMatch(/No __FOLLOWUPS__ line at a checkpoint/);
  });

  it('lists update_plan as a tool that never confirms', () => {
    expect(CONFIRM_BEFORE_SEND_POLICY).toMatch(
      /view_media, update_plan\) never need confirmation/,
    );
    expect(section('## Tools — and when to reach for each')).toMatch(
      /- update_plan — the live checklist/,
    );
  });

  it.each(['telegram', 'whatsapp'] as const)(
    'on %s, the system sends the checklist; the model never writes it',
    (channel) => {
      expect(bridgeChannelPolicy(channel)).toMatch(
        /update_plan is sent here by the system as a short text checklist after your reply; never write the checklist yourself/,
      );
    },
  );
});
