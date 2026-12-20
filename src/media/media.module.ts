import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { CloudinaryService } from './cloudinary.service';
import { TikTokMediaProxyService } from './tiktok-media-proxy.service';
import { BunnyCDNService } from './bunnycdn.service';
import { CloudflareR2Service } from './cloudflare-r2.service';
import { InstagramJpegService } from './instagram-jpeg.service';
import { TemplateImageService } from './template-image.service';
import { VoiceNoteService } from './voice-note.service';
import { MediaController } from './media.controller';
import { TikTokMediaProxyController } from './tiktok-media-proxy.controller';

@Module({
  imports: [ConfigModule, JwtModule.register({})],
  controllers: [MediaController, TikTokMediaProxyController],
  providers: [
    CloudinaryService,
    TikTokMediaProxyService,
    BunnyCDNService,
    CloudflareR2Service,
    InstagramJpegService,
    TemplateImageService,
    VoiceNoteService,
  ],
  exports: [
    CloudinaryService,
    TikTokMediaProxyService,
    BunnyCDNService,
    CloudflareR2Service,
    InstagramJpegService,
    TemplateImageService,
    VoiceNoteService,
  ],
})
export class MediaModule {}
