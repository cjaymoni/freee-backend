import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { MAX_REVIEW_IMAGES, ReviewImageLoader } from './review-image-loader';

describe('ReviewImageLoader', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  afterAll(() => {
    global.fetch = realFetch;
  });
  const resizedJpegUrl = jest.fn(
    (publicId: string, maxSide: number) =>
      `https://res.cloudinary.com/demo/image/upload/w_${maxSide}/${publicId}.jpg`,
  );
  const loader = new ReviewImageLoader({
    resizedJpegUrl,
  } as unknown as CloudinaryService);

  beforeEach(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => fetchMock.mockReset());

  const photo = (bytes: number) => ({
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(new Uint8Array(bytes).buffer),
  });

  it('fetches a small JPEG of each photo through CloudinaryService', async () => {
    fetchMock.mockResolvedValue(photo(3));

    const images = await loader.load(['items/abc']);

    expect(resizedJpegUrl).toHaveBeenCalledWith('items/abc', 768);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://res.cloudinary.com/demo/image/upload/w_768/items/abc.jpg',
      expect.anything(),
    );
    expect(images).toEqual([
      { mime_type: 'image/jpeg', data: Buffer.alloc(3).toString('base64') },
    ]);
  });

  it(`sends at most ${MAX_REVIEW_IMAGES} photos`, async () => {
    fetchMock.mockResolvedValue(photo(3));
    const ids = Array.from({ length: 7 }, (_, i) => `items/${i}`);

    expect(await loader.load(ids)).toHaveLength(MAX_REVIEW_IMAGES);
  });

  it('returns nothing for a listing without photos', async () => {
    expect(await loader.load([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails the whole load when one photo cannot be fetched', async () => {
    fetchMock
      .mockResolvedValueOnce(photo(3))
      .mockResolvedValueOnce({ ok: false, status: 404 });

    await expect(loader.load(['items/a', 'items/b'])).rejects.toThrow('404');
  });

  it('rejects an empty photo', async () => {
    fetchMock.mockResolvedValue(photo(0));
    await expect(loader.load(['items/a'])).rejects.toThrow('0 bytes');
  });
});
