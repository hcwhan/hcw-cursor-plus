/**
 * product.json checksum 更新
 */
import { createHash } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { relative, join } from 'path';

function computeHash(filePath) {
  return createHash('sha256')
    .update(readFileSync(filePath))
    .digest('base64')
    .replace(/=+$/, '');
}

export function updateChecksums(paths, modifiedFiles, log) {
  const product = JSON.parse(readFileSync(paths.productJson, 'utf-8'));
  if (!product.checksums) {
    log?.('  No checksums in product.json');
    return 0;
  }

  let updated = 0;
  for (const file of modifiedFiles) {
    const key = relative(join(paths.appRoot, 'out'), file).replace(/\\/g, '/');
    if (product.checksums[key]) {
      product.checksums[key] = computeHash(file);
      updated++;
      log?.(`  Checksum: ${key}`);
    }
  }

  if (updated > 0) {
    writeFileSync(paths.productJson, JSON.stringify(product, null, 2) + '\n');
  }

  return updated;
}
