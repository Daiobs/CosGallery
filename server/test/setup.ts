import sharp from 'sharp';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { databaseManager } from '../src/db/database.js';

sharp.cache(false);
sharp.concurrency(1);

beforeEach(() => {
  databaseManager.close();
});

afterEach(() => {
  databaseManager.close();
});

afterAll(() => {
  databaseManager.close();
});
