// What a WhatsApp account has ready for the types that need more than text
// (spec §5.6.3): a catalogue, published Flows, Calling per number.
// Mirrors socialmedia-frontend src/features/whatsapp-templates/types/builder.types.ts
// `Readiness`; change both together. `unknown` = we could not ask Meta, so no
// rule fails on it.

export interface Readiness {
  catalog: {
    state: 'connected' | 'missing' | 'unknown';
    catalogId?: string;
    name?: string;
  };
  flows: {
    state: 'ok' | 'none' | 'unknown';
    published: { id: string; name: string; categories: string[] }[];
  };
  calling: {
    channelId: number;
    displayPhoneNumber: string;
    state: 'enabled' | 'disabled' | 'unknown';
  }[];
}
