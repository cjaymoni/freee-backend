import { NotificationModule } from '../notification/notification.module';
import { RealtimeModule } from '../chat/realtime.module';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ItemService } from './item.service';
import { ItemController } from './item.controller';
import { ItemEntity } from './entities/item.entity';
import { ItemImageEntity } from './entities/item-image.entity';
import { ItemImageService } from './item-image.service';
import { ItemImageController } from './item-image.controller';

import { CloudinaryModule } from '../cloudinary/cloudinary.module';

import { SavedItemEntity } from '../saved-item/entities/saved-item.entity';
import { LocationEntity } from '../user/entities/location.entity';
import { ItemViewModule } from '../item-view/item-view.module';
import { SearchModule } from '../search/search.module';
import { LocationsModule } from '../locations/locations.module';
import { ListingAutoReviewModule } from '../listing-auto-review/listing-auto-review.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ItemEntity,
      ItemImageEntity,
      SavedItemEntity,
      LocationEntity,
    ]),
    CloudinaryModule,
    ItemViewModule,
    SearchModule,
    NotificationModule,
    LocationsModule,
    ListingAutoReviewModule,
    // Closing requests on a deleted listing closes any open confirm sheet.
    RealtimeModule,
  ],
  controllers: [ItemController, ItemImageController],
  providers: [ItemService, ItemImageService],
  exports: [ItemService, ItemImageService],
})
export class ItemModule {}
