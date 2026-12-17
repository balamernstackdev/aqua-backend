import path from 'path';
import { closePool } from '../db/pool';
import { importCatalogueCsv } from './import-csv';

async function seed() {
  const sampleCsvPath = path.resolve(__dirname, '../../../database/data/sample_catalogue.csv');
  console.log('[seed] seeding Auro Water sample catalogue (64 clearly labelled sample products)...');
  await importCatalogueCsv(sampleCsvPath, { clearSamples: false });
  await closePool();
  console.log('[seed] complete.');
}

seed().catch(async (err) => {
  console.error('[seed] failed:', err);
  await closePool();
  process.exit(1);
});
