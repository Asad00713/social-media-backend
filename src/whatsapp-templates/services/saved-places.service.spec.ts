import { whatsappSavedPlaces } from '../../drizzle/schema/whatsapp-template-records.schema';
import { SavedPlacesService } from './saved-places.service';

// No HTTP here: the service only reads and writes its own table. The
// workspace scoping is proven on a real database in the `.db.spec`.

const WS = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const PLACE_ID = '44444444-4444-4444-8444-444444444444';

/** A drizzle stand-in recording the select/insert chains. */
function fakeDb(rows: unknown[]) {
  const calls = {
    from: [] as unknown[],
    where: [] as unknown[],
    orderBy: [] as unknown[],
    insertInto: [] as unknown[],
    values: [] as unknown[],
  };
  const db = {
    select: jest.fn(() => ({
      from: (t: unknown) => {
        calls.from.push(t);
        return {
          where: (w: unknown) => {
            calls.where.push(w);
            return {
              orderBy: (...o: unknown[]) => {
                calls.orderBy.push(o);
                return Promise.resolve(rows);
              },
            };
          },
        };
      },
    })),
    insert: jest.fn((t: unknown) => {
      calls.insertInto.push(t);
      return {
        values: (v: unknown) => {
          calls.values.push(v);
          return { returning: () => Promise.resolve(rows) };
        },
      };
    }),
  };
  return { db, calls };
}

describe('SavedPlacesService', () => {
  it('list maps numeric strings to numbers (40.712800 → 40.7128)', async () => {
    const { db, calls } = fakeDb([
      {
        id: PLACE_ID,
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: '40.712800',
        longitude: '-74.006000',
      },
    ]);
    const service = new SavedPlacesService(db as never);

    await expect(service.list(WS)).resolves.toEqual({
      places: [
        {
          id: PLACE_ID,
          name: 'Daybreak Roasters',
          address: '12 Mott St, New York',
          latitude: 40.7128,
          longitude: -74.006,
        },
      ],
    });
    expect(calls.from).toEqual([whatsappSavedPlaces]);
    expect(calls.where).toHaveLength(1);
    expect(calls.orderBy).toHaveLength(1);
  });

  it('list answers an empty list when the workspace has none', async () => {
    const { db } = fakeDb([]);
    await expect(new SavedPlacesService(db as never).list(WS)).resolves.toEqual(
      { places: [] },
    );
  });

  it('create stores the place for the workspace and its creator, and answers numbers', async () => {
    const { db, calls } = fakeDb([
      {
        id: PLACE_ID,
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: '40.712800',
        longitude: '-180.000000',
      },
    ]);
    const service = new SavedPlacesService(db as never);

    await expect(
      service.create(WS, USER, {
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: 40.7128,
        longitude: -180,
      }),
    ).resolves.toEqual({
      id: PLACE_ID,
      name: 'Daybreak Roasters',
      address: '12 Mott St, New York',
      latitude: 40.7128,
      longitude: -180,
    });
    expect(calls.insertInto).toEqual([whatsappSavedPlaces]);
    expect(calls.values).toEqual([
      {
        workspaceId: WS,
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: 40.7128,
        longitude: -180,
        createdByUserId: USER,
      },
    ]);
  });
});
