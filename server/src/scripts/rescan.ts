import { main as migrate } from './migrate.js';

await migrate();
const { scannerService } = await import('../services/scanner-service.js');
const creatorNames = process.argv.slice(2).filter((value) => value !== '--');
const result = creatorNames.length > 0
  ? await scannerService.scanCosCreators(creatorNames, 'script')
  : await scannerService.scanAll('script');
console.log(JSON.stringify(result, null, 2));

if (
  !result
  || result.status === 'failed'
  || result.status === 'cancelled'
  || result.status === 'skipped_unavailable'
  || result.safetyGuard?.blocked
  || result.discoveryTrusted === false
) {
  process.exitCode = 1;
}
