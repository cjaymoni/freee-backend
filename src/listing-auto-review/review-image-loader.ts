import { Injectable } from '@nestjs/common';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { ReviewImage } from './listing-reviewer';

/** Photos sent per listing: enough to judge it, few enough to stay cheap. */
export const MAX_REVIEW_IMAGES = 4;
/** Longest side, in pixels, of the copy the model sees. */
const REVIEW_IMAGE_SIDE = 768;
const REQUEST_TIMEOUT_MS = 15_000;
/** A resized JPEG is far below this; more means something is wrong. */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * Fetches a small JPEG copy of each listing photo from Cloudinary, ready to
 * hand to the review model. The URL is built from our own stored public id,
 * so nothing a user typed decides where the request goes.
 */
@Injectable()
export class ReviewImageLoader {
  constructor(private readonly cloudinary: CloudinaryService) {}

  /**
   * @param publicIds Cloudinary public ids, most important first. Only the
   * first MAX_REVIEW_IMAGES are fetched.
   * @throws Error when any photo cannot be fetched. Reviewing without one
   * could approve a listing on the strength of the photos it did not see.
   */
  async load(publicIds: string[]): Promise<ReviewImage[]> {
    return Promise.all(
      publicIds.slice(0, MAX_REVIEW_IMAGES).map((id) => this.fetchOne(id)),
    );
  }

  private async fetchOne(publicId: string): Promise<ReviewImage> {
    const url = this.cloudinary.resizedJpegUrl(publicId, REVIEW_IMAGE_SIDE);
    const response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Photo ${publicId} answered ${response.status}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(`Photo ${publicId} is ${bytes.length} bytes`);
    }
    return { mime_type: 'image/jpeg', data: bytes.toString('base64') };
  }
}
