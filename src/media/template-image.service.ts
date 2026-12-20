import { Injectable, Logger } from '@nestjs/common';
import { sniffMedia } from '../media-library/lib/media-allowlist';
import type { TemplateSendValues } from '../whatsapp-templates/types/send-contract';
import { InstagramJpegService } from './instagram-jpeg.service';

/** The picture types a WhatsApp template header or card takes (Meta: JPEG, PNG). */
const TEMPLATE_IMAGE_MIME = new Set(['image/jpeg', 'image/png']);

/**
 * WhatsApp fetches a template's header and card pictures from the link we
 * send, and checks the BYTES: a WebP saved as `.jpg` (common for pictures
 * saved from the web) passes our upload, which trusts the browser's type,
 * and then fails at Meta with 131053 "Media upload error" after the user
 * pressed Send.
 *
 * So, before a template is sent, every picture link is read (first bytes
 * only). A real JPEG or PNG goes as it is. Any other picture goes as the
 * JPEG copy the Instagram path already makes and keeps on R2 (one copy per
 * source URL, reused). A video, a document, or a link we cannot read goes as
 * it is: Meta decides, exactly as before this check.
 *
 * Never throws: a failure here must not turn a send that may work into one
 * that surely does not.
 */
@Injectable()
export class TemplateImageService {
  private readonly logger = new Logger(TemplateImageService.name);

  constructor(private readonly jpeg: InstagramJpegService) {}

  /** A link WhatsApp can take as a template picture. */
  async forTemplate(url: string): Promise<string> {
    let head: Buffer;
    try {
      head = await this.jpeg.readHead(url);
    } catch {
      return url;
    }
    const found = sniffMedia(head);
    if (!found || found.kind !== 'image') return url;
    if (TEMPLATE_IMAGE_MIME.has(found.mime)) return url;
    try {
      return await this.jpeg.ensureJpeg(url);
    } catch (error) {
      this.logger.warn(
        `A ${found.ext.toUpperCase()} template picture could not be converted to JPEG: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return url;
    }
  }

  /** `values` with every header and card link made sendable; a new object. */
  async sendableValues(
    values: TemplateSendValues,
  ): Promise<TemplateSendValues> {
    const out: TemplateSendValues = { ...values };
    const header = values.header;
    if (header && 'media' in header && typeof header.media?.link === 'string') {
      out.header = {
        media: {
          ...header.media,
          link: await this.forTemplate(header.media.link),
        },
      };
    }
    if (values.cards) {
      out.cards = await Promise.all(
        values.cards.map(async (card) =>
          typeof card.media?.link === 'string'
            ? {
                ...card,
                media: {
                  ...card.media,
                  link: await this.forTemplate(card.media.link),
                },
              }
            : card,
        ),
      );
    }
    return out;
  }
}
