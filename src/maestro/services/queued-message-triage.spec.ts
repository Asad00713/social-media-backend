import type { ClaudeTextService } from '../../ai/claude-text.service';
import type { QueuedUserMessage } from '../maestro.types';
import {
  createSteeringQueue,
  parseQueueVerdict,
  QueuedMessageTriageService,
  TRIAGE_MAX_TOKENS,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TIMEOUT_MS,
  triageUserMessage,
  type QueueClassifier,
  type QueueVerdict,
  type TriageInput,
} from './queued-message-triage';

const INPUT: TriageInput = {
  request: 'What are the biggest social media trends this week? Search the web',
  steered: [],
  setAside: [],
  message: 'Give me some heavy bikes images',
};

describe('parseQueueVerdict', () => {
  it.each([
    ['steer', 'steer'],
    ['separate', 'separate'],
    ['  Steer.\n', 'steer'],
    ['"SEPARATE"', 'separate'],
    ['**steer**', 'steer'],
  ])('reads %j as %s', (reply, verdict) => {
    expect(parseQueueVerdict(reply)).toBe(verdict);
  });

  it.each([
    '',
    'steering',
    'steer, because it is about the same post',
    'I think separate',
    'steer or separate',
    'yes',
    '{"verdict":"steer"}',
  ])('anything but exactly one of the two words is null: %j', (reply) => {
    expect(parseQueueVerdict(reply)).toBeNull();
  });
});

describe('triageUserMessage', () => {
  it('carries the request, what was already decided and the new message, as data', () => {
    const text = triageUserMessage({
      request: 'Write a post about our bakery',
      steered: ['make it shorter'],
      setAside: ['show me bike images'],
      message: 'sorry, I meant cafe not bakery',
    });
    expect(text).toContain('<<<\nWrite a post about our bakery\n>>>');
    expect(text).toContain('make it shorter');
    expect(text).toContain('show me bike images');
    expect(text).toContain('<<<\nsorry, I meant cafe not bakery\n>>>');
    // The new message comes last, right before the question.
    expect(text.indexOf('sorry, I meant cafe')).toBeGreaterThan(
      text.indexOf('show me bike images'),
    );
  });

  it('leaves out the empty sections and clips long text', () => {
    const text = triageUserMessage({ ...INPUT, request: 'x'.repeat(5000) });
    expect(text).not.toContain('Already added');
    expect(text).not.toContain('set aside');
    expect(text.length).toBeLessThan(2500);
  });

  it('the system prompt asks for one word and defaults to separate', () => {
    expect(TRIAGE_SYSTEM_PROMPT).toContain(
      'Reply with exactly one word: steer or separate.',
    );
    expect(TRIAGE_SYSTEM_PROMPT).toContain('When unsure, answer separate.');
  });
});

describe('QueuedMessageTriageService', () => {
  function service(
    generate: jest.Mock,
    ready = true,
  ): QueuedMessageTriageService {
    return new QueuedMessageTriageService({
      isReady: () => ready,
      generate,
    } as unknown as ClaudeTextService);
  }

  const reply = (text: string) =>
    jest.fn().mockResolvedValue({
      text,
      inputTokens: 300,
      outputTokens: 1,
      model: 'claude-haiku-5-5',
    });

  it('asks Haiku 5.5 with thinking off, a few tokens and a short deadline', async () => {
    const generate = reply('steer');
    expect(await service(generate).classify(INPUT)).toBe('steer');
    expect(generate).toHaveBeenCalledWith(
      TRIAGE_SYSTEM_PROMPT,
      triageUserMessage(INPUT),
      expect.objectContaining({
        model: 'claude-haiku-5-5',
        disableThinking: true,
        maxTokens: TRIAGE_MAX_TOKENS,
        timeoutMs: TRIAGE_TIMEOUT_MS,
        maxRetries: 0,
      }),
    );
    expect(TRIAGE_MAX_TOKENS).toBeLessThanOrEqual(16);
    expect(TRIAGE_TIMEOUT_MS).toBeLessThanOrEqual(3000);
  });

  it('separate answers separate', async () => {
    expect(await service(reply('separate')).classify(INPUT)).toBe('separate');
  });

  it.each([
    ['an unparsable answer', reply('Sure! This looks related, so steer.')],
    ['a timeout', jest.fn().mockRejectedValue(new Error('Request timed out.'))],
    ['an API error', jest.fn().mockRejectedValue(new Error('529 overloaded'))],
  ])('fail-safe: %s is separate', async (_what, generate) => {
    expect(await service(generate).classify(INPUT)).toBe('separate');
  });

  it('fail-safe: no API key is separate, without a call', async () => {
    const generate = reply('steer');
    expect(await service(generate, false).classify(INPUT)).toBe('separate');
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('createSteeringQueue', () => {
  /** An in-memory queue with the Redis scripts' rules. */
  function store(items: QueuedUserMessage[]) {
    let waiting = [...items];
    return {
      get waiting() {
        return waiting;
      },
      add: (item: QueuedUserMessage) => waiting.push(item),
      edit: (id: string, text: string) => {
        waiting = waiting.map((w) => (w.id === id ? { id, text } : w));
      },
      peek: jest.fn(() => Promise.resolve([...waiting])),
      takeItems: jest.fn((wanted: QueuedUserMessage[]) => {
        const taken = wanted.filter((i) =>
          waiting.some((w) => w.id === i.id && w.text === i.text),
        );
        waiting = waiting.filter((w) => !taken.some((t) => t.id === w.id));
        return Promise.resolve(taken);
      }),
    };
  }

  function judge(verdicts: Record<string, QueueVerdict>) {
    return {
      classify: jest.fn((input: TriageInput) =>
        Promise.resolve(verdicts[input.message] ?? 'separate'),
      ),
    } satisfies QueueClassifier;
  }

  function steering(
    s: ReturnType<typeof store>,
    classifier: QueueClassifier,
    extra: { paused?: () => boolean; now?: () => number } = {},
  ) {
    return createSteeringQueue({
      request: 'Write a post about our bakery',
      classifier,
      peek: s.peek,
      takeItems: s.takeItems,
      paused: extra.paused ?? (() => false),
      now: extra.now,
    });
  }

  it('takes only the steered messages; the others stay queued, in order', async () => {
    const s = store([
      { id: 'q-1', text: 'show me bike images' },
      { id: 'q-2', text: 'sorry, I meant cafe not bakery' },
      { id: 'q-3', text: 'what is the weather' },
    ]);
    const q = steering(s, judge({ 'sorry, I meant cafe not bakery': 'steer' }));

    expect(await q.take()).toEqual([
      { id: 'q-2', text: 'sorry, I meant cafe not bakery' },
    ]);
    expect(s.waiting.map((w) => w.id)).toEqual(['q-1', 'q-3']);
    expect(q.verdictOf('q-1')).toBe('separate');
    expect(q.verdictOf('q-2')).toBe('steer');
  });

  it('every queued message is either taken (steer) or still queued (separate): none is lost', async () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      id: `q-${i}`,
      text: `message ${i}`,
    }));
    const s = store(items);
    const q = steering(
      s,
      judge({
        'message 1': 'steer',
        'message 4': 'steer',
        'message 5': 'steer',
      }),
    );
    const taken = await q.take();
    const ids = [...taken, ...s.waiting].map((m) => m.id).sort();
    expect(ids).toEqual(items.map((m) => m.id).sort());
    for (const m of taken) expect(q.verdictOf(m.id)).toBe('steer');
    for (const m of s.waiting) expect(q.verdictOf(m.id)).toBe('separate');
    // FIFO within the steer class.
    expect(taken.map((m) => m.id)).toEqual(['q-1', 'q-4', 'q-5']);
  });

  it('caches the verdict per item: a set-aside message is not re-asked at later boundaries', async () => {
    const s = store([{ id: 'q-1', text: 'show me bike images' }]);
    const classifier = judge({});
    const q = steering(s, classifier);
    await q.take();
    await q.take();
    await q.take();
    expect(classifier.classify).toHaveBeenCalledTimes(1);
    expect(s.waiting).toHaveLength(1);
  });

  it('an edited message is new words, so it is judged again', async () => {
    const s = store([{ id: 'q-1', text: 'show me bike images' }]);
    const classifier = judge({ 'sorry, I meant cafe not bakery': 'steer' });
    const q = steering(s, classifier);
    expect(await q.take()).toEqual([]);
    s.edit('q-1', 'sorry, I meant cafe not bakery');
    expect(await q.take()).toEqual([
      { id: 'q-1', text: 'sorry, I meant cafe not bakery' },
    ]);
    expect(classifier.classify).toHaveBeenCalledTimes(2);
  });

  it('later judgements see what was steered before them', async () => {
    const s = store([{ id: 'q-1', text: 'make it shorter' }]);
    const classifier = judge({
      'make it shorter': 'steer',
      'add hashtags': 'steer',
    });
    const q = steering(s, classifier);
    await q.take();
    s.add({ id: 'q-2', text: 'add hashtags' });
    await q.take();
    expect(classifier.classify).toHaveBeenLastCalledWith({
      request: 'Write a post about our bakery',
      steered: ['make it shorter'],
      setAside: [],
      message: 'add hashtags',
    });
  });

  it('a classifier that throws counts as separate', async () => {
    const s = store([{ id: 'q-1', text: 'make it shorter' }]);
    const q = steering(s, {
      classify: () => Promise.reject(new Error('boom')),
    });
    expect(await q.take()).toEqual([]);
    expect(q.verdictOf('q-1')).toBe('separate');
    expect(s.waiting).toHaveLength(1);
  });

  it('paused (a question card): nothing is read, judged or taken', async () => {
    const s = store([{ id: 'q-1', text: 'make it shorter' }]);
    const classifier = judge({ 'make it shorter': 'steer' });
    const q = steering(s, classifier, { paused: () => true });
    expect(await q.take()).toEqual([]);
    expect(s.peek).not.toHaveBeenCalled();
    expect(classifier.classify).not.toHaveBeenCalled();
    expect(s.takeItems).not.toHaveBeenCalled();
  });

  it('a pause that arrives during the judgement still takes nothing', async () => {
    const s = store([{ id: 'q-1', text: 'make it shorter' }]);
    let paused = false;
    const q = steering(
      s,
      {
        classify: () => {
          paused = true;
          return Promise.resolve('steer');
        },
      },
      { paused: () => paused },
    );
    expect(await q.take()).toEqual([]);
    expect(s.takeItems).not.toHaveBeenCalled();
  });

  it('out of time at a boundary: the rest wait, unjudged, for the next one', async () => {
    const s = store([
      { id: 'q-1', text: 'make it shorter' },
      { id: 'q-2', text: 'add hashtags' },
    ]);
    let clock = 0;
    const classifier = {
      classify: jest.fn(() => {
        clock += 10_000; // a slow judgement blows the budget
        return Promise.resolve<QueueVerdict>('steer');
      }),
    };
    const q = steering(s, classifier, { now: () => clock });
    expect((await q.take()).map((m) => m.id)).toEqual(['q-1']);
    expect(q.verdictOf('q-2')).toBeUndefined();
    expect(s.waiting.map((m) => m.id)).toEqual(['q-2']);
    expect((await q.take()).map((m) => m.id)).toEqual(['q-2']);
  });
});
