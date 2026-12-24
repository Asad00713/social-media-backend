import { describeInboxDb } from '../inbox/testing/inbox-db';
import { codeOf, WABA } from './testing/campaign-db';
import {
  metaError,
  phoneOf,
  seedReady,
  withRunWorld,
  type RunWorld,
} from './testing/run-world';

const MINUTE = 60_000;

const launch = async (w: RunWorld, people: number, from = 0) => {
  const id = await seedReady(w, people, { from });
  await w.lifecycle.launch(w.workspaceId, w.ownerId, id, { people });
  return id;
};

const tally = async (w: RunWorld, id: string) => {
  const n: Record<string, number> = {};
  for (const p of await w.people(id)) {
    const key = p.reason ? `${p.state}:${p.reason}` : p.state;
    n[key] = (n[key] ?? 0) + 1;
  }
  return n;
};

const used = async (w: RunWorld) =>
  (
    await w.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM whatsapp_send_ledger WHERE limit_key = $1`,
      [WABA],
    )
  ).rows[0].n;

const silence = () => metaError(null, { httpStatus: 0, type: 'NETWORK' });

describeInboxDb('Sending (real Postgres)', () => {
  it('stays inside the daily limit, and goes on when places are free again', () =>
    withRunWorld(async (w) => {
      w.meta = { perDay: 13, isUnlimited: false };
      const a = await launch(w, 9);
      const b = await launch(w, 9, 100);
      await w.drain();
      // The first one goes first; the second gets what is left.
      expect(await tally(w, a)).toEqual({ sent: 9 });
      expect(await tally(w, b)).toEqual({ sent: 4, waiting: 5 });
      expect(await used(w)).toBe(13);

      const report = await w.report.report(w.workspaceId, b);
      expect(report.people).toMatchObject({ total: 9, reached: 4, waiting: 5 });
      const wait = new Date(report.nextAt!).getTime() - Date.now();
      expect(wait).toBeGreaterThan(23 * 60 * MINUTE);
      expect(report.days.reduce((n, d) => n + d.waiting, 0)).toBe(5);

      await w.client.query(
        `UPDATE whatsapp_send_ledger SET sent_at = sent_at - interval '25 hours'`,
      );
      await w.drain();
      expect(await tally(w, b)).toEqual({ sent: 9 });
    }));

  it('"go first" takes the places of the campaign before it', () =>
    withRunWorld(async (w) => {
      w.meta = { perDay: 6, isUnlimited: false };
      const a = await launch(w, 6);
      const b = await launch(w, 6, 100);
      await w.lifecycle.goFirst(w.workspaceId, w.ownerId, b);
      await w.drain();
      expect(await tally(w, a)).toEqual({ waiting: 6 });
      expect(await tally(w, b)).toEqual({ sent: 6 });
    }));

  it('leaves out whoever said stop or lost their opt-in after the launch', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 4);
      await w.client.query(
        `INSERT INTO whatsapp_marketing_stops (waba_id, phone_e164, how) VALUES ($1, $2, 'typed')`,
        [WABA, phoneOf(0)],
      );
      await w.client.query(
        `DELETE FROM whatsapp_contact_consents WHERE contact_key = $1`,
        [phoneOf(1).slice(1)],
      );
      await w.client.query(`DELETE FROM contacts WHERE phone_e164 = $1`, [
        phoneOf(2),
      ]);
      await w.drain();
      expect(w.send).toHaveBeenCalledTimes(1);
      expect(await tally(w, id)).toEqual({
        'skipped:stopped': 1,
        'skipped:no_opt_in': 1,
        'skipped:removed': 1,
        sent: 1,
      });
    }));

  it('a refusal for everyone pauses; the people keep their place and their tries', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 3);
      w.send.mockRejectedValue(metaError(131042));
      await w.drain();
      expect(await w.statusOf(id)).toBe('paused');
      expect((await w.people(id)).map((p) => [p.state, p.attempts])).toEqual(
        Array(3).fill(['waiting', 0]),
      );
      expect(await used(w)).toBe(0);
      expect(w.news).toEqual([
        { id, news: { kind: 'paused', reason: 'payment' } },
      ]);
      expect((await w.report.report(w.workspaceId, id)).pause).toMatchObject({
        reason: 'payment',
        code: 131042,
      });
    }));

  it('five people refused for one unknown reason is not about them', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 5);
      w.send.mockRejectedValue(metaError(99999));
      await w.drain();
      expect(await w.statusOf(id)).toBe('paused');
      expect(await tally(w, id)).toEqual({ waiting: 5 });
    }));

  it('no answer: Meta’s receipts for others decide, never a second message at once', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 2);
      w.send.mockRejectedValue(silence());
      await w.drain();
      expect(await tally(w, id)).toEqual({ checking: 2 });
      expect(await used(w)).toBe(2);

      // Silence, but no receipt at all reaches us: that proves nothing.
      const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
      await w.tick.sweep(at(20));
      expect(await tally(w, id)).toEqual({ checking: 2 });

      for (const again of [2, 3]) {
        await w.accounts.heardFrom(WABA, at(again * 20));
        await w.tick.sweep(at(again * 20));
        expect(await tally(w, id)).toEqual({ waiting: 2 });
        await w.drain();
        expect((await w.people(id)).map((p) => p.attempts)).toEqual([
          again,
          again,
        ]);
      }
      await w.accounts.heardFrom(WABA, at(80));
      await w.tick.sweep(at(80));
      expect(await tally(w, id)).toEqual({ 'failed:no_answer': 2 });
      expect(w.send).toHaveBeenCalledTimes(6);

      // "Try again" starts it over.
      w.send.mockImplementation((_t, _p, i) =>
        Promise.resolve({
          messageId: `again.${i.to}`,
          waId: i.to,
          isHeld: false,
        }),
      );
      await w.lifecycle.retry(w.workspaceId, w.ownerId, id);
      await w.drain();
      expect(await tally(w, id)).toEqual({ sent: 2 });
      expect(
        await codeOf(w.lifecycle.retry(w.workspaceId, w.ownerId, id)),
      ).toBe('NOTHING_TO_RETRY');
    }));

  it('a busy number rests without counting a try; a temporary error counts', () =>
    withRunWorld(async (w) => {
      const id = await launch(w, 2);
      w.send
        .mockRejectedValueOnce(metaError(130429))
        .mockRejectedValueOnce(metaError(131000));
      await w.drain();
      const people = await w.people(id);
      expect(people.map((p) => p.state)).toEqual(['waiting', 'waiting']);
      expect(people.map((p) => p.attempts).sort()).toEqual([0, 1]);
      expect(people.every((p) => p.next_try_at! > new Date())).toBe(true);
      expect(await used(w)).toBe(0);
    }));
});
