import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateBillingDetailsDto } from './billing-details.dto';

function parse(body: unknown) {
  const dto = plainToInstance(UpdateBillingDetailsDto, body);
  return { dto, errors: validate(dto) };
}

const VALID = {
  name: 'Ada Ltd',
  address: { line1: '1 Analytical St', city: 'London', country: 'GB' },
  taxId: 'GB123456789',
};

describe('UpdateBillingDetailsDto', () => {
  it('accepts a name, an address with a country, and a tax ID', async () => {
    expect(await parse(VALID).errors).toHaveLength(0);
  });

  it('needs only a name and a country', async () => {
    const { dto, errors } = parse({ name: 'Ada', address: { country: 'gb' } });
    expect(await errors).toHaveLength(0);
    expect(dto.address.country).toBe('GB');
    expect(dto.address.line1).toBeNull();
    expect(dto.taxId).toBeNull();
  });

  it('trims, and turns blank optional fields into null (so they clear)', async () => {
    const { dto, errors } = parse({
      name: '  Ada Ltd ',
      address: { line1: '  ', postalCode: ' N1 9GU ', country: ' GB ' },
      taxId: '   ',
    });
    expect(await errors).toHaveLength(0);
    expect(dto.name).toBe('Ada Ltd');
    expect(dto.address.line1).toBeNull();
    expect(dto.address.postalCode).toBe('N1 9GU');
    expect(dto.taxId).toBeNull();
  });

  it.each([
    ['no name', { ...VALID, name: undefined }],
    ['a blank name', { ...VALID, name: '   ' }],
    ['a name over 256', { ...VALID, name: 'x'.repeat(257) }],
    ['no address', { ...VALID, address: undefined }],
    ['no country', { ...VALID, address: { line1: 'x' } }],
    ['a country name', { ...VALID, address: { country: 'United Kingdom' } }],
    ['a three-letter country', { ...VALID, address: { country: 'GBR' } }],
    ['a tax ID over 64', { ...VALID, taxId: 'x'.repeat(65) }],
    ['a number for a line', { ...VALID, address: { line1: 5, country: 'GB' } }],
  ])('rejects %s', async (_label, body) => {
    expect(await parse(body).errors).not.toHaveLength(0);
  });
});
