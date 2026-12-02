import { v2 as cloudinary } from 'cloudinary';
import { CloudinaryService } from './cloudinary.service';

describe('CloudinaryService.resizedJpegUrl', () => {
  beforeAll(() => cloudinary.config({ cloud_name: 'demo' }));

  it('asks Cloudinary for a JPEG no larger than the given side', () => {
    const url = new CloudinaryService().resizedJpegUrl('items/abc', 768);

    expect(url).toMatch(
      /^https:\/\/res\.cloudinary\.com\/demo\/image\/upload\/c_limit,h_768,q_auto,w_768\/.*items\/abc\.jpg(\?.*)?$/,
    );
  });
});
