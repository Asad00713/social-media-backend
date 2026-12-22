import { BadRequestException } from '@nestjs/common';
import {
  parseTelegramItemId,
  telegramItemId,
  telegramMessageId,
} from './telegram-item-id';

describe('telegramItemId', () => {
  it('qualifies the message id by its chat', () => {
    expect(telegramItemId(100, 5)).toBe('100:5');
    expect(telegramItemId('200', '5')).toBe('200:5');
  });

  it('keeps a group chat id negative', () => {
    expect(telegramItemId(-1001234, 8)).toBe('-1001234:8');
  });
});

describe('parseTelegramItemId', () => {
  it('reads a qualified id, splitting on the last colon', () => {
    expect(parseTelegramItemId('100:5')).toEqual({
      chatId: '100',
      messageId: 5,
    });
    expect(parseTelegramItemId('-1001234:8')).toEqual({
      chatId: '-1001234',
      messageId: 8,
    });
  });

  it('reads a bare legacy id as the message id, with no chat', () => {
    expect(parseTelegramItemId('42')).toEqual({ chatId: null, messageId: 42 });
  });

  it('refuses anything that is not a Telegram id', () => {
    for (const bad of [
      '',
      'abc',
      '0',
      '-5',
      '4.2',
      ' 42',
      '0x2A',
      '100:',
      ':5',
      'x:5',
      '1:2:3',
      '100:abc',
      'wamid.X',
    ]) {
      expect(parseTelegramItemId(bad)).toBeNull();
    }
  });
});

describe('telegramMessageId', () => {
  it('a qualified id of this chat gives its message id', () => {
    expect(telegramMessageId('100:5', '100')).toBe(5);
    expect(telegramMessageId('-1001234:8', '-1001234')).toBe(8);
    expect(telegramMessageId('-1001234:8', -1001234)).toBe(8);
  });

  it('a bare legacy id is the message id, in the given chat', () => {
    expect(telegramMessageId('42', '100')).toBe(42);
  });

  it('a qualified id of another chat is a 400', () => {
    expect(() => telegramMessageId('200:5', '100')).toThrow(
      BadRequestException,
    );
    // The minus sign is part of the chat: -100 is not 100.
    expect(() => telegramMessageId('-100:5', '100')).toThrow(
      BadRequestException,
    );
  });

  it('an unreadable id is a 400', () => {
    expect(() => telegramMessageId('abc', '100')).toThrow(BadRequestException);
    expect(() => telegramMessageId('100:abc', '100')).toThrow(
      BadRequestException,
    );
  });
});
