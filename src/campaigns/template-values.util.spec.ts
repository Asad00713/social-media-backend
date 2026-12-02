import {
  checkTemplateValues,
  MAX_TEMPLATE_BLANKS,
  MAX_TEMPLATE_VALUE_LENGTH,
} from './template-values.util';

describe('checkTemplateValues', () => {
  it('accepts a filled-in set of blanks', () => {
    expect(
      checkTemplateValues({ drink: 'Cold brew', price: 'Rs. 450' }),
    ).toBeNull();
  });

  it('accepts an empty object — a template whose blanks are not filled yet', () => {
    expect(checkTemplateValues({})).toBeNull();
  });

  it('accepts undefined — a slot not made from a template', () => {
    expect(checkTemplateValues(undefined)).toBeNull();
  });

  it('accepts null — clearing the blanks', () => {
    expect(checkTemplateValues(null)).toBeNull();
  });

  it('accepts an empty string value — a blank deliberately left blank', () => {
    expect(checkTemplateValues({ drink: '' })).toBeNull();
  });

  it('rejects an array, which would store positionally and read back wrong', () => {
    expect(checkTemplateValues(['Cold brew'])?.reason).toMatch(
      /must be an object/,
    );
  });

  it('rejects a bare string', () => {
    expect(checkTemplateValues('Cold brew')?.reason).toMatch(
      /must be an object/,
    );
  });

  it('rejects a number', () => {
    expect(checkTemplateValues(42)?.reason).toMatch(/must be an object/);
  });

  it('rejects a non-text value, which the renderer could not substitute', () => {
    expect(checkTemplateValues({ price: 450 })?.reason).toMatch(/must be text/);
  });

  it('rejects a nested object — blanks are flat', () => {
    expect(checkTemplateValues({ drink: { name: 'x' } })?.reason).toMatch(
      /must be text/,
    );
  });

  it('rejects a key that is not a placeholder name', () => {
    expect(checkTemplateValues({ 'drink name': 'x' })?.reason).toMatch(
      /not a valid placeholder name/,
    );
    expect(checkTemplateValues({ 'a.b': 'x' })?.reason).toMatch(
      /not a valid placeholder name/,
    );
    expect(checkTemplateValues({ '': 'x' })?.reason).toMatch(
      /not a valid placeholder name/,
    );
  });

  it('accepts the characters a placeholder name may hold', () => {
    expect(
      checkTemplateValues({ drink_name: 'x', 'price-2': 'y', A1: 'z' }),
    ).toBeNull();
  });

  it('treats __proto__ as an ordinary blank rather than a prototype write', () => {
    // An object literal's `__proto__:` sets the prototype instead of a key, so
    // it has to be defined explicitly to arrive as a real own property — which
    // is what a JSON body would deliver.
    const payload = JSON.parse(
      '{"__proto__":"x","drink":"Cold brew"}',
    ) as Record<string, string>;

    // It passes the name pattern, so it is accepted as a blank — and the
    // thing that must not happen is it reaching Object.prototype.
    expect(checkTemplateValues(payload)).toBeNull();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('x');
  });

  it('caps how many blanks one slot may carry', () => {
    const tooMany: Record<string, string> = {};
    for (let i = 0; i <= MAX_TEMPLATE_BLANKS; i += 1) tooMany[`k${i}`] = 'v';
    expect(checkTemplateValues(tooMany)?.reason).toMatch(/at most/);
  });

  it('allows exactly the cap', () => {
    const atCap: Record<string, string> = {};
    for (let i = 0; i < MAX_TEMPLATE_BLANKS; i += 1) atCap[`k${i}`] = 'v';
    expect(checkTemplateValues(atCap)).toBeNull();
  });

  it('caps how long one blank may be', () => {
    expect(
      checkTemplateValues({ drink: 'x'.repeat(MAX_TEMPLATE_VALUE_LENGTH + 1) })
        ?.reason,
    ).toMatch(/longer than/);
  });

  it('allows a value exactly at the length cap', () => {
    expect(
      checkTemplateValues({ drink: 'x'.repeat(MAX_TEMPLATE_VALUE_LENGTH) }),
    ).toBeNull();
  });

  it('names the offending blank so the error is actionable', () => {
    expect(checkTemplateValues({ ok: 'fine', price: 9 })?.reason).toContain(
      'price',
    );
  });
});
