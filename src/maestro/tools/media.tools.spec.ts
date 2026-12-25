import type { ToolContext } from '../maestro.types';
import { createMediaTools, NO_STOCK_INSTRUCTION } from './media.tools';

const task: ToolContext = {
  userId: 'u1',
  workspaceId: 'ws-1',
  turn: {
    tainted: false,
    plan: {
      steps: [{ id: 'img', label: 'Pick an image', status: 'active' }],
    },
  },
};

function search() {
  const [tool] = createMediaTools(
    { searchPhotos: () => Promise.resolve({ results: [] }) } as never,
    { searchPhotos: () => Promise.resolve({ items: [] }) } as never,
  );
  return tool;
}

describe('search_media with nothing found', () => {
  it('sends a post under way on to made pictures, not to a dead end', async () => {
    const tool = search();
    expect(tool.name).toBe('search_media');
    expect(await tool.handler({ query: 'cake' }, task)).toMatchObject({
      items: [],
      instruction: NO_STOCK_INSTRUCTION,
    });
  });

  it('says only that nothing was found outside a task', async () => {
    const out = await search().handler(
      { query: 'cake' },
      { ...task, turn: { tainted: false } },
    );
    expect(out).toMatchObject({ note: 'No results for that query.' });
    expect(out).not.toHaveProperty('instruction');
  });
});
