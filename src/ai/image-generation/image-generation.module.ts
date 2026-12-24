import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai.module';
import { MediaLibraryModule } from '../../media-library/media-library.module';
import { BrandKitModule } from '../../brand-kit/brand-kit.module';
import { WorkersAiImageClient } from './workers-ai-image.client';
import { ImagePromptEnhancer } from './image-prompt-enhancer';
import { ImageGenerationService } from './image-generation.service';

/**
 * Image generation (FLUX.2 on Cloudflare Workers AI) with its hidden prompt
 * enhancer. Its own module, not part of AiModule: it saves into the Library,
 * and MediaLibraryModule already imports AiModule, so AiModule importing the
 * Library back would cycle. Import this module wherever a picture is made.
 */
@Module({
  imports: [ConfigModule, AiModule, MediaLibraryModule, BrandKitModule],
  providers: [
    WorkersAiImageClient,
    ImagePromptEnhancer,
    ImageGenerationService,
  ],
  exports: [ImageGenerationService, ImagePromptEnhancer],
})
export class ImageGenerationModule {}
