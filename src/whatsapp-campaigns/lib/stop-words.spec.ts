import { stopMeaningOf } from './stop-words';

describe('stopMeaningOf', () => {
  it.each([
    'STOP',
    'stop!!',
    'Stop promotions',
    'Unsubscribe 🙏',
    "Don't message me",
    'Band karo',
    'بند کرو',
    'إلغاء الاشتراك',
    'Désabonner',
    'Не... стоп'.slice(6),
  ])('%s is a stop', (text) => expect(stopMeaningOf(text)).toBe('stop'));

  it.each([
    'not interested',
    'please stop sending these',
    'can you stop by at 5',
    'yaar mat bhejo ye sab',
    'cancel',
  ])('%s is asked about', (text) => expect(stopMeaningOf(text)).toBe('maybe'));

  it.each([
    '',
    '👍',
    'How much is it?',
    'nonstop music',
    'I walked past the bus stop near your shop today and saw the new red dress there',
  ])('%s is an ordinary reply', (text) =>
    expect(stopMeaningOf(text)).toBeNull(),
  );
});
