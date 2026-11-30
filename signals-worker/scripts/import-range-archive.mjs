// Import the hourly Actions artifact into the shared research lake. Idempotent
// hard links publish each verified immutable object atomically across readers.
import {readFile, writeFile, mkdir, mkdtemp, link, rm} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync, gunzipSync} from 'node:zlib';
import {digest} from './range-context-io.mjs';

async function saveObject(root, key, text, hash) {
  const path = join(root,key+'.json.gz');
  await mkdir(dirname(path),{recursive:true});
  const temp = await mkdtemp(join(dirname(path),'.import-'));
  try {
    const staged = join(temp,basename(path));
    await writeFile(staged,gzipSync(text));
    try { await link(staged,path); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (digest(gunzipSync(await readFile(path))) !== hash) throw Error('Invalid existing archive: '+path);
    }
  } finally { await rm(temp,{recursive:true,force:true}); }
  return path;
}

export async function importArchive(file, lake) {
  const bundle=JSON.parse(gunzipSync(await readFile(file)));
  const {version,dailyHash,runHash,daily,run}=bundle;
  const dailyText=JSON.stringify(daily), runText=JSON.stringify(run);
  if (version!==1 || run?.version!==1 || digest(dailyText)!==dailyHash || digest(runText)!==runHash ||
      run.dailyHash!==dailyHash || !/^\d{4}-\d\d-\d\d$/.test(daily.through) ||
      new Date(run.asOf).toISOString()!==run.asOf) throw Error('Invalid range archive manifest');
  const dailyKey='range/v1/daily/'+daily.through+'/'+dailyHash;
  if (run.dailyKey!==dailyKey) throw Error('Invalid daily dependency');
  await saveObject(lake,dailyKey,dailyText,dailyHash);
  return saveObject(lake,'range/v1/run/'+run.asOf+'/'+runHash,runText,runHash);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, ,file,lake]=process.argv;
  if (!file || !lake) throw Error('Usage: node scripts/import-range-archive.mjs <artifact.json.gz> <research-lake-directory>');
  console.log(await importArchive(file,resolve(lake)));
}
