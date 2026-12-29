import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Index for the request caps (src/item-request/request-caps): every new
 * request counts the requester's requests over the last day and the last
 * N months. With only single-column indexes, each count reads all of a
 * requester's rows and filters them by date.
 *
 * IF NOT EXISTS because a database synchronised from the entities already
 * has it under this name. Not CONCURRENTLY: migrations run in a
 * transaction at boot, and item_requests is small.
 */
export class AddItemRequestsRequesterCreatedIndex1808000000000 implements MigrationInterface {
  name = 'AddItemRequestsRequesterCreatedIndex1808000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_item_requests_requester_created"
      ON item_requests (requester_id, created_at)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_item_requests_requester_created"`,
    );
  }
}
