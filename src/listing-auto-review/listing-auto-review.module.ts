import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { NotificationModule } from '../notification/notification.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { ListingAutoReviewEntity } from './entities/listing-auto-review.entity';
import { GeminiListingReviewer } from './gemini-listing-reviewer';
import { ListingAutoReviewService } from './listing-auto-review.service';
import { LISTING_REVIEWER } from './listing-reviewer';
import { ReviewImageLoader } from './review-image-loader';

/**
 * AI review of new listings. To use another model, bind LISTING_REVIEWER to
 * a different ListingReviewer here; nothing else changes.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([ListingAutoReviewEntity]),
    NotificationModule,
    CloudinaryModule,
  ],
  providers: [
    ListingAutoReviewService,
    ReviewImageLoader,
    { provide: LISTING_REVIEWER, useClass: GeminiListingReviewer },
  ],
  exports: [ListingAutoReviewService],
})
export class ListingAutoReviewModule {}
