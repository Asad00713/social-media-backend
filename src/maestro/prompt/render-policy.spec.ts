import {
  CONFIRM_BEFORE_SEND_POLICY,
  STATIC_SYSTEM_PROMPT,
  bridgeChannelPolicy,
} from './system-prompt';

/**
 * The rendering, file, chart, platform-rules and picture instructions.
 * Prompt tests: they assert the INSTRUCTION is there and unambiguous; the
 * model's obedience is checked live.
 */
describe('rendering and the new tools in the system prompt', () => {
  const prompt = STATIC_SYSTEM_PROMPT;
  const section = (heading: string) => {
    const at = prompt.indexOf(heading);
    expect(at).toBeGreaterThan(-1);
    const next = prompt.indexOf('\n## ', at + heading.length);
    return prompt.slice(at, next === -1 ? undefined : next);
  };

  it('says the reply is real Markdown, and what renders', () => {
    const s = section('## Formatting a reply');
    for (const thing of [
      'headings',
      'numbered',
      'tables',
      'links',
      'task lists',
    ]) {
      expect(s).toContain(thing);
    }
  });

  it('routes comparisons to tables and numbers to show_chart / KPI tiles', () => {
    const s = section('## Formatting a reply');
    expect(s).toMatch(/Comparisons and rankings .* table/);
    expect(s).toMatch(
      /over time, or shares of a whole, go in a chart: call show_chart/,
    );
    expect(s).toMatch(/KPI tiles: show_chart with type 'kpi'/);
  });

  it('keeps horizontal rules out', () => {
    expect(section('## Formatting a reply')).toMatch(/Never a horizontal rule/);
    expect(prompt).toContain('Never with a --- rule');
  });

  it('names export_file, platform_requirements and view_media with their triggers', () => {
    const s = section('## Files, platform rules and looking at pictures');
    expect(s).toMatch(
      /export_file — when the user asks for a CSV, an Excel sheet, a PDF/,
    );
    expect(s).toMatch(
      /platform_requirements .* BEFORE writing or checking a post .* instead of web_search/,
    );
    expect(s).toMatch(/view_media — look at the workspace's own pictures/);
  });

  it('sends platform limits to platform_requirements before the web', () => {
    const s = section('## Web search');
    expect(s).toMatch(/call platform_requirements FIRST/);
  });

  it('cites web facts by the citation number the result carries, never invented', () => {
    const s = section('## Web search');
    expect(s).toMatch(/every web result carries a citation number/);
    expect(s).toMatch(/never invent a number/);
    expect(s).toMatch(/continue across every search in the turn/);
  });

  it('the new reads never confirm', () => {
    for (const t of [
      'show_chart',
      'platform_requirements',
      'view_media',
      'export_file',
    ]) {
      expect(CONFIRM_BEFORE_SEND_POLICY).toContain(t);
    }
  });

  it('the bridges are told files and charts arrive without Markdown', () => {
    const block = bridgeChannelPolicy('whatsapp');
    expect(block).toMatch(/export_file is sent here by the system/);
    expect(block).toMatch(/show_chart chart arrives as a short text summary/);
    expect(block).toMatch(/Do NOT use Markdown/);
  });
});
