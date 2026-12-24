// Whether a reply to a campaign says "no more offers".
//
// Hand-written: no maintained package covers this in the languages our users
// write in. A reply that IS one of these is a stop. One that only holds such a
// word ("please stop by at 5") is never decided by us: a person is asked.

/** The whole reply, after `plain`. */
const STOP = new Set(
  [
    // English
    'stop, stop all, stopall, unsubscribe, unsub, opt out, optout, stop promotions, stop messages, stop messaging, stop messaging me, stop sending messages, stop sending, stop it, please stop, stop please, remove me, no more messages, no more offers, dont message me, do not message me, dont send me messages',
    // Roman Urdu and Hindi
    'band karo, band kro, band kar do, band krdo, band kr do, band karein, band karen, isay band karo, message band karo, msg band karo, messages band karo, mat bhejo, mat bhejein, message mat bhejo, msg mat bhejo, messages mat bhejo, message na bhejo, msg na bhejo, mujhe message mat karo',
    'بند کرو, بند کریں, بند کر دو, بند کر دیں, بند کردیں, میسج بند کرو, میسج نہ بھیجیں, مت بھیجو, مت بھیجیں',
    'बंद करो, बंद करें, बंद कर दो, मत भेजो, मैसेज मत भेजो, रोकें',
    // Arabic
    'توقف, قف, ايقاف, إيقاف, أوقف, الغاء الاشتراك, إلغاء الاشتراك, الغاء, إلغاء',
    // Spanish, Portuguese
    'parar, alto, baja, darme de baja, dar de baja, cancelar suscripcion, no mas mensajes, detener promociones, pare, sair, descadastrar, cancelar inscricao, cancelar assinatura, interromper promocoes',
    // French, German, Italian, Dutch
    'arret, arreter, arretez, desabonner, me desabonner, se desabonner, desinscription, stopp, abmelden, abbestellen, keine nachrichten mehr, disiscrivimi, cancellami, annulla iscrizione, afmelden, uitschrijven',
    // Turkish, Indonesian, Malay, Russian
    'durdur, abonelikten cik, mesaj atmayin, berhenti, berhenti langganan, hentikan, henti, стоп, отписаться, отписка',
  ]
    .join(', ')
    .split(',')
    .map(plain),
);

/** The whole reply, when it can mean something else too. */
const MAYBE = new Set(
  'cancel, end, quit, remove, not interested, no thanks, no thank you, leave me alone, spam, basta, iptal, nahi chahiye, nahin chahiye, dont want, i dont want this, نہیں چاہیے, नहीं चाहिए'
    .split(',')
    .map(plain),
);

/** Anywhere in a short reply. Only words that seldom mean anything else. */
const INSIDE = [
  'stop',
  'unsubscribe',
  'opt out',
  'band karo',
  'band kro',
  'band kar do',
  'mat bhejo',
  'mat bhejein',
  'na bhejo',
  'dont message',
  'dont send',
  'بند کر',
  'مت بھیج',
  'बंद कर',
  'मत भेज',
].map(plain);

const SHORT_REPLY_WORDS = 10;

/** Lower case, no accents, marks or emoji; one space between words. */
function plain(text: string): string {
  return (
    text
      .normalize('NFKD')
      .toLowerCase()
      .replace(/['’`ʼ]/g, '')
      // eslint-disable-next-line no-misleading-character-class -- marks on their own, to remove them
      .replace(/[\u0300-\u036f\u0610-\u061a\u0640\u064b-\u065f\u0670]/g, '')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()
  );
}

export function stopMeaningOf(text: string): 'stop' | 'maybe' | null {
  const said = plain(text);
  if (said === '') return null;
  if (STOP.has(said)) return 'stop';
  if (MAYBE.has(said)) return 'maybe';
  if (said.split(' ').length > SHORT_REPLY_WORDS) return null;
  const padded = ` ${said} `;
  // Urdu and Hindi verbs carry endings, so only the start is fixed.
  return INSIDE.some((w) =>
    padded.includes(/^[a-z ]+$/.test(w) ? ` ${w} ` : ` ${w}`),
  )
    ? 'maybe'
    : null;
}
