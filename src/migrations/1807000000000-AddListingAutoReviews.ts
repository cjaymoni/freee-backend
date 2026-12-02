import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One row per listing handed to the AI review, from hand-off to verdict,
 * holding what moderators need to see. Purely additive: listings with no row behave exactly as before,
 * and the feature stays off until staff switch on `listings.auto_review`.
 */
export class AddListingAutoReviews1807000000000 implements MigrationInterface {
  name = 'AddListingAutoReviews1807000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "listing_auto_review_outcome" AS ENUM
          ('queued', 'pending', 'approved', 'escalated', 'failed', 'skipped');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "listing_auto_reviews" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "item_id" uuid NOT NULL,
        "outcome" "listing_auto_review_outcome" NOT NULL DEFAULT 'queued',
        "decision" character varying(20),
        "confidence" integer,
        "summary" text,
        "concerns" text array NOT NULL DEFAULT '{}',
        "suggested_category_id" uuid,
        "category_confidence" integer,
        "category_assigned" boolean NOT NULL DEFAULT false,
        "model" character varying(100),
        "error" text,
        "staff_notified" boolean NOT NULL DEFAULT false,
        "attempts" integer NOT NULL DEFAULT 0,
        "claimed_at" TIMESTAMP,
        "completed_at" TIMESTAMP,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_LISTING_AUTO_REVIEWS" PRIMARY KEY ("id"),
        CONSTRAINT "FK_LISTING_AUTO_REVIEWS_ITEM" FOREIGN KEY ("item_id")
          REFERENCES "items"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_LISTING_AUTO_REVIEWS_CATEGORY" FOREIGN KEY ("suggested_category_id")
          REFERENCES "categories"("id") ON DELETE SET NULL
      )
    `);
    // One review per listing; the hand-off's ON CONFLICT (item_id) relies on it.
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_LISTING_AUTO_REVIEWS_ITEM"
      ON "listing_auto_reviews" ("item_id")
    `);
    // The sweep runs every five minutes on every instance; these keep its
    // two scans off the growing table's finished rows.
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_LISTING_AUTO_REVIEWS_UNFINISHED"
      ON "listing_auto_reviews" ("created_at")
      WHERE outcome IN ('queued', 'pending')
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_LISTING_AUTO_REVIEWS_UNANNOUNCED"
      ON "listing_auto_reviews" ("item_id")
      WHERE staff_notified = false AND outcome IN ('escalated', 'failed')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "listing_auto_reviews"`);
    await queryRunner.query(
      `DROP TYPE IF EXISTS "listing_auto_review_outcome"`,
    );
  }
}
