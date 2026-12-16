import { Inject, Injectable } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { whatsappSavedPlaces } from '../../drizzle/schema/whatsapp-template-records.schema';
import type { CreateSavedPlaceDto } from '../dto/create-saved-place.dto';

const p = whatsappSavedPlaces;

/** One saved place, as the FE's `SavedPlace` (FE-1, `types/template-api.ts`). */
export interface SavedPlace {
  id: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
}

/** The columns a saved place answers with. */
const PLACE_COLUMNS = {
  id: p.id,
  name: p.name,
  address: p.address,
  latitude: p.latitude,
  longitude: p.longitude,
};

/**
 * A row as the API answers it. Postgres `numeric` reaches the driver as a
 * string (`'40.712800'`); the API answers numbers (`40.7128`).
 */
function toPlace(row: {
  id: string;
  name: string;
  address: string;
  latitude: number | string;
  longitude: number | string;
}): SavedPlace {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
  };
}

/**
 * Saved places for location headers (spec 5.13 "Saved places"). Always
 * scoped to one workspace: another workspace's places are never listed.
 */
@Injectable()
export class SavedPlacesService {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  /** `GET /saved-places`: this workspace's places, by name (case ignored). */
  async list(workspaceId: string): Promise<{ places: SavedPlace[] }> {
    const rows = await this.db
      .select(PLACE_COLUMNS)
      .from(p)
      .where(eq(p.workspaceId, workspaceId))
      .orderBy(asc(sql`lower(${p.name})`), asc(p.name), asc(p.id));
    return { places: rows.map(toPlace) };
  }

  /** `POST /saved-places`: 201 with the place as stored (6 decimals). */
  async create(
    workspaceId: string,
    userId: string,
    dto: CreateSavedPlaceDto,
  ): Promise<SavedPlace> {
    const [row] = await this.db
      .insert(p)
      .values({
        workspaceId,
        name: dto.name,
        address: dto.address,
        latitude: dto.latitude,
        longitude: dto.longitude,
        createdByUserId: userId,
      })
      .returning(PLACE_COLUMNS);
    return toPlace(row);
  }
}
