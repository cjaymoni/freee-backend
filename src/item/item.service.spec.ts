import { Test, TestingModule } from '@nestjs/testing';
import { ChatRealtimeService } from '../chat/chat-realtime.service';
import { ChatEvents } from '../chat/chat.constants';
import {
  ItemRequestEntity,
  RequestStatus,
} from '../item-request/entities/item-request.entity';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ItemService } from './item.service';
import { LockNamespace } from '../common/advisory-lock';
import {
  ItemEntity,
  ItemCondition,
  ItemStatus,
  ModerationStatus,
  PickupType,
} from './entities/item.entity';
import { ItemImageEntity } from './entities/item-image.entity';
import { ItemResponseDto } from './dto/item-response.dto';
import { CreateItemDto } from './dto/create-item.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { UserEntity } from '../user/entities/user.entity';
import { SavedItemEntity } from '../saved-item/entities/saved-item.entity';
import { LocationEntity } from '../user/entities/location.entity';
import { ItemViewService } from '../item-view/item-view.service';
import { SearchService } from '../search/search.service';
import { LocationNamesService } from '../locations/location-names.service';
import { NotificationService } from '../notification/notification.service';
import { StaffInboxService } from '../notification/staff-inbox.service';
import { ListingAutoReviewService } from '../listing-auto-review/listing-auto-review.service';
import { LISTING_REVIEW_REASON } from './listing-review';
import { NotificationCategory } from '../notification/notification.types';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { stubPlatformSettings } from '../platform-settings/testing/stub-platform-settings';
import type { SettingValues } from '../platform-settings/settings.registry';

const mockUser: UserEntity & { items_count?: number } = {
  id: 'user-1',
  first_name: 'John',
  last_name: 'Doe',
  cloudinary_avatar_url: 'https://res.cloudinary.com/example/avatar.jpg',
  member_since: new Date('2024-01-01T00:00:00.000Z'),
  phone_number: '+233243225121',
  items_count: 3,
} as unknown as UserEntity & { items_count?: number };

const mockLocation = (lat: number, lng: number) =>
  ({ latitude: lat, longitude: lng }) as LocationEntity;

const mockItemEntity: ItemEntity = {
  id: 'item-1',
  user_id: 'user-1',
  title: 'Test Item',
  description: 'A test item',
  category_id: null,
  condition: ItemCondition.GOOD,
  status: ItemStatus.AVAILABLE,
  price: 0,
  is_free: true,
  quantity: 2,
  view_count: 0,
  location_id: 'loc-1',
  location: mockLocation(5.6037, -0.187), // Accra
  pickup_date: null,
  pickup_time: null,
  pickup_type: null,
  is_featured: false,
  featured_until: null,
  is_deleted: false,
  deleted_at: null,
  deleted_by: null,
  deletion_reason: null,
  created_at: new Date('2026-06-28T16:28:43.399Z'),
  updated_at: new Date('2026-06-28T16:28:43.399Z'),
  images: [],
  user: mockUser,
  category: null,
  deletedByUser: null,
} as unknown as ItemEntity;

const mockImage = (
  id: string,
  order: number,
  primary: boolean,
): ItemImageEntity =>
  ({
    id,
    item_id: 'item-1',
    cloudinary_public_id: `items/${id}`,
    cloudinary_url: `https://res.cloudinary.com/${id}.jpg`,
    cloudinary_secure_url: `https://res.cloudinary.com/${id}.jpg`,
    cloudinary_format: 'jpg',
    width: 100,
    height: 100,
    size_bytes: 1234,
    display_order: order,
    is_primary: primary,
    is_deleted: false,
    deleted_at: null,
    created_at: new Date('2026-06-28T16:28:43.399Z'),
  }) as ItemImageEntity;

const mockFile = (name: string): Express.Multer.File =>
  ({ originalname: name, buffer: Buffer.from('x') }) as Express.Multer.File;

// Serves findOne (getRawAndEntities), findAll (getManyAndCount) and the
// per-sharer count query, which reads its rows from the same raw list.
const buildQueryBuilder = (
  entities: ItemEntity[],
  raw: { item_user_id?: string; user_items_count?: string }[],
) => ({
  leftJoinAndSelect: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  addSelect: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  groupBy: jest.fn().mockReturnThis(),
  orderBy: jest.fn().mockReturnThis(),
  addOrderBy: jest.fn().mockReturnThis(),
  setParameters: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  take: jest.fn().mockReturnThis(),
  getRawAndEntities: jest.fn().mockResolvedValue({ entities, raw }),
  // Renders its WHERE so assertions can read the distance subqueries.
  subQuery: jest.fn(() => {
    let where = '';
    const sub = {
      select: () => sub,
      from: () => sub,
      where: (sql: string) => ((where = sql), sub),
      getQuery: () => `(SELECT l.id FROM locations l WHERE ${where})`,
    };
    return sub;
  }),
  getManyAndCount: jest.fn().mockResolvedValue([entities, entities.length]),
  getRawMany: jest.fn().mockResolvedValue(
    raw
      .filter((row) => row.item_user_id)
      .map((row) => ({
        user_id: row.item_user_id,
        count: row.user_items_count,
      })),
  ),
});

describe('ItemResponseDto.fromEntity', () => {
  it('maps user fields correctly', () => {
    const dto = ItemResponseDto.fromEntity(mockItemEntity);

    expect(dto.user).toBeDefined();
    expect(dto.user!.id).toBe('user-1');
    expect(dto.user!.name).toBe('John Doe');
    expect(dto.user!.profile_image).toBe(
      'https://res.cloudinary.com/example/avatar.jpg',
    );
    expect(dto.user!.joined_date).toEqual(new Date('2024-01-01T00:00:00.000Z'));
    expect(dto.user!.phone_number).toBe('+233243225121');
    expect(dto.user!.items_count).toBe(3);
  });

  it('returns empty name when first_name and last_name are absent', () => {
    const entity = {
      ...mockItemEntity,
      user: { ...mockUser, first_name: null, last_name: null },
    } as unknown as ItemEntity;
    const dto = ItemResponseDto.fromEntity(entity);
    expect(dto.user!.name).toBe('');
  });

  it('sets user to undefined when user relation is not loaded', () => {
    const entity = {
      ...mockItemEntity,
      user: undefined,
    } as unknown as ItemEntity;
    const dto = ItemResponseDto.fromEntity(entity);
    expect(dto.user).toBeUndefined();
  });

  it('returns quantity as a number', () => {
    const dto = ItemResponseDto.fromEntity(mockItemEntity);
    expect(typeof dto.quantity).toBe('number');
    expect(dto.quantity).toBe(2);
  });

  it('defaults items_count to 0 when not set on user', () => {
    const entity = {
      ...mockItemEntity,
      user: { ...mockUser, items_count: undefined },
    } as unknown as ItemEntity;
    const dto = ItemResponseDto.fromEntity(entity);
    expect(dto.user!.items_count).toBe(0);
  });
});

describe('CreateItemDto quantity parsing', () => {
  it('parses quantity from string "3" to number 3', async () => {
    const dto = plainToInstance(CreateItemDto, {
      title: 'Test',
      condition: ItemCondition.GOOD,
      quantity: '3',
    });
    const errors = await validate(dto);
    const quantityError = errors.find((e) => e.property === 'quantity');
    expect(quantityError).toBeUndefined();
    expect(dto.quantity).toBe(3);
  });

  it('rejects quantity below minimum of 1', async () => {
    const dto = plainToInstance(CreateItemDto, {
      title: 'Test',
      condition: ItemCondition.GOOD,
      quantity: '0',
    });
    const errors = await validate(dto);
    const quantityError = errors.find((e) => e.property === 'quantity');
    expect(quantityError).toBeDefined();
  });

  const quantityErrorFor = async (quantity: unknown) => {
    const dto = plainToInstance(CreateItemDto, {
      title: 'Test',
      condition: ItemCondition.GOOD,
      quantity,
    });
    const errors = await validate(dto);
    return {
      dto,
      error: errors.find((e) => e.property === 'quantity'),
    };
  };

  it.each([
    ['an empty string', ''],
    ['null', null],
  ])('treats %s as unset so the column default applies', async (_label, q) => {
    const { dto, error } = await quantityErrorFor(q);

    expect(error).toBeUndefined();
    expect(dto.quantity).toBeUndefined();
  });

  it('rejects a fractional quantity', async () => {
    const { error } = await quantityErrorFor('2.5');

    expect(error?.constraints).toHaveProperty('isInt');
  });

  it('rejects a quantity that is not a number at all', async () => {
    const { error } = await quantityErrorFor('abc');

    expect(error?.constraints).toHaveProperty('isInt');
  });
});

describe('ItemService', () => {
  let service: ItemService;
  let mockQueryBuilder: ReturnType<typeof buildQueryBuilder>;

  // What the pre-upload cap check counts through: the repository's own
  // manager, with no transaction and so no lock.
  const mockRepoManager = {
    count: jest.fn().mockResolvedValue(0),
    query: jest.fn().mockResolvedValue([]),
  };

  const mockItemRepo = {
    manager: mockRepoManager,
    createQueryBuilder: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    // No other item shares the location unless a test says so.
    exists: jest.fn().mockResolvedValue(false),
  };

  const mockImageRepo = {
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((data: Partial<ItemImageEntity>) => ({ ...data })),
    save: jest.fn((entity: unknown) => Promise.resolve(entity)),
  };

  const mockLocationRepo = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((data: Partial<LocationEntity>) => ({ ...data })),
    save: jest.fn((entity: Partial<LocationEntity>) =>
      Promise.resolve({ id: entity.id ?? 'new-loc', ...entity }),
    ),
  };

  const mockCloudinary = {
    uploadImage: jest.fn((file: Express.Multer.File) =>
      file.originalname.startsWith('fail')
        ? Promise.reject(new Error('Cloudinary is down'))
        : Promise.resolve({
            publicId: `public-${file.originalname}`,
            secureUrl: `https://res.cloudinary.com/${file.originalname}`,
            format: 'jpg',
            width: 100,
            height: 100,
            bytes: 1234,
          }),
    ),
    deleteImage: jest.fn().mockResolvedValue({ result: 'ok' }),
    deleteImagesQuietly: jest.fn().mockResolvedValue(undefined),
  };

  // Runs the work against the same mocked repositories, so tests see what the
  // transaction wrote.
  const mockCategoryRepo = { exists: jest.fn().mockResolvedValue(true) };

  // The transaction's manager. `count` answers the per-user listing caps and
  // `query` stands in for the advisory lock they take.
  const mockManager = {
    getRepository: (entity: unknown) =>
      entity === ItemEntity ? mockItemRepo : mockImageRepo,
    query: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  };

  const mockDataSource = {
    getRepository: jest.fn(() => mockCategoryRepo),
    transaction: jest.fn((work: (manager: unknown) => Promise<unknown>) =>
      work(mockManager),
    ),
  };

  const mockSearchService = { record: jest.fn().mockResolvedValue(undefined) };
  const mockNotifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const mockRealtime = { emitToUsers: jest.fn() };
  const mockStaffInbox = { toAllStaff: jest.fn().mockResolvedValue(undefined) };
  const mockAutoReview = { takeOver: jest.fn().mockResolvedValue(false) };

  const mockItemViewService = {
    recordUniqueView: jest
      .fn()
      .mockResolvedValue({ isNew: true, view: { id: 'view-1' } }),
  };

  /**
   * Builds the service against the mocked repositories. `settings` overrides
   * the shipped platform defaults, for the tests that exercise a limit staff
   * have changed.
   */
  const build = async (settings: Partial<SettingValues> = {}) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ItemService,
        {
          provide: PlatformSettingsService,
          useValue: stubPlatformSettings(settings),
        },
        { provide: getRepositoryToken(ItemEntity), useValue: mockItemRepo },
        {
          provide: getRepositoryToken(ItemImageEntity),
          useValue: mockImageRepo,
        },
        {
          provide: getRepositoryToken(SavedItemEntity),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: getRepositoryToken(LocationEntity),
          useValue: mockLocationRepo,
        },
        { provide: CloudinaryService, useValue: mockCloudinary },
        { provide: ItemViewService, useValue: mockItemViewService },
        { provide: DataSource, useValue: mockDataSource },
        { provide: SearchService, useValue: mockSearchService },
        { provide: NotificationService, useValue: mockNotifications },
        { provide: ChatRealtimeService, useValue: mockRealtime },
        { provide: StaffInboxService, useValue: mockStaffInbox },
        { provide: ListingAutoReviewService, useValue: mockAutoReview },
        {
          provide: LocationNamesService,
          useValue: { fill: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    service = module.get<ItemService>(ItemService);
  };

  beforeEach(() => build());

  afterEach(() => jest.clearAllMocks());

  describe('category_id', () => {
    it('refuses a category that does not exist or was deleted', async () => {
      mockCategoryRepo.exists.mockResolvedValueOnce(false);
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        category_id: '00000000-0000-4000-8000-000000000000',
      });

      await expect(service.create('user-1', createDto)).rejects.toThrow(
        'Category 00000000-0000-4000-8000-000000000000 not found',
      );
      expect(mockCategoryRepo.exists).toHaveBeenCalledWith({
        where: {
          id: '00000000-0000-4000-8000-000000000000',
          is_deleted: false,
        },
      });
    });
  });

  describe('is_free and price', () => {
    beforeEach(() => {
      mockItemRepo.create.mockImplementation((data: Partial<ItemEntity>) => ({
        ...data,
      }));
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve({ ...entity, id: entity.id ?? 'item-1' }),
      );
    });

    it('does not list an item posted with a price as free', async () => {
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        price: 50,
      });
      const result = await service.create('user-1', createDto);

      expect(result.data).toMatchObject({ is_free: false, price: 50 });
    });

    it('holds a new listing for review and tells staff', async () => {
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
      });
      await service.create('user-1', createDto);

      expect(mockItemRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          moderation_status: ModerationStatus.HIDDEN,
          moderation_reason: LISTING_REVIEW_REASON,
        }),
      );
      expect(mockStaffInbox.toAllStaff).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'listing_awaiting_review' }),
        'user-1',
      );
    });

    it('leaves telling staff to the AI review when it takes the listing', async () => {
      mockAutoReview.takeOver.mockResolvedValueOnce(true);
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
      });
      await service.create('user-1', createDto);

      expect(mockAutoReview.takeOver).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'item-1',
          moderation_status: ModerationStatus.HIDDEN,
        }),
      );
      expect(mockStaffInbox.toAllStaff).not.toHaveBeenCalled();
    });

    it('publishes a new listing at once when the review queue is off', async () => {
      await build({ 'listings.hold_new_for_review': false });
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
      });
      await service.create('user-1', createDto);

      expect(mockItemRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          moderation_status: ModerationStatus.VISIBLE,
          moderation_reason: null,
        }),
      );
      expect(mockStaffInbox.toAllStaff).not.toHaveBeenCalled();
    });

    it('keeps an item posted without a price free', async () => {
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
      });
      const result = await service.create('user-1', createDto);

      expect(result.data).toMatchObject({ is_free: true, price: 0 });
    });

    it('makes a free item not free when it is given a price', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      const updateDto = plainToInstance(UpdateItemDto, { price: 20 });

      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data).toMatchObject({ is_free: false, price: 20 });
    });
  });

  describe('featured_until', () => {
    const hour = 60 * 60 * 1000;

    it.each([
      ['no end date', null, true],
      ['an end date ahead', new Date(Date.now() + hour), true],
      ['an end date passed', new Date(Date.now() - hour), false],
    ])('reports a feature with %s as featured=%s', (_, until, expected) => {
      const dto = ItemResponseDto.fromEntity({
        ...mockItemEntity,
        is_featured: true,
        featured_until: until,
      } as ItemEntity);
      expect(dto.is_featured).toBe(expected);
    });

    it('filters featured items by the end date too', async () => {
      mockQueryBuilder = buildQueryBuilder([], []);
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      await service.findAll({ is_featured: true });

      const featuredFilter = (
        mockQueryBuilder.andWhere.mock.calls as [
          string,
          { featured_now?: unknown }?,
        ][]
      ).find(([sql]) => sql.includes('item.featured_until > :featured_now'));
      expect(featuredFilter?.[1]?.featured_now).toBeInstanceOf(Date);
    });

    it('refuses to feature an item until a past date', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      await expect(
        service.feature('item-1', new Date(Date.now() - hour)),
      ).rejects.toThrow('featured_until must be a future date');
    });
  });

  describe('findOne', () => {
    it('returns item with user object and items_count from subquery', async () => {
      mockQueryBuilder = buildQueryBuilder(
        [mockItemEntity],
        [{ user_items_count: '3' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      mockItemRepo.update.mockResolvedValue(undefined);

      const result = await service.findOne('item-1');

      expect(result.state).toBe(true);
      expect(result.data.user).toBeDefined();
      expect(result.data.user!.id).toBe('user-1');
      expect(result.data.user!.name).toBe('John Doe');
      expect(result.data.user!.items_count).toBe(3);
      expect(result.data.user!.phone_number).toBe('+233243225121');
    });

    it('throws NotFoundException when item does not exist', async () => {
      mockQueryBuilder = buildQueryBuilder([], []);
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      await expect(service.findOne('non-existent')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('records a deduplicated view for the requesting viewer', async () => {
      mockQueryBuilder = buildQueryBuilder(
        [mockItemEntity],
        [{ user_items_count: '1' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      await service.findOne('item-1', 'user-2', '10.0.0.1');

      expect(mockItemViewService.recordUniqueView).toHaveBeenCalledWith({
        itemId: 'item-1',
        viewerId: 'user-2',
        ipAddress: '10.0.0.1',
      });
      // view_count is owned by item_views aggregation, never blind-incremented
      expect(mockItemRepo.update).not.toHaveBeenCalled();
    });

    it('reflects the new view in the returned view_count on a first view', async () => {
      mockQueryBuilder = buildQueryBuilder(
        [{ ...mockItemEntity, view_count: 7 }],
        [{ user_items_count: '1' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      mockItemViewService.recordUniqueView.mockResolvedValueOnce({
        isNew: true,
        view: { id: 'view-1' },
      });

      const result = await service.findOne('item-1', 'user-2', '10.0.0.1');

      expect(result.data.view_count).toBe(8);
    });

    it('does not inflate view_count when the viewer has already viewed the item', async () => {
      mockQueryBuilder = buildQueryBuilder(
        [{ ...mockItemEntity, view_count: 7 }],
        [{ user_items_count: '1' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      mockItemViewService.recordUniqueView.mockResolvedValueOnce({
        isNew: false,
        view: { id: 'view-1' },
      });

      const result = await service.findOne('item-1', 'user-2', '10.0.0.1');

      expect(result.data.view_count).toBe(7);
      expect(mockItemRepo.update).not.toHaveBeenCalled();
    });
  });

  describe('pickup schedule', () => {
    const scheduledItem = () => ({
      ...mockItemEntity,
      pickup_type: PickupType.SPECIFIC_DATE,
      pickup_date: new Date('2026-07-01T00:00:00.000Z'),
      pickup_time: '14:30',
    });

    beforeEach(() => {
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([]);
    });

    it.each([
      ['anytime', PickupType.ANYTIME],
      ['contact_me', PickupType.CONTACT_ME],
    ])(
      'drops the old date and time when the type changes to %s',
      async (_label, pickupType) => {
        mockItemRepo.findOne.mockResolvedValue(scheduledItem());

        const updateDto = plainToInstance(UpdateItemDto, {
          pickup_type: pickupType,
        });
        const result = await service.update('user-1', 'item-1', updateDto);

        expect(result.data.pickup_type).toBe(pickupType);
        expect(result.data.pickup_date).toBeNull();
        expect(result.data.pickup_time).toBeNull();
      },
    );

    it('drops the old date and time when the type is cleared', async () => {
      mockItemRepo.findOne.mockResolvedValue(scheduledItem());

      const updateDto = plainToInstance(UpdateItemDto, { pickup_type: null });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.pickup_date).toBeNull();
      expect(result.data.pickup_time).toBeNull();
    });

    it('keeps the date when the type stays specific_date', async () => {
      mockItemRepo.findOne.mockResolvedValue(scheduledItem());

      const updateDto = plainToInstance(UpdateItemDto, {
        pickup_type: PickupType.SPECIFIC_DATE,
        title: 'New title',
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.pickup_date).toEqual(
        new Date('2026-07-01T00:00:00.000Z'),
      );
      expect(result.data.pickup_time).toBe('14:30');
    });

    it('leaves the schedule alone when the edit does not mention the type', async () => {
      mockItemRepo.findOne.mockResolvedValue(scheduledItem());

      const updateDto = plainToInstance(UpdateItemDto, { title: 'New title' });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.pickup_type).toBe(PickupType.SPECIFIC_DATE);
      expect(result.data.pickup_date).toEqual(
        new Date('2026-07-01T00:00:00.000Z'),
      );
      expect(result.data.pickup_time).toBe('14:30');
    });

    it('does not store a date posted alongside a non-scheduled type', async () => {
      mockItemRepo.create.mockImplementation((data: Partial<ItemEntity>) => ({
        ...data,
      }));

      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        pickup_type: PickupType.ANYTIME,
        pickup_date: '2026-07-01',
        pickup_time: '14:30',
      });
      const result = await service.create('user-1', createDto);

      expect(result.data.pickup_date).toBeNull();
      expect(result.data.pickup_time).toBeNull();
    });
  });

  describe('coordinates', () => {
    beforeEach(() => {
      mockItemRepo.create.mockImplementation((data: Partial<ItemEntity>) => ({
        ...data,
      }));
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve({ ...entity, id: entity.id ?? 'item-1' }),
      );
      mockImageRepo.find.mockResolvedValue([]);
    });

    it("refuses another user's saved location", async () => {
      mockLocationRepo.findOne.mockResolvedValueOnce({
        id: 'loc-theirs',
        user_id: 'user-2',
      });
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        location_id: '11111111-1111-4111-8111-111111111111',
      });

      await expect(service.create('user-1', createDto)).rejects.toThrow(
        'You can only use your own locations',
      );
    });

    it('refuses a temporary location already used by another item', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockLocationRepo.findOne.mockResolvedValueOnce({
        id: 'loc-victim',
        user_id: null,
      });
      mockItemRepo.exists.mockResolvedValueOnce(true);
      const updateDto = plainToInstance(UpdateItemDto, {
        location_id: '22222222-2222-4222-8222-222222222222',
      });

      await expect(
        service.update('user-1', 'item-1', updateDto),
      ).rejects.toThrow('You can only use your own locations');
      expect(mockItemRepo.save).not.toHaveBeenCalled();
    });

    it('does not edit a location row another item also points at', async () => {
      mockItemRepo.findOne.mockResolvedValue({
        ...mockItemEntity,
        location_id: 'loc-shared',
      });
      mockLocationRepo.findOne.mockResolvedValueOnce({
        id: 'loc-shared',
        user_id: null,
        latitude: 5.6,
        longitude: -0.18,
      });
      mockItemRepo.exists.mockResolvedValueOnce(true);
      mockLocationRepo.save.mockClear();
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );

      const updateDto = plainToInstance(UpdateItemDto, {
        latitude: 0,
        longitude: 0,
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      const written = mockLocationRepo.save.mock.calls[0][0] as {
        id?: string;
      };
      expect(written.id).toBeUndefined();
      expect(result.data.location_id).not.toBe('loc-shared');
    });

    it('creates an unattached location from coordinates on create', async () => {
      mockLocationRepo.save.mockResolvedValue({ id: 'loc-new' });

      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        latitude: '5.6037',
        longitude: '-0.187',
      });
      const result = await service.create('user-1', createDto);

      // Not tied to the poster, so it never shows up in their saved locations.
      expect(mockLocationRepo.create).toHaveBeenCalledWith({
        user_id: null,
        latitude: 5.6037,
        longitude: -0.187,
      });
      expect(result.data.location_id).toBe('loc-new');
    });

    it('does not write latitude or longitude onto the item row', async () => {
      mockLocationRepo.save.mockResolvedValue({ id: 'loc-new' });

      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        latitude: 5.6037,
        longitude: -0.187,
      });
      await service.create('user-1', createDto);

      const [created] = mockItemRepo.create.mock.calls[0] as [
        Record<string, unknown>,
      ];
      expect(created).not.toHaveProperty('latitude');
      expect(created).not.toHaveProperty('longitude');
    });

    it('rejects a latitude sent without a longitude', async () => {
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        latitude: 5.6037,
      });

      await expect(service.create('user-1', createDto)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockLocationRepo.save).not.toHaveBeenCalled();
    });

    it('rejects coordinates sent alongside a location_id', async () => {
      const createDto = plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
        location_id: '123e4567-e89b-12d3-a456-426614174000',
        latitude: 5.6037,
        longitude: -0.187,
      });

      await expect(service.create('user-1', createDto)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockLocationRepo.save).not.toHaveBeenCalled();
    });

    it('updates the throwaway location in place on a later edit', async () => {
      mockItemRepo.findOne.mockResolvedValue({
        ...mockItemEntity,
        location_id: 'loc-temp',
      });
      mockLocationRepo.findOne.mockResolvedValue({
        id: 'loc-temp',
        user_id: null,
        latitude: 5.6037,
        longitude: -0.187,
      });
      mockLocationRepo.save.mockImplementation((entity: LocationEntity) =>
        Promise.resolve(entity),
      );

      const updateDto = plainToInstance(UpdateItemDto, {
        latitude: 6.2,
        longitude: -1.1,
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(mockLocationRepo.create).not.toHaveBeenCalled();
      expect(mockLocationRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'loc-temp',
          latitude: 6.2,
          longitude: -1.1,
        }),
      );
      expect(result.data.location_id).toBe('loc-temp');
    });

    it('never mutates a saved location, pointing at a new one instead', async () => {
      mockItemRepo.findOne.mockResolvedValue({
        ...mockItemEntity,
        location_id: 'loc-saved',
      });
      mockLocationRepo.findOne.mockResolvedValue({
        id: 'loc-saved',
        user_id: 'user-1',
        latitude: 5.6037,
        longitude: -0.187,
      });
      mockLocationRepo.save.mockResolvedValue({ id: 'loc-new' });

      const updateDto = plainToInstance(UpdateItemDto, {
        latitude: 6.2,
        longitude: -1.1,
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(mockLocationRepo.create).toHaveBeenCalledWith({
        user_id: null,
        latitude: 6.2,
        longitude: -1.1,
      });
      expect(result.data.location_id).toBe('loc-new');
    });
  });

  describe('update', () => {
    it('keeps fields the client did not send, including status', async () => {
      const stored = { ...mockItemEntity };
      mockItemRepo.findOne.mockResolvedValue(stored);
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );

      // Built the same way the global ValidationPipe builds it: declared but
      // unsent fields are present on the instance with value `undefined`.
      const updateDto = plainToInstance(UpdateItemDto, { title: 'New title' });
      expect('status' in updateDto).toBe(true);

      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.title).toBe('New title');
      expect(result.data.status).toBe(ItemStatus.AVAILABLE);
      expect(result.data.condition).toBe(ItemCondition.GOOD);
      expect(result.data.quantity).toBe(2);
    });

    it('applies status when the client does send it', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );

      const updateDto = plainToInstance(UpdateItemDto, {
        status: ItemStatus.UNAVAILABLE,
      });

      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.status).toBe(ItemStatus.UNAVAILABLE);
      expect(result.data.title).toBe('Test Item');
    });

    it.each([
      [ItemStatus.RESERVED, ItemStatus.AVAILABLE],
      [ItemStatus.PICKED_UP, ItemStatus.AVAILABLE],
      [ItemStatus.AVAILABLE, ItemStatus.RESERVED],
      [ItemStatus.AVAILABLE, ItemStatus.PICKED_UP],
    ])(
      'refuses to move a %s item to %s outside the request flow',
      async (current, requested) => {
        mockItemRepo.findOne.mockResolvedValue({
          ...mockItemEntity,
          status: current,
        });
        mockItemRepo.save.mockClear();

        const updateDto = plainToInstance(UpdateItemDto, { status: requested });

        await expect(
          service.update('user-1', 'item-1', updateDto),
        ).rejects.toThrow('change through their requests');
        expect(mockItemRepo.save).not.toHaveBeenCalled();
      },
    );

    it('accepts a reserved item echoing its own status back', async () => {
      mockItemRepo.findOne.mockResolvedValue({
        ...mockItemEntity,
        status: ItemStatus.RESERVED,
      });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );

      const updateDto = plainToInstance(UpdateItemDto, {
        title: 'New title',
        status: ItemStatus.RESERVED,
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.status).toBe(ItemStatus.RESERVED);
    });

    it('returns the existing images when the edit does not touch them', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, { title: 'New title' });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.images).toHaveLength(1);
      expect(result.data.images![0].id).toBe('img-1');
    });

    it('appends uploaded images after the existing ones', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([
        mockImage('img-1', 0, true),
        mockImage('img-2', 1, false),
      ]);

      const updateDto = plainToInstance(UpdateItemDto, {});
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('new.jpg'),
      ]);

      expect(mockCloudinary.uploadImage).toHaveBeenCalledTimes(1);
      expect(result.data.images).toHaveLength(3);
      // Continues the existing display order, and does not steal primary.
      expect(result.data.images![2].display_order).toBe(2);
      expect(result.data.images![2].is_primary).toBe(false);
      expect(result.data.images![0].is_primary).toBe(true);
    });

    it('removes the images listed in remove_image_ids', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      const keep = mockImage('img-1', 0, true);
      const drop = mockImage('img-2', 1, false);
      mockImageRepo.find.mockResolvedValue([keep, drop]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: 'img-2',
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(drop.is_deleted).toBe(true);
      expect(drop.deleted_at).toBeInstanceOf(Date);
      expect(result.data.images).toHaveLength(1);
      expect(result.data.images![0].id).toBe('img-1');
      expect(mockCloudinary.deleteImagesQuietly).toHaveBeenCalledWith([
        'items/img-2',
      ]);
    });

    it('promotes a remaining image to primary when the primary is removed', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([
        mockImage('img-1', 0, true),
        mockImage('img-2', 1, false),
      ]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-1'],
      });
      const result = await service.update('user-1', 'item-1', updateDto);

      expect(result.data.images).toHaveLength(1);
      expect(result.data.images![0].id).toBe('img-2');
      expect(result.data.images![0].is_primary).toBe(true);
    });

    it('rejects removing an image that belongs to another item', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-99'],
      });

      await expect(
        service.update('user-1', 'item-1', updateDto),
      ).rejects.toThrow(NotFoundException);
      // The rest of the edit must not have been persisted.
      expect(mockItemRepo.save).not.toHaveBeenCalled();
    });

    it('rejects removing every image when nothing replaces them', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-1'],
      });

      await expect(
        service.update('user-1', 'item-1', updateDto),
      ).rejects.toThrow(BadRequestException);
      expect(mockItemRepo.save).not.toHaveBeenCalled();
    });

    it('allows removing every image when the request uploads replacements', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-1'],
      });
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('replacement.jpg'),
      ]);

      expect(result.data.images).toHaveLength(1);
      expect(result.data.images![0].display_order).toBe(0);
      // The replacement becomes primary, since the old primary is gone.
      expect(result.data.images![0].is_primary).toBe(true);
    });

    it('reports uploads that failed instead of silently dropping them', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([]);

      const updateDto = plainToInstance(UpdateItemDto, {});
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('good.jpg'),
        mockFile('fail-1.jpg'),
        mockFile('fail-2.jpg'),
      ]);

      expect(result.state).toBe(true);
      expect(result.data.images).toHaveLength(1);
      expect(result.message).toBe(
        'Item updated successfully, but 2 of 3 images failed to upload',
      );
      expect(result.warnings).toEqual([
        'Image "fail-1.jpg" could not be uploaded and was not saved.',
        'Image "fail-2.jpg" could not be uploaded and was not saved.',
      ]);
    });

    it('omits warnings when every upload succeeds', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([]);

      const updateDto = plainToInstance(UpdateItemDto, {});
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('good.jpg'),
      ]);

      expect(result.message).toBe('Item updated successfully');
      expect(result.warnings).toBeUndefined();
    });

    it('leaves no gap in display order when an upload in the middle fails', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, {});
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('first.jpg'),
        mockFile('fail.jpg'),
        mockFile('third.jpg'),
      ]);

      expect(result.data.images!.map((image) => image.display_order)).toEqual([
        0, 1, 2,
      ]);
    });

    it('keeps the existing images when every replacement upload fails', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      const original = mockImage('img-1', 0, true);
      mockImageRepo.find.mockResolvedValue([original]);

      const updateDto = plainToInstance(UpdateItemDto, {
        title: 'New title',
        remove_image_ids: ['img-1'],
      });

      await expect(
        service.update('user-1', 'item-1', updateDto, [
          mockFile('fail-1.jpg'),
          mockFile('fail-2.jpg'),
        ]),
      ).rejects.toThrow(BadRequestException);
      expect(original.is_deleted).toBe(false);
      expect(original.is_primary).toBe(true);
      expect(mockImageRepo.save).not.toHaveBeenCalled();
      expect(mockItemRepo.save).not.toHaveBeenCalled();
    });

    it('replaces every image when only some replacements upload', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      const oldA = mockImage('img-1', 0, true);
      const oldB = mockImage('img-2', 1, false);
      mockImageRepo.find.mockResolvedValue([oldA, oldB]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-1', 'img-2'],
      });
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('fail.jpg'),
        mockFile('new-a.jpg'),
        mockFile('new-b.jpg'),
      ]);

      expect(oldA.is_deleted).toBe(true);
      expect(oldB.is_deleted).toBe(true);
      expect(result.warnings).toHaveLength(1);
      const images = result.data.images!;
      expect(images.map((image) => image.display_order)).toEqual([0, 1]);
      expect(images.filter((image) => image.is_primary)).toHaveLength(1);
      expect(images[0].is_primary).toBe(true);
    });

    it('rolls back and deletes the new uploads when saving fails', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);
      mockImageRepo.save.mockRejectedValueOnce(new Error('db down'));

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-1'],
      });

      await expect(
        service.update('user-1', 'item-1', updateDto, [
          mockFile('new-a.jpg'),
          mockFile('new-b.jpg'),
        ]),
      ).rejects.toThrow('db down');
      expect(mockCloudinary.deleteImage).toHaveBeenCalledTimes(2);
      expect(mockCloudinary.deleteImage).toHaveBeenCalledWith(
        'public-new-a.jpg',
      );
      expect(mockCloudinary.deleteImage).toHaveBeenCalledWith(
        'public-new-b.jpg',
      );
    });

    it('does not upload anything when an image ID is invalid', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([mockImage('img-1', 0, true)]);

      const updateDto = plainToInstance(UpdateItemDto, {
        remove_image_ids: ['img-99'],
      });

      await expect(
        service.update('user-1', 'item-1', updateDto, [mockFile('new.jpg')]),
      ).rejects.toThrow(NotFoundException);
      expect(mockCloudinary.uploadImage).not.toHaveBeenCalled();
    });

    it('leaves exactly one primary when stored data has several', async () => {
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve(entity),
      );
      mockImageRepo.find.mockResolvedValue([
        mockImage('img-1', 0, true),
        mockImage('img-2', 3, true),
      ]);

      const updateDto = plainToInstance(UpdateItemDto, {});
      const result = await service.update('user-1', 'item-1', updateDto, [
        mockFile('new.jpg'),
      ]);

      const images = result.data.images!;
      expect(images.map((image) => image.is_primary)).toEqual([
        true,
        false,
        false,
      ]);
      expect(images.map((image) => image.display_order)).toEqual([0, 1, 2]);
    });
  });

  describe('hidden listings', () => {
    const hidden = {
      ...mockItemEntity,
      moderation_status: ModerationStatus.HIDDEN,
      moderation_reason: 'Counterfeit goods',
    } as ItemEntity;

    const useItems = (entities: ItemEntity[]) => {
      mockQueryBuilder = buildQueryBuilder(
        entities,
        entities.map(() => ({ user_items_count: '1' })),
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
    };

    const hiddenFilter = () =>
      mockQueryBuilder.andWhere.mock.calls.some(
        ([sql]) => sql === 'item.moderation_status != :hidden',
      );

    it('leaves hidden listings out of the public list', async () => {
      useItems([]);
      await service.findAll({ viewer_id: 'someone' });
      expect(hiddenFilter()).toBe(true);
    });

    it("leaves them out of another user's list", async () => {
      useItems([]);
      await service.findAll({ user_id: 'user-1', viewer_id: 'someone' });
      expect(hiddenFilter()).toBe(true);
    });

    it("keeps them in the owner's own list, marked hidden with the reason", async () => {
      useItems([hidden]);
      const result = await service.findAll({
        user_id: 'user-1',
        viewer_id: 'user-1',
      });
      expect(hiddenFilter()).toBe(false);
      expect(result.data[0]).toMatchObject({
        is_hidden: true,
        hidden_reason: 'Counterfeit goods',
      });
    });

    it('answers 404 to anyone but the owner, without counting a view', async () => {
      useItems([hidden]);
      await expect(service.findOne('item-1', 'someone')).rejects.toThrow(
        NotFoundException,
      );
      expect(mockItemViewService.recordUniqueView).not.toHaveBeenCalled();
    });

    it('shows the owner their hidden listing', async () => {
      useItems([hidden]);
      const result = await service.findOne('item-1', 'user-1');
      expect(result.data.is_hidden).toBe(true);
    });

    it('does not expose the reason on a visible listing', async () => {
      useItems([{ ...hidden, moderation_status: ModerationStatus.FLAGGED }]);
      const result = await service.findOne('item-1', 'someone');
      expect(result.data).toMatchObject({
        is_hidden: false,
        hidden_reason: null,
      });
    });
  });

  describe('remove with a pickup waiting', () => {
    it('closes the confirm sheet on both phones once the delete commits', async () => {
      mockItemRepo.findOne.mockResolvedValueOnce({
        id: 'item-1',
        user_id: 'owner',
        is_deleted: false,
      });
      const marked = {
        id: 'req-1',
        item_id: 'item-1',
        owner_id: 'owner',
        requester_id: 'finder',
        status: RequestStatus.CONFIRMED,
        pickup_marked_by: 'finder',
      };
      const manager = {
        getRepository: (entity: unknown) =>
          entity === ItemEntity
            ? { save: jest.fn((row: unknown) => Promise.resolve(row)) }
            : { find: jest.fn().mockResolvedValue([]), update: jest.fn() },
        find: jest.fn().mockResolvedValue([marked]),
        update: jest.fn(),
        query: jest.fn(),
      };
      mockDataSource.transaction.mockImplementationOnce(
        (work: (m: unknown) => Promise<unknown>) => work(manager),
      );

      await service.remove('owner', 'item-1');

      expect(manager.update).toHaveBeenCalledWith(
        ItemRequestEntity,
        expect.anything(),
        expect.objectContaining({ pickup_marked_by: null }),
      );
      expect(mockRealtime.emitToUsers).toHaveBeenCalledWith(
        ['owner', 'finder'],
        ChatEvents.PICKUP_CONFIRMATION_RESOLVED,
        { request_id: 'req-1', outcome: 'cancelled' },
      );
    });
  });

  describe('adminRemove', () => {
    it('tells the owner their listing was removed, and why', async () => {
      mockItemRepo.findOne.mockResolvedValueOnce({ ...mockItemEntity });
      jest
        .spyOn(
          service as unknown as { softDeleteWithImages: () => unknown },
          'softDeleteWithImages',
        )
        .mockResolvedValueOnce({
          ...mockItemEntity,
          is_deleted: true,
        } as never);

      await service.adminRemove('admin-1', 'item-1', 'Prohibited item');

      expect(mockNotifications.notify).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          category: NotificationCategory.LISTINGS,
          title: 'Your listing was removed',
          body: '"Test Item" was removed by a moderator: Prohibited item',
          data: {
            type: 'listing_moderation',
            status: 'removed',
            item_id: 'item-1',
          },
        }),
      );
    });
  });

  describe('findAll', () => {
    describe('text search and pagination', () => {
      const items = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
          ...mockItemEntity,
          id: `item-${i + 1}`,
        })) as ItemEntity[];

      const useItems = (entities: ItemEntity[]) => {
        mockQueryBuilder = buildQueryBuilder(
          entities,
          entities.map(() => ({ user_items_count: '1' })),
        );
        mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      };

      it('matches title and description ignoring case and accents', async () => {
        useItems([]);

        await service.findAll({ query: '  Chaisé ', searcher_key: 'user-9' });

        const call = (mockQueryBuilder.andWhere.mock.calls as unknown[][]).find(
          ([sql]) => typeof sql === 'string' && sql.includes(':search'),
        );
        expect(call).toBeDefined();
        const [sql, params] = call as [string, { search: string }];
        expect(sql).toContain('item.title');
        expect(sql).toContain('item.description');
        expect(sql).toContain('translate(lower(');
        expect(params.search).toBe('%chaise%');
      });

      it('treats LIKE wildcards in the query literally', async () => {
        useItems([]);

        await service.findAll({ query: '50%_off' });

        const [, params] = mockQueryBuilder.andWhere.mock.calls.find(
          ([sql]: [string]) => sql.includes(':search'),
        ) as [string, { search: string }];
        expect(params.search).toBe('%50\\%\\_off%');
      });

      it('records the first page of a search for popular terms', async () => {
        useItems([]);

        await service.findAll({ query: 'chair', searcher_key: 'user-9' });
        await service.findAll({
          query: 'chair',
          page: 2,
          searcher_key: 'user-9',
        });

        expect(mockSearchService.record).toHaveBeenCalledTimes(1);
        expect(mockSearchService.record).toHaveBeenCalledWith(
          'chair',
          'user-9',
        );
      });

      it('does not record or filter by text without a query', async () => {
        useItems([]);

        await service.findAll({ query: '   ' });

        expect(mockSearchService.record).not.toHaveBeenCalled();
        expect(
          mockQueryBuilder.andWhere.mock.calls.some(([sql]: [string]) =>
            sql.includes(':search'),
          ),
        ).toBe(false);
      });

      it('pages in SQL and returns the total count, page and limit', async () => {
        useItems(items(2));
        mockQueryBuilder.getManyAndCount.mockResolvedValue([items(2), 5]);

        const result = await service.findAll({ page: 2, limit: 2 });

        expect(mockQueryBuilder.skip).toHaveBeenCalledWith(2);
        expect(mockQueryBuilder.take).toHaveBeenCalledWith(2);
        expect(result.data).toHaveLength(2);
        expect(result).toMatchObject({ total: 5, page: 2, limit: 2 });
      });

      it('breaks created_at ties by id so pages stay stable', async () => {
        useItems([]);

        await service.findAll({ page: 1 });

        expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
          'item.created_at',
          'DESC',
        );
        expect(mockQueryBuilder.addOrderBy).toHaveBeenLastCalledWith(
          'item.id',
          'DESC',
        );
      });

      it('returns every item when no page or limit is sent', async () => {
        useItems(items(3));

        const result = await service.findAll();

        expect(mockQueryBuilder.skip).not.toHaveBeenCalled();
        expect(mockQueryBuilder.take).not.toHaveBeenCalled();
        expect(result.data).toHaveLength(3);
        expect(result.total).toBe(3);
        expect(result.page).toBeUndefined();
      });
    });

    it("returns items with user object and their sharer's items_count", async () => {
      mockQueryBuilder = buildQueryBuilder(
        [mockItemEntity],
        [{ item_user_id: 'user-1', user_items_count: '5' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      const result = await service.findAll();

      expect(result.state).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data[0].user).toBeDefined();
      expect(result.data[0].user!.items_count).toBe(5);
    });

    it("gives each item its own sharer's items_count, counting each sharer once", async () => {
      const byA = {
        ...mockItemEntity,
        id: 'item-a',
        user_id: 'user-a',
        user: { ...mockItemEntity.user, id: 'user-a' },
      } as ItemEntity;
      const alsoByA = { ...byA, id: 'item-a2' } as ItemEntity;
      const byB = {
        ...mockItemEntity,
        id: 'item-b',
        user_id: 'user-b',
        user: { ...mockItemEntity.user, id: 'user-b' },
      } as ItemEntity;
      mockQueryBuilder = buildQueryBuilder(
        [byA, alsoByA, byB],
        [
          { item_user_id: 'user-a', user_items_count: '30' },
          { item_user_id: 'user-b', user_items_count: '1' },
        ],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      const result = await service.findAll();

      expect(result.data.map((item) => item.user!.items_count)).toEqual([
        30, 30, 1,
      ]);
      expect(mockQueryBuilder.where).toHaveBeenCalledWith(
        'item.user_id IN (:...userIds)',
        { userIds: ['user-a', 'user-b'] },
      );
    });

    it('matches a top-level category and its subcategories', async () => {
      mockQueryBuilder = buildQueryBuilder([], []);
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      await service.findAll({ category_id: 'cat-1' });

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        '(item.category_id = :category_id OR category.parent_category_id = :category_id)',
        { category_id: 'cat-1' },
      );
    });

    it("returns each item's images in display order", async () => {
      mockQueryBuilder = buildQueryBuilder(
        [
          {
            ...mockItemEntity,
            images: [
              mockImage('img-3', 2, false),
              mockImage('img-1', 0, true),
              mockImage('img-2', 1, false),
            ],
          } as ItemEntity,
        ],
        [{ item_user_id: 'user-1', user_items_count: '1' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      const result = await service.findAll();

      expect(result.data[0].images!.map((image) => image.id)).toEqual([
        'img-1',
        'img-2',
        'img-3',
      ]);
    });

    it('returns empty array when no items exist', async () => {
      mockQueryBuilder = buildQueryBuilder([], []);
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      const result = await service.findAll();

      expect(result.data).toHaveLength(0);
    });

    it('does not set user when user relation is not loaded', async () => {
      const entityWithoutUser = {
        ...mockItemEntity,
        user: undefined,
      } as unknown as ItemEntity;
      mockQueryBuilder = buildQueryBuilder(
        [entityWithoutUser],
        [{ user_items_count: '0' }],
      );
      mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);

      const result = await service.findAll();

      expect(result.data[0].user).toBeUndefined();
    });

    describe('proximity filtering', () => {
      const radiusFilter = () =>
        (
          mockQueryBuilder.andWhere.mock.calls as [
            string,
            Record<string, unknown>?,
          ][]
        ).find(([sql]) => sql.includes(':radius'));

      beforeEach(() => {
        mockQueryBuilder = buildQueryBuilder([], []);
        mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      });

      it('does not filter by distance when no lat/lng provided', async () => {
        await service.findAll();
        expect(radiusFilter()).toBeUndefined();
      });

      it('does not filter by distance when no radius is sent', async () => {
        await service.findAll({ lat: 5.6037, lng: -0.187 });
        expect(radiusFilter()).toBeUndefined();
      });

      it('filters in SQL within the requested radius', async () => {
        await service.findAll({ lat: 5.6037, lng: -0.187, radius: 10 });
        const [sql, params] = radiusFilter()!;
        expect(sql).toContain('asin(');
        expect(params).toMatchObject({ lat: 5.6037, lng: -0.187, radius: 10 });
        // 10 km is 0.0899° of latitude; at 5.6°N that is 0.0903° of longitude.
        const box = params as Record<string, number>;
        expect(box.min_lat).toBeCloseTo(5.6037 - 0.08993, 4);
        expect(box.max_lat).toBeCloseTo(5.6037 + 0.08993, 4);
        expect(box.min_lng).toBeCloseTo(-0.187 - 0.09037, 4);
        expect(box.max_lng).toBeCloseTo(-0.187 + 0.09037, 4);
      });

      it('uses the requested radius', async () => {
        await service.findAll({ lat: 5.6037, lng: -0.187, radius: 300 });
        expect(radiusFilter()![1]).toMatchObject({ radius: 300 });
      });

      it('searches from 0,0 rather than ignoring it', async () => {
        await service.findAll({ lat: 0, lng: 0, radius: 10 });
        expect(radiusFilter()![1]).toMatchObject({ lat: 0, lng: 0 });
      });

      it('boxes only latitude where the longitude range would wrap', async () => {
        await service.findAll({ lat: -17.75, lng: 179.99, radius: 50 });
        const box = radiusFilter()![1] as Record<string, number>;
        expect(box.min_lat).toBeDefined();
        expect(box.min_lng).toBeUndefined();
        expect(radiusFilter()![0]).not.toContain('l.longitude BETWEEN');
      });

      it('keeps items without coordinates', async () => {
        await service.findAll({ lat: 5.6037, lng: -0.187, radius: 10 });
        const [sql] = radiusFilter()!;
        expect(sql).toContain('item.location_id IS NULL');
        expect(sql).toContain('l.latitude IS NULL OR l.longitude IS NULL');
      });
    });

    describe('ranking', () => {
      const orderKeys = () =>
        (
          mockQueryBuilder.addOrderBy.mock.calls as [string, string, string?][]
        ).map(([key, order, nulls]) =>
          [key, order, nulls].filter(Boolean).join(' '),
        );

      beforeEach(() => {
        mockQueryBuilder = buildQueryBuilder([], []);
        mockItemRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
      });

      it('ranks nearest first, then featured, then newest', async () => {
        await service.findAll({ lat: 5.6037, lng: -0.187 });
        expect(orderKeys()).toEqual([
          'rank_distance_km ASC NULLS LAST',
          'rank_featured DESC',
          'item.created_at DESC',
          'item.id DESC',
        ]);
        expect(mockQueryBuilder.setParameters).toHaveBeenCalledWith({
          lat: 5.6037,
          lng: -0.187,
        });
      });

      it('ranks featured, then newest, without a location', async () => {
        await service.findAll();
        expect(orderKeys()).toEqual([
          'rank_featured DESC',
          'item.created_at DESC',
          'item.id DESC',
        ]);
      });

      it('counts a feature only until it ends', async () => {
        await service.findAll();
        const featured = (
          mockQueryBuilder.addSelect.mock.calls as [string, string][]
        ).find(([, alias]) => alias === 'rank_featured');
        expect(featured?.[0]).toContain('item.featured_until > :featured_now');
        const params = (
          mockQueryBuilder.setParameters.mock.calls as [
            Record<string, unknown>,
          ][]
        ).find(([p]) => 'featured_now' in p);
        expect(params?.[0].featured_now).toBeInstanceOf(Date);
      });
    });
  });

  describe('platform limits', () => {
    const anItem = () =>
      plainToInstance(CreateItemDto, {
        title: 'Bicycle',
        condition: ItemCondition.GOOD,
      });

    const photos = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        originalname: `photo-${i}.jpg`,
        size: 1024,
        buffer: Buffer.from(''),
      })) as Express.Multer.File[];

    beforeEach(() => {
      mockItemRepo.create.mockImplementation((data: Partial<ItemEntity>) => ({
        ...data,
      }));
      mockItemRepo.save.mockImplementation((entity: ItemEntity) =>
        Promise.resolve({ ...entity, id: entity.id ?? 'item-1' }),
      );
    });

    it('refuses more photos than staff allow, before uploading any', async () => {
      await build({ 'listings.max_images': 3 });

      await expect(
        service.create('user-1', anItem(), photos(4)),
      ).rejects.toThrow('A listing can have up to 3 photos');
      expect(mockCloudinary.uploadImage).not.toHaveBeenCalled();
    });

    it('counts the photos a listing already has towards the limit', async () => {
      await build({ 'listings.max_images': 3 });
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([
        { id: 'img-1', item_id: 'item-1', is_deleted: false },
        { id: 'img-2', item_id: 'item-1', is_deleted: false },
      ]);

      // Two already up, two more asked for: one over.
      await expect(
        service.update('user-1', 'item-1', {}, photos(2)),
      ).rejects.toThrow('This would leave it with 4; remove 1 photo first.');
      expect(mockCloudinary.uploadImage).not.toHaveBeenCalled();
    });

    it('accepts exactly as many photos as staff allow', async () => {
      await build({ 'listings.max_images': 3 });

      await expect(
        service.create('user-1', anItem(), photos(3)),
      ).resolves.toMatchObject({ state: true });
    });

    it('refuses a photo over the size staff allow', async () => {
      await build({ 'listings.max_image_mb': 2 });
      const tooBig = [
        {
          originalname: 'huge.jpg',
          size: 3 * 1024 * 1024,
          buffer: Buffer.from(''),
        },
      ] as Express.Multer.File[];

      await expect(service.create('user-1', anItem(), tooBig)).rejects.toThrow(
        '"huge.jpg" is larger than the 2 MB limit',
      );
      expect(mockCloudinary.uploadImage).not.toHaveBeenCalled();
    });

    it('refuses a listing once the owner is at the cap', async () => {
      await build({ 'listings.max_active_per_user': 2 });
      mockRepoManager.count.mockResolvedValue(2);

      await expect(service.create('user-1', anItem())).rejects.toThrow(
        'You can have 2 listings up at a time, including any waiting for review',
      );
      expect(mockItemRepo.save).not.toHaveBeenCalled();
    });

    it('counts the listings waiting for review as well as the live ones', async () => {
      await build({ 'listings.max_active_per_user': 2 });
      mockRepoManager.count.mockResolvedValue(0);

      await service.create('user-1', anItem());

      // New listings start hidden while the review queue is on, so a cap that
      // only counted visible ones would never count anything at the moment it
      // is checked, and the user could post without limit.
      const [entity, options] = mockRepoManager.count.mock.calls[0] as [
        unknown,
        { where: Record<string, unknown>[] },
      ];
      expect(entity).toBe(ItemEntity);
      expect(options.where).toHaveLength(2);
      expect(options.where[0]).toMatchObject({
        user_id: 'user-1',
        is_deleted: false,
        moderation_status: ModerationStatus.VISIBLE,
      });
      expect(options.where[1]).toMatchObject({
        user_id: 'user-1',
        is_deleted: false,
        moderation_status: ModerationStatus.HIDDEN,
      });
      // Hidden only for a review reason: a moderator's takedown is not
      // something the owner can withdraw, so it must not count.
      expect(options.where[1].moderation_reason).toBeDefined();
    });

    it('lets an edit through that leaves an over-limit listing no bigger', async () => {
      // The cap was lowered under a listing that already had more. Refusing
      // its title edit would strand it, so only growth is refused.
      await build({ 'listings.max_images': 2 });
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([
        { id: 'img-1', item_id: 'item-1', is_deleted: false },
        { id: 'img-2', item_id: 'item-1', is_deleted: false },
        { id: 'img-3', item_id: 'item-1', is_deleted: false },
      ]);

      await expect(
        service.update('user-1', 'item-1', { title: 'Nicer chair' }),
      ).resolves.toMatchObject({ state: true });
    });

    it('still refuses an edit that would grow an over-limit listing', async () => {
      await build({ 'listings.max_images': 2 });
      mockItemRepo.findOne.mockResolvedValue({ ...mockItemEntity });
      mockImageRepo.find.mockResolvedValue([
        { id: 'img-1', item_id: 'item-1', is_deleted: false },
        { id: 'img-2', item_id: 'item-1', is_deleted: false },
        { id: 'img-3', item_id: 'item-1', is_deleted: false },
      ]);

      await expect(
        service.update('user-1', 'item-1', {}, photos(1)),
      ).rejects.toThrow('This would leave it with 4');
    });

    it('locks the owner before counting, so two posts cannot race', async () => {
      await build({ 'listings.max_active_per_user': 2 });
      mockManager.count.mockResolvedValue(1);
      mockRepoManager.count.mockResolvedValue(1);

      await service.create('user-1', anItem());

      // Inside the save transaction, where the lock can be scoped to it.
      expect(mockManager.query).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock'),
        [LockNamespace.LISTING_CAP, 'user-1'],
      );
      // The pre-upload check takes none: there is no transaction out there.
      expect(mockRepoManager.query).not.toHaveBeenCalled();
    });

    it('refuses a listing once the owner is at the daily cap', async () => {
      await build({ 'listings.max_per_day_per_user': 3 });
      mockRepoManager.count.mockResolvedValue(3);

      await expect(service.create('user-1', anItem())).rejects.toThrow(
        'You can post 3 listings a day',
      );
      // Refused before a byte went to Cloudinary.
      expect(mockCloudinary.uploadImage).not.toHaveBeenCalled();
    });

    it('counts nothing and takes no lock when both caps are off', async () => {
      await build({
        'listings.max_active_per_user': 0,
        'listings.max_per_day_per_user': 0,
      });

      await service.create('user-1', anItem());

      expect(mockManager.query).not.toHaveBeenCalled();
      expect(mockManager.count).not.toHaveBeenCalled();
      expect(mockRepoManager.count).not.toHaveBeenCalled();
    });
  });
});
